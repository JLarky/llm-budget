import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { asJsonObject, parseJsonText, type JsonObject } from "../json-value.js";
import { runCli, spawnCli, type CliResult } from "../llm/cli-testkit.js";
import { tempHome } from "../test-home.js";
import {
  startFakeT3Server,
  writeFakeKeyring,
  writeFakeT3Cli,
  type FakeKeyring,
  type FakeKeyringBackend,
  type FakeT3Cli,
  type FakeT3Server,
  type FakeWsMode,
} from "./fake-t3-testkit.js";

const TOKEN_A = "fake-cached-token-a1b2c3";
const TOKEN_B = "fake-cached-token-d4e5f6";
const STALE_TOKEN = "fake-stale-token-778899";
const ALL_TOKENS = [TOKEN_A, TOKEN_B, STALE_TOKEN];
const DAY_MS = 86_400_000;

const WARNING_2D =
  "llm-budget: storing a T3 read token (orchestration:read, expires in 2d) in the OS keyring. " +
  "Anyone who can read your keyring can read T3 data. Use 'llm-budget t3 --once' to avoid storing it.\n";

interface Rig {
  home: string;
  cli: FakeT3Cli;
  keyring: FakeKeyring;
  server: FakeT3Server;
  /** Origin the cache is keyed by. */
  origin: string;
  run: (args: string[], env?: NodeJS.ProcessEnv) => Promise<CliResult>;
}

/** A fake T3 server accepting `accepted`, a fake `t3` minting `minted` in order, and a fake keyring. */
async function rig(
  prefix: string,
  accepted: string[],
  minted: string[],
  backend: FakeKeyringBackend = "secret-tool",
  mode: FakeWsMode = "reply",
): Promise<Rig> {
  const home = tempHome(prefix);
  const cli = writeFakeT3Cli(home, minted);
  const keyring = writeFakeKeyring(home, backend);
  const server = await startFakeT3Server({ token: accepted, mode, config: { providers: [] } });
  const run = (args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> =>
    runCli(["t3", "--url", server.url, ...args], home, {
      LLM_BUDGET_T3_BIN: cli.bin,
      LLM_BUDGET_T3_TOKEN: "",
      ...keyring.env,
      ...env,
    }, { timeoutMs: 20_000 });
  return { home, cli, keyring, server, origin: server.url, run };
}

function seedEntry(r: Rig, token: string, sessionId: string, expiresInMs: number): void {
  r.keyring.seed(
    r.origin,
    JSON.stringify({
      version: 1,
      token,
      sessionId,
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      scope: "orchestration:read",
    }),
  );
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

test("t3 --forget deletes locally and skips the revoke when T3 is down", { timeout: 60_000 }, async () => {
  const home = tempHome("llm-budget-t3-forget-down-");
  const cli = writeFakeT3Cli(home, TOKEN_A);
  const keyring = writeFakeKeyring(home, "secret-tool");
  const url = await closedPortUrl();
  keyring.seed(
    url,
    JSON.stringify({
      version: 1,
      token: TOKEN_A,
      sessionId: "sess-cached",
      expiresAt: new Date(Date.now() + DAY_MS).toISOString(),
      scope: "orchestration:read",
    }),
  );
  const result = await runCli(["t3", "--forget", "--url", url], home, {
    LLM_BUDGET_T3_BIN: cli.bin,
    ...keyring.env,
  }, { timeoutMs: 20_000 });
  assert.equal(result.code, 0, result.stdout);
  const forget = asJsonObject(docOf(result).forget);
  assert.equal(forget?.found, true);
  assert.equal(forget?.revoke, "skipped");
  assert.equal(forget?.deleted, true);
  assert.match(String(forget?.revokeNote), /not reachable.*t3 auth session revoke sess-cached/);
  assert.deepEqual(cli.calls(), [], "no revoke attempted");
  assert.equal(keyring.get(url), undefined);
  assert.ok(!(result.stdout + result.stderr).includes(TOKEN_A));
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
  const r = await rig("llm-budget-t3-cache-sigterm-", [TOKEN_A], [TOKEN_A], "secret-tool", "silent");
  try {
    const { child, result } = spawnCli(["t3", "--url", r.server.url], r.home, {
      LLM_BUDGET_T3_BIN: r.cli.bin,
      LLM_BUDGET_T3_TOKEN: "",
      ...r.keyring.env,
    }, { timeoutMs: 20_000 });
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
  const r = await rig("llm-budget-t3-security-", [TOKEN_A], [TOKEN_A], "security");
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
