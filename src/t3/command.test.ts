import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runCli } from "../llm/cli-testkit.js";
import { parseJsonText, asJsonObject } from "../json-value.js";
import { tempHome } from "../test-home.js";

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
