import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runCli as runCliRaw, spawnCli as spawnCliRaw, type CliOptions, type CliResult } from "../llm/cli-testkit.js";
import { parseJsonText, asJsonObject, asJsonArray } from "../json-value.js";
import { tempHome } from "../test-home.js";
import {
  FAKE_SESSION_ID,
  startFakeT3Server,
  writeFakeKeyring,
  writeFakeT3Cli,
  type FakeWsMode,
} from "./fake-t3-testkit.js";

/**
 * Never let a test reach the real OS keyring: unless a test passes its own
 * fake, the keyring tool does not exist (and the default mode falls back to
 * --once).
 */
const NO_KEYRING = { LLM_BUDGET_KEYRING_BIN: "/nonexistent/llm-budget-keyring", LLM_BUDGET_KEYRING_BACKEND: "secret-tool" };

function runCli(args: string[], home: string, env: NodeJS.ProcessEnv = {}, options: CliOptions = {}): Promise<CliResult> {
  return runCliRaw(args, home, { ...NO_KEYRING, ...env }, options);
}

function spawnCli(args: string[], home: string, env: NodeJS.ProcessEnv, options: CliOptions): ReturnType<typeof spawnCliRaw> {
  return spawnCliRaw(args, home, { ...NO_KEYRING, ...env }, options);
}

/** Answers the two plain-HTTP T3 endpoints the command calls before `/ws`. */
async function fakeT3(authenticated: boolean): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") {
      res.end(JSON.stringify({ serverVersion: "0.0.0-test", orchestrationProtocolVersion: 2 }));
    } else if (req.url === "/api/auth/session") {
      res.end(JSON.stringify({ authenticated }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: listen() on a TCP host/port always yields AddressInfo, never a pipe name.
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

/** A port that was just free, so nothing answers on it. */
async function closedPortUrl(): Promise<string> {
  const { server, url } = await fakeT3(true);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return url;
}

interface ErrorField {
  code: string;
  message: string;
}

function errorOf(stdout: string): ErrorField {
  const doc = asJsonObject(parseJsonText(stdout));
  assert.equal(doc?.version, 1);
  assert.equal(doc?.source, "t3");
  const error = asJsonObject(doc?.error);
  return { code: String(error?.code), message: String(error?.message) };
}

test("t3 prints a t3_unreachable JSON error and exits non-zero when T3 is down", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-down-");
  const url = await closedPortUrl();
  const result = await runCli(["t3", "--url", url], home, { LLM_BUDGET_T3_BIN: "/nonexistent/t3" });
  assert.equal(result.code, 1);
  const error = errorOf(result.stdout);
  assert.equal(error.code, "t3_unreachable");
  assert.match(error.message, /not reachable/);
  // The env default is used when --url is absent.
  const viaEnv = await runCli(["t3"], home, { LLM_BUDGET_T3_URL: url, LLM_BUDGET_T3_BIN: "/nonexistent/t3" });
  assert.equal(viaEnv.code, 1);
  assert.equal(errorOf(viaEnv.stdout).code, "t3_unreachable");
});

test("t3 reports t3_auth_failed when the server rejects the token", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-auth-");
  const { server, url } = await fakeT3(false);
  try {
    const result = await runCli(["t3", `--url=${url}`], home, { LLM_BUDGET_T3_TOKEN: "test-token" });
    assert.equal(result.code, 1);
    assert.equal(errorOf(result.stdout).code, "t3_auth_failed");
    assert.doesNotMatch(result.stdout, /test-token/);
  } finally {
    server.close();
  }
});

test("t3 reports t3_cli_unavailable when the t3 CLI is missing", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-nocli-");
  const { server, url } = await fakeT3(true);
  try {
    const result = await runCli(["t3", "--url", url], home, {
      LLM_BUDGET_T3_BIN: "/nonexistent/t3",
      LLM_BUDGET_T3_TOKEN: "",
    });
    assert.equal(result.code, 1);
    assert.equal(errorOf(result.stdout).code, "t3_cli_unavailable");
  } finally {
    server.close();
  }
});

test("t3 rejects unknown arguments with a JSON usage error", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-args-");
  const result = await runCli(["t3", "--bogus"], home);
  assert.equal(result.code, 1);
  assert.equal(errorOf(result.stdout).code, "usage");
  const help = await runCli(["t3", "--help"], home);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /llm-budget t3/);
});

const MINTED_TOKEN = "fake-minted-token-6c1d0e";

const CONFIG = parseJsonText(
  JSON.stringify({
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      usageLimits: {
        checkedAt: "2026-12-29T00:59:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 52 }],
      },
    },
    { instanceId: "kiro", driver: "kiro", enabled: false, installed: true },
  ],
  }),
);

interface MintedRun {
  result: CliResult;
  calls: string[][];
  keyringCalls: string[][];
  upgrades: number;
}

/**
 * Run `llm-budget t3 --once` against a fake server with a fake `t3` CLI that
 * mints MINTED_TOKEN, and a working fake keyring that must stay untouched.
 */
async function runMinted(prefix: string, mode: FakeWsMode): Promise<MintedRun> {
  const home = tempHome(prefix);
  const cli = writeFakeT3Cli(home, MINTED_TOKEN);
  const keyring = writeFakeKeyring(home, "secret-tool");
  const server = await startFakeT3Server({ token: MINTED_TOKEN, mode, config: CONFIG });
  try {
    const result = await runCli(["t3", "--once", "--url", `${server.url}/some/prefix/`], home, {
      LLM_BUDGET_T3_BIN: cli.bin,
      LLM_BUDGET_T3_TOKEN: "",
      LLM_BUDGET_T3_URL: "",
      ...keyring.env,
    }, { timeoutMs: 20_000 });
    return { result, calls: cli.calls(), keyringCalls: keyring.calls(), upgrades: server.upgrades() };
  } finally {
    await server.close();
  }
}

/** The minted token stays out of all output, the keyring was not used, and the session was revoked. */
function assertCleanedUp(run: MintedRun): void {
  assert.equal(run.result.signal, null, "the CLI exited on its own");
  assert.ok(!run.result.stdout.includes(MINTED_TOKEN), "token not in stdout");
  assert.equal(run.result.stderr, "", "no warning or note with --once");
  assert.deepEqual(run.calls[0], [
    "auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "2m", "--label", "llm-budget t3", "--json",
  ]);
  assert.deepEqual(run.calls.at(-1), ["auth", "session", "revoke", FAKE_SESSION_ID]);
  assert.deepEqual(run.keyringCalls, [], "--once never touches the keyring");
  assert.equal(run.upgrades, 1);
}

test("t3 maps server.getConfig, revokes the session and exits", { timeout: 30_000 }, async () => {
  const run = await runMinted("llm-budget-t3-ok-", "reply");
  assertCleanedUp(run);
  assert.equal(run.result.code, 0);
  const doc = asJsonObject(parseJsonText(run.result.stdout));
  // The path prefix is dropped: endpoints resolve from the origin.
  assert.match(String(doc?.url), /^http:\/\/127\.0\.0\.1:\d+$/);
  const providers = asJsonArray(doc?.providers) ?? [];
  assert.equal(providers.length, 1);
  const codex = asJsonObject(providers[0] ?? null);
  assert.equal(codex?.id, "codex");
  assert.equal(codex?.status, "available");
  const window = asJsonObject(asJsonArray(codex?.windows ?? null)?.[0] ?? null);
  assert.equal(window?.usedPercent, 52);
  assert.equal(window?.leftPercent, 48);
});

test("t3 exits promptly when the peer never answers the WebSocket close", { timeout: 30_000 }, async () => {
  const run = await runMinted("llm-budget-t3-noclose-", "reply-ignore-close");
  assertCleanedUp(run);
  assert.equal(run.result.code, 0);
  assert.ok(run.result.elapsedMs < 4_000, `exited after ${run.result.elapsedMs}ms`);
});

test("t3 reports an RPC failure without leaking the token", { timeout: 30_000 }, async () => {
  const run = await runMinted("llm-budget-t3-rpcerr-", "rpc-error");
  assertCleanedUp(run);
  assert.equal(run.result.code, 1);
  const error = errorOf(run.result.stdout);
  assert.equal(error.code, "t3_rpc_failed");
  assert.match(error.message, /server\.getConfig failed: config unavailable for Bearer \[redacted\]/);
});

test("t3 times out when the server never replies, then revokes and exits", { timeout: 30_000 }, async () => {
  const run = await runMinted("llm-budget-t3-timeout-", "silent");
  assertCleanedUp(run);
  assert.equal(run.result.code, 1);
  const error = errorOf(run.result.stdout);
  assert.equal(error.code, "t3_rpc_failed");
  assert.match(error.message, /No reply to server\.getConfig/);
  // 8s RPC timeout, then an immediate exit despite the unanswered close.
  assert.ok(run.result.elapsedMs < 12_000, `exited after ${run.result.elapsedMs}ms`);
});

test("t3 --once revokes the session when interrupted with SIGTERM", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-sigterm-");
  const cli = writeFakeT3Cli(home, MINTED_TOKEN);
  const server = await startFakeT3Server({ token: MINTED_TOKEN, mode: "silent" });
  try {
    const { child, result } = spawnCli(["t3", "--once", "--url", server.url], home, {
      LLM_BUDGET_T3_BIN: cli.bin,
      LLM_BUDGET_T3_TOKEN: "",
    }, { timeoutMs: 20_000 });
    const deadline = Date.now() + 5_000;
    while (server.upgrades() === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(server.upgrades(), 1, "the CLI reached the WebSocket");
    child.kill("SIGTERM");
    const done = await result;
    assert.equal(done.code, 143);
    assert.deepEqual(cli.calls().at(-1), ["auth", "session", "revoke", FAKE_SESSION_ID]);
    assert.ok(!done.stdout.includes(MINTED_TOKEN) && !done.stderr.includes(MINTED_TOKEN));
  } finally {
    await server.close();
  }
});

test("t3 does not mint a session for a non-loopback URL", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-remote-");
  const cli = writeFakeT3Cli(home, MINTED_TOKEN);
  // TEST-NET-1: never routed, and never contacted since the check comes first.
  const result = await runCli(["t3", "--url", "http://192.0.2.10:3773"], home, {
    LLM_BUDGET_T3_BIN: cli.bin,
    LLM_BUDGET_T3_TOKEN: "",
  }, { timeoutMs: 20_000 });
  assert.equal(result.code, 1);
  const error = errorOf(result.stdout);
  assert.equal(error.code, "t3_token_required");
  assert.match(error.message, /LLM_BUDGET_T3_TOKEN/);
  assert.deepEqual(cli.calls(), []);
});

test("t3 rejects a malformed LLM_BUDGET_T3_TOKEN without echoing it", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-badtoken-");
  const cli = writeFakeT3Cli(home, MINTED_TOKEN);
  const server = await startFakeT3Server({ token: MINTED_TOKEN, mode: "reply" });
  try {
    const result = await runCli(["t3", "--url", server.url], home, {
      LLM_BUDGET_T3_BIN: cli.bin,
      LLM_BUDGET_T3_TOKEN: "secret-part\r\nX-Injected: yes",
    }, { timeoutMs: 20_000 });
    assert.equal(result.code, 1);
    assert.equal(errorOf(result.stdout).code, "t3_auth_failed");
    assert.doesNotMatch(result.stdout + result.stderr, /secret-part|X-Injected/);
    assert.deepEqual(cli.calls(), []);
    assert.equal(server.upgrades(), 0);
  } finally {
    await server.close();
  }
});

test("t3 rejects credentials in --url and does not echo them", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-creds-");
  const result = await runCli(["t3", "--url", "http://alice:hunter2@127.0.0.1:1/"], home, {}, { timeoutMs: 20_000 });
  assert.equal(result.code, 1);
  const error = errorOf(result.stdout);
  assert.equal(error.code, "usage");
  assert.doesNotMatch(result.stdout + result.stderr, /alice|hunter2/);
  assert.equal(asJsonObject(parseJsonText(result.stdout))?.url, "http://127.0.0.1:1");
});

test("t3 never echoes a --url that fails to parse", { timeout: 30_000 }, async () => {
  const home = tempHome("llm-budget-t3-badurl-");
  for (const raw of ["http://user:hunter@2@bad host", "not a url hunter2", "http://user:hunter@[bad"]) {
    const result = await runCli(["t3", "--url", raw], home, {}, { timeoutMs: 20_000 });
    assert.equal(result.code, 1);
    assert.equal(errorOf(result.stdout).code, "usage");
    assert.equal(asJsonObject(parseJsonText(result.stdout))?.url, "(invalid URL)");
    assert.doesNotMatch(result.stdout + result.stderr, /hunter|bad host|user/);
  }
});
