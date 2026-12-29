import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { asJsonObject, parseJsonText, type JsonObject } from "../json-value.js";
import { runCli, spawnCli, type CliResult } from "../llm/cli-testkit.js";
import { tempHome } from "../test-home.js";
import { lockPath } from "./cache-lock.js";
import {
  startFakeT3Server,
  writeFakeKeyring,
  writeFakeT3Cli,
  type FakeKeyring,
  type FakeKeyringBackend,
  type FakeKeyringOptions,
  type FakeT3Cli,
  type FakeT3CliOptions,
  type FakeT3Server,
  type FakeWsMode,
} from "./fake-t3-testkit.js";

const TOKEN_A = "fake-cached-token-a1b2c3";
const TOKEN_B = "fake-cached-token-d4e5f6";
const STALE_TOKEN = "fake-stale-token-778899";
const ALL_TOKENS = [TOKEN_A, TOKEN_B, STALE_TOKEN];
const DAY_MS = 86_400_000;

const WARNING_2D =
  "llm-budget: storing a T3 read token (orchestration:read, expires in 2d) in the OS keyring, " +
  "where any process running as you can read it without a prompt. Use 'llm-budget t3 --once' to avoid storing it.\n";

interface Rig {
  home: string;
  cli: FakeT3Cli;
  keyring: FakeKeyring;
  server: FakeT3Server;
  /** Origin the cache is keyed by. */
  origin: string;
  run: (args: string[], env?: NodeJS.ProcessEnv) => Promise<CliResult>;
}

interface RigOptions {
  backend?: FakeKeyringBackend;
  mode?: FakeWsMode;
  keyringState?: "ok" | "save-fails";
  keyringOptions?: FakeKeyringOptions;
  /** Build the fake `t3` options once the keyring exists (to script it from `beforeIssue`). */
  cliOptions?: (keyring: FakeKeyring, origin: string) => FakeT3CliOptions;
}

/** A fake T3 server accepting `accepted`, a fake `t3` minting `minted` in order, and a fake keyring. */
async function rig(prefix: string, accepted: string[], minted: string[], options: RigOptions = {}): Promise<Rig> {
  const home = tempHome(prefix);
  const server = await startFakeT3Server({ token: accepted, mode: options.mode ?? "reply", config: { providers: [] } });
  const keyring = writeFakeKeyring(home, options.backend ?? "secret-tool", options.keyringState ?? "ok", options.keyringOptions);
  const cli = writeFakeT3Cli(home, minted, options.cliOptions?.(keyring, server.url));
  const run = (args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> =>
    runCli(["t3", "--url", server.url, ...args], home, rigEnv(home, cli, keyring, env), { timeoutMs: 40_000 });
  return { home, cli, keyring, server, origin: server.url, run };
}

/** The CLI env for a rig; the cache lock lives in `home` (via XDG_RUNTIME_DIR), not the shared tmpdir. */
function rigEnv(home: string, cli: FakeT3Cli, keyring: FakeKeyring, env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { LLM_BUDGET_T3_BIN: cli.bin, LLM_BUDGET_T3_TOKEN: "", XDG_RUNTIME_DIR: home, ...keyring.env, ...env };
}

function entryBlob(token: string, sessionId: string, expiresInMs: number): string {
  return JSON.stringify({
    version: 1,
    token,
    sessionId,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    scope: "orchestration:read",
  });
}

function seedEntry(r: Rig, token: string, sessionId: string, expiresInMs: number): void {
  r.keyring.seed(r.origin, entryBlob(token, sessionId, expiresInMs));
}

/** JS for the fake `t3` (`beforeIssue`) that stores `blob` in the fake keyring, as a parallel run would. */
function storeFromFake(keyring: FakeKeyring, key: string, blob: string): string {
  const path = JSON.stringify(keyring.storePath);
  return `{ const p = ${path}; const s = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {}; s[${JSON.stringify(key)}] = ${JSON.stringify(blob)}; fs.writeFileSync(p, JSON.stringify(s)); }`;
}

function storedEntry(r: Rig): JsonObject | null {
  const secret = r.keyring.get(r.origin);
  return secret === undefined ? null : asJsonObject(parseJsonText(secret));
}

function docOf(result: CliResult): JsonObject {
  const doc = asJsonObject(parseJsonText(result.stdout));
  assert.ok(doc, "stdout is one JSON object");
  return doc;
}

/** No token in stdout, stderr, or any argv the fake tools were given. */
function assertNoLeak(r: Rig, ...results: CliResult[]): void {
  const argv = JSON.stringify([r.cli.calls(), r.keyring.calls()]);
  for (const token of ALL_TOKENS) {
    for (const result of results) {
      assert.ok(!result.stdout.includes(token), "token not in stdout");
      assert.ok(!result.stderr.includes(token), "token not in stderr");
    }
    assert.ok(!argv.includes(token), "token not on any tool's argv");
  }
}

const issued = (calls: string[][]): string[][] => calls.filter((c) => c[2] === "issue");
const revoked = (calls: string[][]): string[] => calls.filter((c) => c[2] === "revoke").map((c) => c[3] ?? "");

/** A port that was just free, so nothing answers on it. */
async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: listen() on a TCP host/port always yields AddressInfo, never a pipe name.
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

test("t3 caches a minted token, warns once on stderr, and reuses it", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-cache-", [TOKEN_A], [TOKEN_A]);
  try {
    const first = await r.run([]);
    assert.equal(first.code, 0, first.stdout);
    assert.deepEqual(docOf(first).providers, []);
    assert.equal(first.stderr, WARNING_2D);
    assert.deepEqual(r.cli.calls(), [
      ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "2d", "--label", "llm-budget t3 (cached)", "--json"],
    ]);
    const entry = storedEntry(r);
    assert.equal(entry?.token, TOKEN_A);
    assert.equal(entry?.sessionId, "sess-fake-1");
    assert.equal(entry?.scope, "orchestration:read");
    const left = Date.parse(String(entry?.expiresAt)) - Date.now();
    assert.ok(left > 1.9 * DAY_MS && left <= 2 * DAY_MS, `expires in ${left}ms`);

    const second = await r.run([]);
    assert.equal(second.code, 0, second.stdout);
    assert.equal(second.stderr, "", "no warning when reusing");
    assert.equal(r.cli.calls().length, 1, "no new mint and no revoke");
    assert.equal(r.server.upgrades(), 2);
    assertNoLeak(r, first, second);
  } finally {
    await r.server.close();
  }
});

test("t3 re-mints when the cached token has expired or is about to", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-expired-", [TOKEN_A, TOKEN_B], [TOKEN_A, TOKEN_B]);
  try {
    seedEntry(r, STALE_TOKEN, "sess-expired", -60_000);
    const expired = await r.run([]);
    assert.equal(expired.code, 0, expired.stdout);
    assert.equal(expired.stderr, WARNING_2D);
    assert.deepEqual(revoked(r.cli.calls()), [], "an expired session is not revoked");
    assert.equal(storedEntry(r)?.token, TOKEN_A);

    // Two minutes left is under the 5-minute margin: revoke it while it is still valid.
    seedEntry(r, TOKEN_A, "sess-almost", 2 * 60_000);
    const almost = await r.run([]);
    assert.equal(almost.code, 0, almost.stdout);
    assert.deepEqual(revoked(r.cli.calls()), ["sess-almost"]);
    assert.equal(issued(r.cli.calls()).length, 2);
    assert.equal(storedEntry(r)?.token, TOKEN_B);
    assertNoLeak(r, expired, almost);
  } finally {
    await r.server.close();
  }
});

test("t3 retires a rejected cached token, mints once more and retries", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-rejected-", [TOKEN_A], [TOKEN_A]);
  try {
    seedEntry(r, STALE_TOKEN, "sess-stale", DAY_MS);
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.stderr, WARNING_2D);
    assert.deepEqual(
      r.cli.calls().map((c) => c.slice(0, 4)),
      [
        ["auth", "session", "revoke", "sess-stale"],
        ["auth", "session", "issue", "--scope"],
      ],
    );
    assert.equal(storedEntry(r)?.token, TOKEN_A);
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 reports t3_auth_failed when the fresh token is rejected too", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-rejected2-", ["some-other-token"], [TOKEN_A]);
  try {
    seedEntry(r, STALE_TOKEN, "sess-stale", DAY_MS);
    const result = await r.run([]);
    assert.equal(result.code, 1);
    assert.equal(asJsonObject(docOf(result).error)?.code, "t3_auth_failed");
    assert.equal(issued(r.cli.calls()).length, 1, "only one retry");
    assert.deepEqual(revoked(r.cli.calls()), ["sess-stale", "sess-fake-1"]);
    assert.equal(r.keyring.get(r.origin), undefined, "nothing useless left in the keyring");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 --forget revokes and deletes the cached token when T3 is up", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-forget-", [TOKEN_A], [TOKEN_A]);
  try {
    seedEntry(r, TOKEN_A, "sess-cached", DAY_MS);
    const result = await r.run(["--forget"]);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(docOf(result).forget, { found: true, revoke: "revoked", deleted: true });
    assert.deepEqual(r.cli.calls(), [["auth", "session", "revoke", "sess-cached"]]);
    assert.equal(r.keyring.get(r.origin), undefined);
    assert.equal(result.stderr, "");

    const again = await r.run(["--forget"]);
    assert.equal(again.code, 0);
    assert.deepEqual(docOf(again).forget, { found: false, revoke: "not_needed", deleted: true });
    assertNoLeak(r, result, again);
  } finally {
    await r.server.close();
  }
});

/** A keyring holding a valid cached entry for a URL where nothing listens. */
async function downRig(prefix: string, cliOptions: FakeT3CliOptions = {}): Promise<{ home: string; url: string; cli: FakeT3Cli; keyring: FakeKeyring }> {
  const home = tempHome(prefix);
  const cli = writeFakeT3Cli(home, TOKEN_A, cliOptions);
  const keyring = writeFakeKeyring(home, "secret-tool");
  const url = await closedPortUrl();
  keyring.seed(url, entryBlob(TOKEN_A, "sess-cached", DAY_MS));
  return { home, url, cli, keyring };
}

test("t3 --forget revokes through the local t3 CLI even when the server is down", { timeout: 60_000 }, async () => {
  const { home, url, cli, keyring } = await downRig("llm-budget-t3-forget-down-");
  const result = await runCli(["t3", "--forget", "--url", url], home, rigEnv(home, cli, keyring), { timeoutMs: 20_000 });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(docOf(result).forget, { found: true, revoke: "revoked", deleted: true });
  assert.deepEqual(cli.calls(), [["auth", "session", "revoke", "sess-cached"]]);
  assert.equal(keyring.get(url), undefined);
  assert.ok(!(result.stdout + result.stderr).includes(TOKEN_A));
});

test("t3 --forget keeps the entry and reports revoke failed when the revoke fails", { timeout: 60_000 }, async () => {
  const { home, url, cli, keyring } = await downRig("llm-budget-t3-forget-fail-", { revokeFails: true });
  const result = await runCli(["t3", "--forget", "--url", url], home, rigEnv(home, cli, keyring), { timeoutMs: 20_000 });
  assert.equal(result.code, 1, result.stdout);
  const forget = asJsonObject(docOf(result).forget);
  assert.equal(forget?.found, true);
  assert.equal(forget?.revoke, "failed");
  assert.equal(forget?.deleted, false);
  assert.match(String(forget?.revokeNote), /auth session revoke sess-cached` failed \(T3 is not reachable .*\)\. The keyring entry was kept/);
  assert.deepEqual(cli.calls(), [["auth", "session", "revoke", "sess-cached"]]);
  assert.equal(asJsonObject(parseJsonText(keyring.get(url) ?? "null"))?.sessionId, "sess-cached", "entry kept for a retry");
  assert.ok(!(result.stdout + result.stderr).includes(TOKEN_A));
});

test("t3 --forget reports keyring_unavailable when the lookup fails", { timeout: 60_000 }, async () => {
  const home = tempHome("llm-budget-t3-forget-lookup-");
  const cli = writeFakeT3Cli(home, TOKEN_A);
  // The `security` fake in this state fails every call (no login keychain).
  const keyring = writeFakeKeyring(home, "security", "unavailable");
  const url = await closedPortUrl();
  const result = await runCli(["t3", "--forget", "--url", url], home, rigEnv(home, cli, keyring), { timeoutMs: 20_000 });
  assert.equal(result.code, 1, result.stdout);
  const error = asJsonObject(docOf(result).error);
  assert.equal(error?.code, "keyring_unavailable");
  assert.match(String(error?.message), /Could not read the OS keyring: .*User interaction is not allowed/);
  assert.deepEqual(cli.calls(), [], "nothing to revoke without an entry");
  assert.ok(!existsSync(lockPath({ XDG_RUNTIME_DIR: home }, url)), "lock released");
});

test("t3 falls back to --once with a note when the keyring is unavailable", { timeout: 60_000 }, async () => {
  for (const variant of ["no-collection", "missing-tool"] as const) {
    const home = tempHome(`llm-budget-t3-nokeyring-${variant}-`);
    const cli = writeFakeT3Cli(home, TOKEN_A);
    const keyring = writeFakeKeyring(home, "secret-tool", "unavailable");
    const server = await startFakeT3Server({ token: TOKEN_A, mode: "reply", config: { providers: [] } });
    try {
      const env = variant === "missing-tool" ? { ...keyring.env, LLM_BUDGET_KEYRING_BIN: join(home, "no-such-tool") } : keyring.env;
      const result = await runCli(["t3", "--url", server.url], home, {
        LLM_BUDGET_T3_BIN: cli.bin,
        LLM_BUDGET_T3_TOKEN: "",
        ...env,
      }, { timeoutMs: 20_000 });
      assert.equal(result.code, 0, result.stdout);
      const lines = result.stderr.split("\n").filter((line) => line !== "");
      assert.equal(lines.length, 1, result.stderr);
      assert.match(lines[0] ?? "", /^llm-budget: no usable OS keyring \(.+\); using a one-time 2-minute token instead, nothing stored\.$/);
      assert.match(lines[0] ?? "", variant === "missing-tool" ? /not found/ : /Object does not exist/);
      assert.deepEqual(cli.calls().map((c) => c.slice(0, 7)), [
        ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "2m"],
        ["auth", "session", "revoke", "sess-fake-1"],
      ]);
      assert.equal(existsSync(keyring.storePath), false, "the fake keyring stored nothing");
      // No plaintext copy anywhere under HOME (the fake t3 script itself holds the token).
      for (const file of filesUnder(home)) {
        if (file === cli.bin) continue;
        assert.ok(!readFileSync(file, "utf8").includes(TOKEN_A), `token written to ${file}`);
      }
      assert.ok(!(result.stdout + result.stderr).includes(TOKEN_A));
      assert.ok(!JSON.stringify(keyring.calls()).includes(TOKEN_A));
    } finally {
      await server.close();
    }
  }
});

test("t3 validates --ttl and passes it to the mint and the warning", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-ttl-", [TOKEN_A], [TOKEN_A]);
  try {
    const bad: string[][] = [
      ["--ttl", "0"],
      ["--ttl", "0d"],
      ["--ttl", "abc"],
      ["--ttl", "2"],
      ["--ttl", "5m"],
      ["--ttl", "31d"],
      ["--ttl", "-1h"],
      ["--ttl=1.5h"],
      ["--ttl"],
      ["--once", "--ttl", "1h"],
      ["--once", "--forget"],
    ];
    for (const args of bad) {
      const result = await r.run(args);
      assert.equal(result.code, 1, args.join(" "));
      assert.equal(asJsonObject(docOf(result).error)?.code, "usage", args.join(" "));
    }
    assert.deepEqual(r.cli.calls(), []);
    assert.deepEqual(r.keyring.calls(), []);

    const ok = await r.run(["--ttl=12h"]);
    assert.equal(ok.code, 0, ok.stdout);
    assert.deepEqual(issued(r.cli.calls())[0]?.slice(5, 7), ["--ttl", "12h"]);
    assert.match(ok.stderr, /expires in 12h/);
    const left = Date.parse(String(storedEntry(r)?.expiresAt)) - Date.now();
    assert.ok(left > 11.9 * 3_600_000 && left <= 12 * 3_600_000, `expires in ${left}ms`);
    assertNoLeak(r, ok);
  } finally {
    await r.server.close();
  }
});

test("t3 does not revoke the cached session on SIGTERM", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-cache-sigterm-", [TOKEN_A], [TOKEN_A], { mode: "silent" });
  try {
    const { child, result } = spawnCli(["t3", "--url", r.server.url], r.home, rigEnv(r.home, r.cli, r.keyring), {
      timeoutMs: 20_000,
    });
    const deadline = Date.now() + 5_000;
    while (r.server.upgrades() === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
    assert.equal(r.server.upgrades(), 1, "the CLI reached the WebSocket");
    child.kill("SIGTERM");
    const done = await result;
    assert.notEqual(done.code, 0);
    assert.deepEqual(revoked(r.cli.calls()), [], "the cached session survives");
    assert.equal(storedEntry(r)?.token, TOKEN_A);
    assertNoLeak(r, done);
  } finally {
    await r.server.close();
  }
});

test("t3 caches through macOS `security` without the token on argv", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-security-", [TOKEN_A], [TOKEN_A], { backend: "security" });
  try {
    const first = await r.run([]);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.equal(first.stderr, WARNING_2D);
    assert.equal(storedEntry(r)?.token, TOKEN_A);
    assert.ok(r.keyring.calls().some((c) => c[0] === "-i"), "stored via `security -i` on stdin");

    const second = await r.run([]);
    assert.equal(second.code, 0);
    assert.equal(second.stderr, "");
    assert.equal(issued(r.cli.calls()).length, 1);

    const forget = await r.run(["--forget"]);
    assert.deepEqual(docOf(forget).forget, { found: true, revoke: "revoked", deleted: true });
    assert.equal(r.keyring.get(r.origin), undefined);
    assertNoLeak(r, first, second, forget);
  } finally {
    await r.server.close();
  }
});

test("LLM_BUDGET_T3_TOKEN wins over the cache and non-loopback URLs never touch it", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-precedence-", [TOKEN_A], [TOKEN_B]);
  try {
    const external = await r.run([], { LLM_BUDGET_T3_TOKEN: TOKEN_A });
    assert.equal(external.code, 0, external.stdout);
    assert.equal(external.stderr, "");
    const remote = await runCli(["t3", "--url", "http://192.0.2.10:3773"], r.home, {
      LLM_BUDGET_T3_BIN: r.cli.bin,
      LLM_BUDGET_T3_TOKEN: "",
      ...r.keyring.env,
    }, { timeoutMs: 20_000 });
    assert.equal(asJsonObject(docOf(remote).error)?.code, "t3_token_required");
    assert.deepEqual(r.cli.calls(), []);
    assert.deepEqual(r.keyring.calls(), []);
    assertNoLeak(r, external, remote);
  } finally {
    await r.server.close();
  }
});

test("t3 parallel first runs mint one cached token between them", { timeout: 90_000 }, async () => {
  const minted = ["fake-par-token-1", "fake-par-token-2", "fake-par-token-3", "fake-par-token-4"];
  // A slow mint widens the window in which, without a lock, every run would mint.
  const r = await rig("llm-budget-t3-parallel-", minted, minted, { cliOptions: () => ({ issueDelayMs: 400 }) });
  try {
    const results = await Promise.all([r.run([]), r.run([]), r.run([]), r.run([])]);
    for (const result of results) {
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(docOf(result).providers, []);
    }
    const calls = r.cli.calls();
    assert.equal(issued(calls).length, 1, "exactly one mint");
    assert.equal(results.filter((result) => result.stderr === WARNING_2D).length, 1, "exactly one warning");
    assert.equal(results.filter((result) => result.stderr === "").length, 3, "the others say nothing");
    const entry = storedEntry(r);
    assert.equal(entry?.sessionId, "sess-fake-1");
    // Every minted session is either the stored one or revoked.
    const mintedIds = issued(calls).map((_, i) => `sess-fake-${i + 1}`);
    for (const id of mintedIds) assert.ok(id === entry?.sessionId || revoked(calls).includes(id), `${id} leaked`);
    assert.ok(!existsSync(lockPath({ XDG_RUNTIME_DIR: r.home }, r.origin)), "lock released");
    for (const result of results) for (const token of minted) assert.ok(!(result.stdout + result.stderr).includes(token));
  } finally {
    await r.server.close();
  }
});

test("t3 waits out a held cache lock, then falls back to --once without minting for the cache", { timeout: 90_000 }, async () => {
  const r = await rig("llm-budget-t3-lock-held-", [TOKEN_A], [TOKEN_A]);
  try {
    // A live holder: this test process.
    const path = lockPath({ XDG_RUNTIME_DIR: r.home }, r.origin);
    writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "held-by-test" }), { mode: 0o600 });
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.ok(result.elapsedMs >= 14_000, `waited ${result.elapsedMs}ms`);
    assert.match(
      result.stderr,
      /^llm-budget: could not lock the token cache \(another llm-budget run held the token cache lock for 15s\); using a one-time 2-minute token instead, nothing stored\.\n$/,
    );
    assert.deepEqual(r.cli.calls().map((c) => c.slice(0, 7)), [
      ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "2m"],
      ["auth", "session", "revoke", "sess-fake-1"],
    ]);
    assert.equal(r.keyring.get(r.origin), undefined, "nothing stored without the lock");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).nonce, "held-by-test", "someone else's lock is left alone");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 takes over a cache lock whose owner is gone", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-lock-stale-", [TOKEN_A], [TOKEN_A]);
  try {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const path = lockPath({ XDG_RUNTIME_DIR: r.home }, r.origin);
    writeFileSync(path, JSON.stringify({ pid: dead, nonce: "stale" }), { mode: 0o600 });
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, WARNING_2D);
    assert.ok(result.elapsedMs < 10_000, `took ${result.elapsedMs}ms`);
    assert.equal(storedEntry(r)?.token, TOKEN_A);
    assert.ok(!existsSync(path), "lock released");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 never removes another run's entry when its own mint fails", { timeout: 60_000 }, async () => {
  const theirs = entryBlob(TOKEN_B, "sess-theirs", DAY_MS);
  const r = await rig("llm-budget-t3-own-entry-", [TOKEN_A, TOKEN_B], [TOKEN_A], {
    // While our mint runs, another writer stores its entry; then our mint fails.
    cliOptions: (keyring, origin) => ({ issueFails: true, beforeIssue: storeFromFake(keyring, `llm-budget|t3:${origin}`, theirs) }),
  });
  try {
    const result = await r.run([]);
    assert.equal(result.code, 1);
    assert.equal(asJsonObject(docOf(result).error)?.code, "t3_auth_failed");
    assert.equal(storedEntry(r)?.sessionId, "sess-theirs", "the other entry survives");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 revokes its fresh session and uses another run's token stored meanwhile", { timeout: 60_000 }, async () => {
  const theirs = entryBlob(TOKEN_B, "sess-theirs", DAY_MS);
  const r = await rig("llm-budget-t3-reread-", [TOKEN_A, TOKEN_B], [TOKEN_A], {
    cliOptions: (keyring, origin) => ({ beforeIssue: storeFromFake(keyring, `llm-budget|t3:${origin}`, theirs) }),
  });
  try {
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "", "nothing of ours stored, so no warning");
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"]);
    assert.equal(storedEntry(r)?.sessionId, "sess-theirs");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 revokes the minted session when storing it fails, and leaks nothing", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-save-fails-", [TOKEN_A], [TOKEN_A], { keyringState: "save-fails" });
  try {
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const lines = result.stderr.split("\n").filter((line) => line !== "");
    assert.equal(lines.length, 1, result.stderr);
    // The fake's stderr quotes the secret: the note must not.
    assert.match(lines[0] ?? "", /^llm-budget: no usable OS keyring \(\S*fake-secret-tool\.cjs store failed: secret-tool: cannot store \[redacted\]\); using a one-time/);
    assert.ok(!(lines[0] ?? "").includes("sess-fake-1"), "the stored blob is redacted from the note");
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"], "the 2d session is revoked after one use");
    assert.equal(r.keyring.get(r.origin), undefined, "the placeholder is cleared");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 replaces an invalid stored blob", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-invalid-", [TOKEN_A], [TOKEN_A]);
  try {
    r.keyring.seed(r.origin, "not json at all");
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, WARNING_2D);
    assert.deepEqual(revoked(r.cli.calls()), [], "no session id to revoke");
    assert.equal(storedEntry(r)?.token, TOKEN_A);

    r.keyring.seed(r.origin, JSON.stringify({ version: 1, token: "has space", sessionId: "x", expiresAt: "soon", scope: "s" }));
    const forget = await r.run(["--forget"]);
    assert.deepEqual(docOf(forget).forget, { found: true, revoke: "not_needed", deleted: true });
    assert.equal(r.keyring.get(r.origin), undefined);
    assertNoLeak(r, result, forget);
  } finally {
    await r.server.close();
  }
});

test("t3 revokes a cached-mode session when SIGTERM arrives mid-mint", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-mint-sigterm-", [TOKEN_A], [TOKEN_A], { cliOptions: () => ({ issueDelayMs: 1_000 }) });
  try {
    const { child, result } = spawnCli(["t3", "--url", r.server.url], r.home, rigEnv(r.home, r.cli, r.keyring), {
      timeoutMs: 20_000,
    });
    const deadline = Date.now() + 10_000;
    while (issued(r.cli.calls()).length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
    assert.equal(issued(r.cli.calls()).length, 1, "the mint started");
    child.kill("SIGTERM");
    const done = await result;
    assert.equal(done.code, 143);
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"], "the in-flight session is revoked once it has an id");
    assert.notEqual(storedEntry(r)?.token, TOKEN_A, "and never stored");
    assert.ok(!existsSync(lockPath({ XDG_RUNTIME_DIR: r.home }, r.origin)), "lock released on the signal");
    assertNoLeak(r, done);
  } finally {
    await r.server.close();
  }
});

const waitFor = async (ready: () => boolean, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!ready() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
};

const stores = (r: Rig): number => r.keyring.calls().filter((c) => c[0] === "store").length;

test(
  "t3 blocked on a stale lock it cannot remove still exits promptly on SIGTERM",
  { timeout: 60_000, skip: process.getuid?.() === 0 && "root ignores directory permissions" },
  async () => {
    const r = await rig("llm-budget-t3-lock-stuck-", [TOKEN_A], [TOKEN_A]);
    const lockDir = tempHome("llm-budget-t3-lock-stuck-dir-");
    try {
      const env = { XDG_RUNTIME_DIR: lockDir };
      const path = lockPath(env, r.origin);
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      writeFileSync(path, JSON.stringify({ pid: dead, nonce: "stale" }), { mode: 0o600 });
      chmodSync(lockDir, 0o500); // the stale lock can be neither renamed nor replaced
      const { child, result } = spawnCli(["t3", "--url", r.server.url], r.home, rigEnv(r.home, r.cli, r.keyring, env), {
        timeoutMs: 30_000,
      });
      // The first cache read happens before the lock; give it time to reach the lock loop.
      await waitFor(() => r.keyring.calls().length > 0, 10_000);
      await new Promise((done) => setTimeout(done, 700));
      const signalled = Date.now();
      child.kill("SIGTERM");
      const done = await result;
      assert.equal(done.signal, null, "not killed by the test's timeout");
      assert.equal(done.code, 143);
      assert.ok(Date.now() - signalled < 3_000, `exited ${Date.now() - signalled}ms after SIGTERM`);
      assert.deepEqual(r.cli.calls(), [], "nothing minted");
      assertNoLeak(r, done);
    } finally {
      chmodSync(lockDir, 0o700);
      await r.server.close();
    }
  },
);

test("t3 falls back to --once when the stale lock cannot be removed", { timeout: 60_000, skip: process.getuid?.() === 0 && "root ignores directory permissions" }, async () => {
  const r = await rig("llm-budget-t3-lock-stuck-once-", [TOKEN_A], [TOKEN_A]);
  const lockDir = tempHome("llm-budget-t3-lock-stuck-once-dir-");
  try {
    const env = { XDG_RUNTIME_DIR: lockDir };
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lockPath(env, r.origin), JSON.stringify({ pid: dead, nonce: "stale" }), { mode: 0o600 });
    chmodSync(lockDir, 0o500);
    const result = await r.run([], env);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.ok(result.elapsedMs < 25_000, `took ${result.elapsedMs}ms`);
    assert.match(result.stderr, /^llm-budget: could not lock the token cache \(a stale token cache lock at \S+ could not be removed\); using a one-time 2-minute token instead, nothing stored\.\n$/);
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"]);
    assert.equal(r.keyring.get(r.origin), undefined);
    assertNoLeak(r, result);
  } finally {
    chmodSync(lockDir, 0o700);
    await r.server.close();
  }
});

test("t3 falls back to --once when the lock dir is open to other users", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-lock-open-", [TOKEN_A], [TOKEN_A]);
  const lockDir = tempHome("llm-budget-t3-lock-open-dir-");
  chmodSync(lockDir, 0o777);
  try {
    const result = await r.run([], { XDG_RUNTIME_DIR: lockDir });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /^llm-budget: could not lock the token cache \(the lock directory \S+ is open to other users\); using a one-time/);
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"]);
    assert.equal(r.keyring.get(r.origin), undefined, "nothing stored without a safe lock");
    assert.deepEqual(readdirSync(lockDir), [], "no lockfile in an open dir");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 revokes its session when another run's save replaces it right after its own", { timeout: 60_000 }, async () => {
  const theirs = entryBlob(TOKEN_B, "sess-rival", DAY_MS);
  // Write 1 is our placeholder, write 2 our save; a rival that got past the lock overwrites it at once.
  const r = await rig("llm-budget-t3-save-race-", [TOKEN_A, TOKEN_B], [TOKEN_A], {
    keyringOptions: { clobberAfterWrite: { write: 2, secret: theirs } },
  });
  try {
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(docOf(result).providers, []);
    assert.match(result.stderr, /^llm-budget: another llm-budget run stored its own T3 token at the same time; using this run's token once, then revoking it\.\n$/);
    const calls = r.cli.calls();
    assert.deepEqual(revoked(calls), ["sess-fake-1"], "our overwritten session is revoked, not leaked");
    assert.equal(storedEntry(r)?.sessionId, "sess-rival", "the rival's entry is kept");
    // Every session is either the stored one or revoked.
    for (const id of issued(calls).map((_, i) => `sess-fake-${i + 1}`)) {
      assert.ok(id === storedEntry(r)?.sessionId || revoked(calls).includes(id), `${id} leaked`);
    }
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 does not save over a placeholder that is no longer its own", { timeout: 60_000 }, async () => {
  const rivalPlaceholder = JSON.stringify({ version: 1, pending: "pending-rival" });
  // Our placeholder (write 1) is replaced by a rival's before we save.
  const r = await rig("llm-budget-t3-probe-race-", [TOKEN_A], [TOKEN_A], {
    keyringOptions: { clobberAfterWrite: { write: 1, secret: rivalPlaceholder } },
  });
  try {
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /another llm-budget run stored its own T3 token at the same time/);
    assert.equal(stores(r), 1, "no save over the rival's placeholder");
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"]);
    assert.equal(r.keyring.get(r.origin), rivalPlaceholder, "the rival's placeholder is left alone");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 does not write its placeholder over a token stored while it retired the old one", { timeout: 60_000 }, async () => {
  const theirs = entryBlob(TOKEN_B, "sess-theirs", DAY_MS);
  const r = await rig("llm-budget-t3-retire-race-", [TOKEN_A, TOKEN_B], [TOKEN_A], {
    // While we revoke the near-expiry entry, another run stores a fresh one.
    cliOptions: (keyring, origin) => ({ beforeRevoke: storeFromFake(keyring, `llm-budget|t3:${origin}`, theirs) }),
  });
  try {
    seedEntry(r, STALE_TOKEN, "sess-old", 60_000);
    const result = await r.run([]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "", "used their token, stored nothing");
    assert.deepEqual(issued(r.cli.calls()), [], "no mint");
    assert.deepEqual(revoked(r.cli.calls()), ["sess-old"]);
    assert.equal(stores(r), 0, "no placeholder written over their token");
    assert.equal(storedEntry(r)?.sessionId, "sess-theirs");
    assertNoLeak(r, result);
  } finally {
    await r.server.close();
  }
});

test("t3 drops its stored entry when SIGTERM arrives during the save", { timeout: 60_000 }, async () => {
  const r = await rig("llm-budget-t3-save-sigterm-", [TOKEN_A], [TOKEN_A], {
    keyringOptions: { slowWrite: { write: 2, delayMs: 1_500 } },
  });
  try {
    const { child, result } = spawnCli(["t3", "--url", r.server.url], r.home, rigEnv(r.home, r.cli, r.keyring), {
      timeoutMs: 30_000,
    });
    await waitFor(() => stores(r) >= 2, 10_000);
    assert.equal(stores(r), 2, "the save started");
    child.kill("SIGTERM");
    const done = await result;
    assert.equal(done.code, 143);
    assert.equal(done.stdout, "");
    assert.deepEqual(revoked(r.cli.calls()), ["sess-fake-1"], "the session is revoked");
    assert.equal(r.keyring.get(r.origin), undefined, "and not left stored once the save lands");
    assert.ok(!existsSync(lockPath({ XDG_RUNTIME_DIR: r.home }, r.origin)), "lock released");
    assertNoLeak(r, done);
  } finally {
    await r.server.close();
  }
});

test("t3 --forget waits out a held lock, then revokes and deletes anyway", { timeout: 90_000 }, async () => {
  const r = await rig("llm-budget-t3-forget-locked-", [TOKEN_A], [TOKEN_A]);
  try {
    seedEntry(r, TOKEN_A, "sess-cached", DAY_MS);
    const path = lockPath({ XDG_RUNTIME_DIR: r.home }, r.origin);
    writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "held-by-test" }), { mode: 0o600 });
    const forget = await r.run(["--forget"]);
    assert.equal(forget.code, 0, forget.stdout + forget.stderr);
    assert.ok(forget.elapsedMs >= 14_000 && forget.elapsedMs < 30_000, `took ${forget.elapsedMs}ms`);
    assert.deepEqual(docOf(forget).forget, { found: true, revoke: "revoked", deleted: true });
    assert.deepEqual(revoked(r.cli.calls()), ["sess-cached"]);
    assert.equal(r.keyring.get(r.origin), undefined);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).nonce, "held-by-test", "the holder's lock is left alone");
    assertNoLeak(r, forget);
  } finally {
    await r.server.close();
  }
});
