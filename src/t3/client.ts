import { execFile } from "node:child_process";
import type { WebSocket as UndiciWebSocket, WebSocketInit } from "undici-types";
import * as v from "valibot";
import { asJsonObject, parseJsonText, type JsonValue } from "../json-value.js";

/**
 * Reads the server config of a running T3 Code server the same way its own
 * web client does, with a short-lived read-only session:
 *
 * 1. `GET /.well-known/t3/environment` (public) proves the server is up and
 *    names the orchestration protocol version `/ws` expects.
 * 2. `t3 auth session issue --scope orchestration:read` mints a bearer token.
 *    It is T3's supported way to give a local headless client access; the
 *    token is only sent to a loopback host, never printed, and revoked when
 *    we are done (also on SIGINT/SIGTERM).
 * 3. `GET /api/auth/session` with that token tells a bad token apart from a
 *    broken socket (a refused WebSocket upgrade only surfaces as close 1006).
 * 4. One Effect RPC request, `server.getConfig`, over `/ws`.
 */

export type T3ErrorCode =
  | "t3_unreachable"
  | "t3_cli_unavailable"
  | "t3_auth_failed"
  | "t3_token_required"
  | "t3_rpc_failed"
  | "t3_protocol_error";

export class T3Error extends Error {
  readonly code: T3ErrorCode;
  constructor(code: T3ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type NodeWebSocketConstructor = new (
  url: URL,
  protocolsOrInit?: string | string[] | WebSocketInit,
) => UndiciWebSocket;
// SAFETY: Node >= 22 ships undici's WebSocket as the global, and it accepts a
// WebSocketInit with headers; the DOM lib typing only shows `protocols`.
const NodeWebSocket = globalThis.WebSocket as NodeWebSocketConstructor;

export const DEFAULT_T3_URL = "http://localhost:3773";
const PROBE_TIMEOUT_MS = 3_000;
const CLI_TIMEOUT_MS = 10_000;
const RPC_TIMEOUT_MS = 8_000;
const TOKEN_TTL = "2m";
const TOKEN_SCOPE = "orchestration:read";
const TOKEN_LABEL = "llm-budget t3";
const REVOKE_ON_SIGNAL_TIMEOUT_MS = 3_000;
/** Printable ASCII without spaces: safe in an HTTP header, nothing to inject. */
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

export interface T3ClientOptions {
  /** Base URL of the T3 server, e.g. http://localhost:3773. Only its origin is used. */
  url: string;
  /** The `t3` executable used to mint and revoke the session. */
  t3Bin: string;
  /** Use this bearer token instead of minting one (it is not revoked). */
  token?: string;
}

const EnvironmentSchema = v.object({
  orchestrationProtocolVersion: v.pipe(v.number(), v.integer()),
});

const IssuedSessionSchema = v.object({
  sessionId: v.string(),
  token: v.pipe(v.string(), v.minLength(1)),
});

const AuthSessionSchema = v.object({ authenticated: v.boolean() });

/** A system error code such as ECONNREFUSED: never carries request data. */
const SystemErrorCauseSchema = v.object({ code: v.pipe(v.string(), v.regex(/^[A-Z0-9_]+$/)) });

/** True for hosts that can only be this machine: localhost, 127.0.0.0/8, ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/**
 * A short reason for a failed request that carried the token. Raw fetch and
 * WebSocket error text can quote request headers, so only fixed strings and
 * system error codes (ECONNREFUSED, ...) are used.
 */
function authenticatedFailureReason(error: Error): string {
  if (error instanceof HttpStatusError) return error.message;
  if (error.name === "TimeoutError") return "timed out";
  const systemError = v.safeParse(SystemErrorCauseSchema, error.cause);
  if (systemError.success) return systemError.output.code;
  if (error.cause instanceof Error && /redirect/i.test(error.cause.message)) return "redirect refused";
  return "request failed";
}

function causeText(error: Error): string {
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

async function getJson(url: URL, token: string | null): Promise<JsonValue> {
  const response = await fetch(url, {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    // Never let a redirect carry the bearer token to another URL.
    redirect: token === null ? "follow" : "error",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!response.ok) throw new HttpStatusError(response.status);
  return parseJsonText(await response.text());
}

async function probeProtocolVersion(baseUrl: URL): Promise<number> {
  let body: JsonValue;
  try {
    body = await getJson(new URL("/.well-known/t3/environment", baseUrl), null);
  } catch (error) {
    const detail = error instanceof Error ? causeText(error) : String(error);
    throw new T3Error(
      "t3_unreachable",
      `T3 Code is not reachable at ${baseUrl.origin} (${detail}). Is the T3 server running?`,
    );
  }
  const parsed = v.safeParse(EnvironmentSchema, body);
  if (!parsed.success) {
    throw new T3Error(
      "t3_protocol_error",
      `${baseUrl.origin}/.well-known/t3/environment did not look like a T3 Code server.`,
    );
  }
  return parsed.output.orchestrationProtocolVersion;
}

function runT3(t3Bin: string, args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      t3Bin,
      args,
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

interface IssuedSession {
  sessionId: string;
  token: string;
}

async function issueSession(t3Bin: string): Promise<IssuedSession> {
  let stdout: string;
  try {
    stdout = await runT3(t3Bin, [
      "auth",
      "session",
      "issue",
      "--scope",
      TOKEN_SCOPE,
      "--ttl",
      TOKEN_TTL,
      "--label",
      TOKEN_LABEL,
      "--json",
    ]);
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const missing = "code" in err && err.code === "ENOENT";
    // Never echo the command's stdout: on success it carries the token.
    throw new T3Error(
      missing ? "t3_cli_unavailable" : "t3_auth_failed",
      missing
        ? `Could not run \`${t3Bin}\` to issue a T3 session token. Put the t3 CLI on PATH or set LLM_BUDGET_T3_BIN.`
        : `\`${t3Bin} auth session issue\` failed: ${err.message.split("\n")[0]}`,
    );
  }
  let parsed;
  try {
    parsed = v.safeParse(IssuedSessionSchema, parseJsonText(stdout));
  } catch {
    parsed = null;
  }
  if (!parsed?.success || !HEADER_SAFE_TOKEN.test(parsed.output.token)) {
    if (parsed?.success) await revokeSession(t3Bin, parsed.output.sessionId);
    throw new T3Error("t3_auth_failed", `\`${t3Bin} auth session issue --json\` returned unexpected output.`);
  }
  return parsed.output;
}

async function revokeSession(t3Bin: string, sessionId: string, timeoutMs = CLI_TIMEOUT_MS): Promise<void> {
  try {
    await runT3(t3Bin, ["auth", "session", "revoke", sessionId], timeoutMs);
  } catch {
    // Best effort: the session expires on its own after TOKEN_TTL.
  }
}

async function assertAuthenticated(baseUrl: URL, token: string): Promise<void> {
  let body: JsonValue;
  try {
    body = await getJson(new URL("/api/auth/session", baseUrl), token);
  } catch (error) {
    throw new T3Error(
      "t3_unreachable",
      `T3 Code stopped answering at ${baseUrl.origin}/api/auth/session (${authenticatedFailureReason(error instanceof Error ? error : new Error(String(error)))}).`,
    );
  }
  const parsed = v.safeParse(AuthSessionSchema, body);
  if (!parsed.success) {
    throw new T3Error("t3_protocol_error", "Unexpected reply from /api/auth/session.");
  }
  if (!parsed.output.authenticated) {
    throw new T3Error(
      "t3_auth_failed",
      `T3 Code at ${baseUrl.origin} rejected the session token. A token minted by the local t3 CLI only works for the server on this machine.`,
    );
  }
}

function websocketUrl(baseUrl: URL, protocolVersion: number): URL {
  const url = new URL("/ws", baseUrl);
  url.protocol = baseUrl.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("orchestrationProtocol", String(protocolVersion));
  return url;
}

/** Pull a readable message out of an Effect RPC failure cause. */
function failureMessage(exit: JsonValue | undefined): string {
  const text = JSON.stringify(exit ?? null);
  const match = /"message":"((?:[^"\\]|\\.)*)"/.exec(text);
  return match?.[1] ?? text.slice(0, 300);
}

/** One request/response over T3's Effect RPC WebSocket (JSON serialization). */
function rpcCall(url: URL, token: string, method: string): Promise<JsonValue> {
  return new Promise((resolve, reject) => {
    const requestId = "1";
    let settled = false;
    let ws: UndiciWebSocket;
    try {
      ws = new NodeWebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    } catch {
      // The error text may quote the authorization header.
      reject(new T3Error("t3_rpc_failed", `Could not open the T3 WebSocket at ${url.origin}.`));
      return;
    }
    // close() below waits, without a time limit, for the peer to answer the
    // close frame, so the caller must exit the process once it is done.
    const finish = (error: T3Error | null, value: JsonValue | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Already closing.
      }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new T3Error("t3_rpc_failed", `No reply to ${method} within ${RPC_TIMEOUT_MS / 1000}s.`), null),
      RPC_TIMEOUT_MS,
    );
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ _tag: "Request", id: requestId, tag: method, payload: {}, headers: [] }));
    });
    ws.addEventListener("message", (event) => {
      let message: JsonValue;
      try {
        message = parseJsonText(String(event.data));
      } catch {
        finish(new T3Error("t3_protocol_error", "T3 sent a non-JSON WebSocket frame."), null);
        return;
      }
      const frame = asJsonObject(message);
      if (!frame) return;
      if (frame._tag === "Defect" || frame._tag === "ClientProtocolError") {
        finish(new T3Error("t3_rpc_failed", `T3 RPC error: ${failureMessage(frame)}`), null);
        return;
      }
      if (frame._tag !== "Exit" || String(frame.requestId) !== requestId) return;
      const exit = asJsonObject(frame.exit);
      if (exit?._tag === "Success") {
        finish(null, exit.value ?? null);
      } else {
        const text = failureMessage(exit?.cause);
        const auth = /authoriz|scope|permission/i.test(text);
        finish(new T3Error(auth ? "t3_auth_failed" : "t3_rpc_failed", `${method} failed: ${text}`), null);
      }
    });
    ws.addEventListener("close", (event) => {
      finish(
        new T3Error("t3_rpc_failed", `T3 closed the WebSocket before replying (code ${event.code}).`),
        null,
      );
    });
    ws.addEventListener("error", () => {
      // A close event always follows; it carries the code.
    });
  });
}

/** Keep the token out of any message, whatever produced it. */
function redacted(error: Error, token: string): T3Error {
  const code = error instanceof T3Error ? error.code : "t3_rpc_failed";
  return new T3Error(code, error.message.split(token).join("[redacted]"));
}

/** Revoke the minted session if the user interrupts, then exit like the signal would. */
function revokeOnSignal(t3Bin: string, sessionId: string): () => void {
  const onSignal = (signal: NodeJS.Signals): void => {
    void revokeSession(t3Bin, sessionId, REVOKE_ON_SIGNAL_TIMEOUT_MS).finally(() =>
      process.exit(signal === "SIGINT" ? 130 : 143),
    );
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

/**
 * Fetch T3's `server.getConfig` payload, which carries every provider's usage
 * limits. Endpoints resolve from the URL's origin; a path prefix is ignored.
 */
export async function fetchT3ServerConfig(options: T3ClientOptions): Promise<JsonValue> {
  const baseUrl = new URL(options.url);
  if (options.token !== undefined && !HEADER_SAFE_TOKEN.test(options.token)) {
    throw new T3Error(
      "t3_auth_failed",
      "LLM_BUDGET_T3_TOKEN is not a valid bearer token (expected printable ASCII without spaces or line breaks).",
    );
  }
  if (options.token === undefined && !isLoopbackHost(baseUrl.hostname)) {
    throw new T3Error(
      "t3_token_required",
      `${baseUrl.origin} is not a loopback address, so no session is minted with the local t3 CLI. Set LLM_BUDGET_T3_TOKEN to a token issued by that server.`,
    );
  }
  const protocolVersion = await probeProtocolVersion(baseUrl);
  const issued = options.token === undefined ? await issueSession(options.t3Bin) : null;
  const token = options.token ?? issued?.token ?? "";
  const stopSignalRevoke = issued ? revokeOnSignal(options.t3Bin, issued.sessionId) : () => {};
  try {
    await assertAuthenticated(baseUrl, token);
    return await rpcCall(websocketUrl(baseUrl, protocolVersion), token, "server.getConfig");
  } catch (error) {
    throw redacted(error instanceof Error ? error : new Error(String(error)), token);
  } finally {
    if (issued) await revokeSession(options.t3Bin, issued.sessionId);
    stopSignalRevoke();
  }
}
