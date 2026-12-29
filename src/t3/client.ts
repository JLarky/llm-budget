import { execFile } from "node:child_process";
import type { WebSocket as UndiciWebSocket, WebSocketInit } from "undici-types";
import * as v from "valibot";
import { asJsonObject, parseJsonText, type JsonValue } from "../json-value.js";
import type { LockAcquire } from "./cache-lock.js";
import type { CacheLoad, CachedToken, TokenCache, TokenTtl } from "./token-cache.js";

/**
 * Reads the server config of a running T3 Code server the same way its own
 * web client does, with a short-lived read-only session:
 *
 * 1. `GET /.well-known/t3/environment` (public) proves the server is up and
 *    names the orchestration protocol version `/ws` expects.
 * 2. A bearer token: by default a cached `orchestration:read` token from the
 *    OS keyring, else one freshly minted with `t3 auth session issue` (T3's
 *    supported way to give a local headless client access) and cached. A
 *    cross-process lock covers "read the cache, mint, store" so parallel runs
 *    mint one token between them. With --once the token lives 2 minutes and
 *    is revoked when we are done. A minted session nobody holds yet is
 *    revoked on SIGINT/SIGTERM/SIGHUP. A minted token is only sent to a
 *    loopback host and never printed.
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
  | "t3_protocol_error"
  | "keyring_unavailable";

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
const ONCE_TTL = "2m";
export const TOKEN_SCOPE = "orchestration:read";
const ONCE_LABEL = "llm-budget t3";
const CACHED_LABEL = "llm-budget t3 (cached)";
/** A cached token with less time left than this is replaced, not used. */
const MIN_REMAINING_MS = 5 * 60_000;
const REVOKE_ON_SIGNAL_TIMEOUT_MS = 3_000;
/** How long a signal waits for an in-flight keyring write and the cleanup after it. */
const CLEANUP_ON_SIGNAL_TIMEOUT_MS = 5_000;
/** Printable ASCII without spaces: safe in an HTTP header, nothing to inject. */
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

/** Where the bearer token comes from, in precedence order. */
export type T3TokenMode =
  /** LLM_BUDGET_T3_TOKEN: used as given, never revoked or cached. */
  | { kind: "external"; token: string }
  /** --once: a 2-minute session, revoked afterwards; the keyring is not touched. */
  | { kind: "once" }
  /** Default: reuse the keyring's token, or mint one for `ttl` and store it. */
  | {
      kind: "cached";
      cache: TokenCache | { unavailable: string };
      ttl: TokenTtl;
      /** Take the cross-process cache lock (see cache-lock.ts). */
      lock: () => Promise<LockAcquire>;
    };

export interface T3ClientOptions {
  /** Base URL of the T3 server, e.g. http://localhost:3773. Only its origin is used. */
  url: string;
  /** The `t3` executable used to mint and revoke the session. */
  t3Bin: string;
  mode: T3TokenMode;
  /** One line for stderr (warnings and notes; never a token). */
  notify: (line: string) => void;
}

const EnvironmentSchema = v.object({
  orchestrationProtocolVersion: v.pipe(v.number(), v.integer()),
});

const IssuedSessionSchema = v.object({
  sessionId: v.pipe(v.string(), v.minLength(1)),
  token: v.pipe(v.string(), v.minLength(1)),
  expiresAt: v.optional(v.pipe(v.string(), v.isoTimestamp())),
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

export async function probeProtocolVersion(baseUrl: URL): Promise<number> {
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
      { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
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
  expiresAt?: string;
}

async function issueSession(t3Bin: string, ttl: string, label: string): Promise<IssuedSession> {
  let stdout: string;
  try {
    stdout = await runT3(t3Bin, [
      "auth",
      "session",
      "issue",
      "--scope",
      TOKEN_SCOPE,
      "--ttl",
      ttl,
      "--label",
      label,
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

/** Best effort: a session that cannot be revoked still expires on its own. */
export async function revokeSession(t3Bin: string, sessionId: string, timeoutMs = CLI_TIMEOUT_MS): Promise<boolean> {
  try {
    await runT3(t3Bin, ["auth", "session", "revoke", sessionId], timeoutMs);
    return true;
  } catch {
    return false;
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

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const GUARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Signal handling for one run that may mint a session. While a mint is in
 * flight, or its session is neither stored nor revoked yet, a signal revokes
 * it (waiting briefly for the mint to name its session id), then runs the
 * registered keyring cleanup, before exiting like the signal would. Otherwise
 * a signal just exits; `process.exit` runs the cache lock's exit hook either
 * way.
 */
interface SignalGuard {
  /** Mint a session; until `settle`, a signal revokes it. */
  issue: (ttl: string, label: string) => Promise<IssuedSession>;
  /**
   * Until `settle`, a signal also runs `cleanup` (bounded) after the revoke,
   * e.g. to drop a keyring entry naming the session it just revoked.
   */
  onSignal: (cleanup: () => Promise<void>) => void;
  /** The minted session is stored or revoked: a signal no longer revokes it or cleans up. */
  settle: () => void;
  /**
   * Resolves at once, unless a signal came in: then never, so the main flow
   * stops (stores nothing, prints nothing) while the handler revokes and exits.
   */
  checkpoint: () => Promise<void>;
  dispose: () => void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void promise.then(
      (value) => resolve(value),
      () => resolve(fallback),
    ).finally(() => clearTimeout(timer));
  });
}

function signalGuard(t3Bin: string): SignalGuard {
  let pending: Promise<string | null> | null = null;
  let cleanup: (() => Promise<void>) | null = null;
  let exiting = false;
  const checkpoint = (): Promise<void> => (exiting ? new Promise<void>(() => {}) : Promise.resolve());
  const onSignal = (signal: (typeof GUARDED_SIGNALS)[number]): void => {
    if (exiting) return;
    exiting = true;
    const session = pending;
    const clean = cleanup;
    void (async () => {
      const sessionId = session === null ? null : await withTimeout(session, REVOKE_ON_SIGNAL_TIMEOUT_MS, null);
      if (sessionId !== null) await revokeSession(t3Bin, sessionId, REVOKE_ON_SIGNAL_TIMEOUT_MS);
      if (clean !== null) await withTimeout(clean(), CLEANUP_ON_SIGNAL_TIMEOUT_MS, undefined);
    })().finally(() => process.exit(SIGNAL_EXIT_CODES[signal]));
  };
  for (const signal of GUARDED_SIGNALS) process.on(signal, onSignal);
  return {
    issue: async (ttl, label) => {
      const issuing = issueSession(t3Bin, ttl, label);
      pending = issuing.then(
        (issued) => issued.sessionId,
        () => null,
      );
      const issued = await issuing;
      await checkpoint();
      return issued;
    },
    onSignal: (fn) => {
      cleanup = fn;
    },
    settle: () => {
      pending = null;
      cleanup = null;
    },
    checkpoint,
    dispose: () => {
      for (const signal of GUARDED_SIGNALS) process.off(signal, onSignal);
    },
  };
}

function isAuthRejection(error: Error): boolean {
  return error instanceof T3Error && error.code === "t3_auth_failed";
}

/** Check the token, then read the config with it. Errors never quote the token. */
async function readConfig(baseUrl: URL, wsUrl: URL, token: string): Promise<JsonValue> {
  try {
    await assertAuthenticated(baseUrl, token);
    return await rpcCall(wsUrl, token, "server.getConfig");
  } catch (error) {
    throw redacted(error instanceof Error ? error : new Error(String(error)), token);
  }
}

type ConfigReader = (token: string) => Promise<JsonValue>;

/** The --once flow: a 2-minute session, revoked afterwards (and on a signal). */
async function withOnceSession(t3Bin: string, guard: SignalGuard, read: ConfigReader): Promise<JsonValue> {
  const issued = await guard.issue(ONCE_TTL, ONCE_LABEL);
  return await usingRevokedSession(t3Bin, guard, issued, read);
}

async function usingRevokedSession(
  t3Bin: string,
  guard: SignalGuard,
  issued: IssuedSession,
  read: ConfigReader,
): Promise<JsonValue> {
  try {
    return await read(issued.token);
  } finally {
    await revokeSession(t3Bin, issued.sessionId);
    guard.settle();
  }
}

export function storeWarning(ttl: string): string {
  return `llm-budget: storing a T3 read token (${TOKEN_SCOPE}, expires in ${ttl}) in the OS keyring, where any process running as you can read it without a prompt. Use 'llm-budget t3 --once' to avoid storing it.`;
}

function onceNote(why: string): string {
  return `llm-budget: ${why}; using a one-time 2-minute token instead, nothing stored.`;
}

const noKeyring = (reason: string): string => onceNote(`no usable OS keyring (${reason})`);

function usableEntry(load: CacheLoad, now: number): CachedToken | null {
  if (load.kind !== "hit" || load.entry.scope !== TOKEN_SCOPE) return null;
  return Date.parse(load.entry.expiresAt) - now > MIN_REMAINING_MS ? load.entry : null;
}

/** What the locked part of the cached flow decided. */
type Refresh =
  /** Use --once instead, after printing `note`. */
  | { kind: "once"; note: string }
  /** Another run stored a usable token: use it. */
  | { kind: "theirs"; token: string }
  /** Minted but not stored: use it once, then revoke it. */
  | { kind: "unsaved"; issued: IssuedSession; note: string }
  /** Minted and stored. */
  | { kind: "stored"; issued: IssuedSession };

const lostRace = (): string =>
  "llm-budget: another llm-budget run stored its own T3 token at the same time; using this run's token once, then revoking it.";

/**
 * Under the cache lock: re-read the cache (another run may have refreshed it
 * while we waited), retire the old entry, mint, and store. Entries are only
 * removed while they still belong to this run. Without the lock nothing is
 * minted for the cache.
 *
 * The lock is not what keeps sessions from leaking (a stale takeover can let
 * two runs in): the cache is re-read before the placeholder is written and
 * before the save, and read back after it. A run whose session is not the
 * stored one afterwards uses it once and revokes it.
 */
async function refreshUnderLock(
  t3Bin: string,
  mode: { cache: TokenCache; ttl: TokenTtl; lock: () => Promise<LockAcquire> },
  guard: SignalGuard,
  rejected: string | null,
): Promise<Refresh> {
  const { cache, ttl } = mode;
  const acquired = await mode.lock();
  if (!acquired.ok) return { kind: "once", note: onceNote(`could not lock the token cache (${acquired.reason})`) };
  // Each step may take a keyring or `t3` timeout: keep the lock from looking stale.
  const step = <T>(value: T): T => {
    acquired.lock.touch();
    return value;
  };
  const usableTheirs = (load: CacheLoad, ours: string | null): CachedToken | null => {
    const usable = usableEntry(load, Date.now());
    return usable && usable.sessionId !== rejected && usable.sessionId !== ours ? usable : null;
  };
  try {
    const loaded = step(await cache.load());
    if (loaded.kind === "unavailable") return { kind: "once", note: noKeyring(loaded.reason) };
    const usable = usableTheirs(loaded, null);
    if (usable) return { kind: "theirs", token: usable.token };
    if (loaded.kind === "hit") {
      // Expired, too close to expiry, or rejected: revoke it while it is still valid, then drop it.
      if (Date.parse(loaded.entry.expiresAt) > Date.now()) step(await revokeSession(t3Bin, loaded.entry.sessionId));
      step(await cache.removeIfOwner(loaded.entry.sessionId));
      // A run that took the lock over may have stored a token meanwhile: never clobber it with the placeholder.
      const again = usableTheirs(step(await cache.load()), null);
      if (again) return { kind: "theirs", token: again.token };
    }
    // Check the keyring takes a write before minting a long-lived token for it.
    const probe = step(await cache.probeWritable());
    if (!probe.ok) return { kind: "once", note: noKeyring(probe.reason) };
    guard.onSignal(async () => {
      await cache.removeIfOwner(probe.nonce);
    });
    let issued: IssuedSession;
    try {
      issued = step(await guard.issue(ttl.text, CACHED_LABEL));
    } catch (error) {
      await cache.removeIfOwner(probe.nonce);
      guard.settle();
      throw error;
    }
    const unsaved = async (seen: CacheLoad): Promise<Refresh> => {
      // The caller revokes the session after one use; clear our placeholder or entry if still there.
      step(await cache.removeIfOwner(probe.nonce, issued.sessionId));
      return { kind: "unsaved", issued, note: seen.kind === "unavailable" ? noKeyring(seen.reason) : lostRace() };
    };
    // Only overwrite our own placeholder: anything else is another run's write.
    const current = step(await cache.load());
    const theirs = usableTheirs(current, issued.sessionId);
    if (theirs) {
      await revokeSession(t3Bin, issued.sessionId);
      guard.settle();
      return { kind: "theirs", token: theirs.token };
    }
    if (!(current.kind === "pending" && current.nonce === probe.nonce)) return await unsaved(current);
    const entry: CachedToken = {
      token: issued.token,
      sessionId: issued.sessionId,
      expiresAt: issued.expiresAt ?? new Date(Date.now() + ttl.ms).toISOString(),
      scope: TOKEN_SCOPE,
    };
    await guard.checkpoint();
    const saving = cache.save(entry);
    // A signal from here on revokes the session, so it must not stay stored:
    // wait for the write, then drop the entry if it is ours.
    guard.onSignal(async () => {
      await saving;
      await cache.removeIfOwner(probe.nonce, issued.sessionId);
    });
    const saveFailed = step(await saving);
    await guard.checkpoint();
    if (saveFailed !== null) {
      // The caller revokes the session after one use; clear our placeholder (or a half-written entry).
      step(await cache.removeIfOwner(probe.nonce, issued.sessionId));
      return { kind: "unsaved", issued, note: noKeyring(saveFailed) };
    }
    // Read it back: if another run's write replaced ours, nobody would hold or revoke our session.
    const stored = step(await cache.load());
    await guard.checkpoint();
    if (!(stored.kind === "hit" && stored.entry.sessionId === issued.sessionId)) return await unsaved(stored);
    guard.settle();
    return { kind: "stored", issued };
  } finally {
    acquired.lock.release();
  }
}

/**
 * Default flow: use the keyring's token while it has time left and T3 accepts
 * it; otherwise refresh it under the cache lock and use the new one. Stored
 * sessions are never revoked here, not even on a signal.
 */
async function withCachedSession(
  options: T3ClientOptions,
  mode: { cache: TokenCache; ttl: TokenTtl; lock: () => Promise<LockAcquire> },
  guard: SignalGuard,
  read: ConfigReader,
): Promise<JsonValue> {
  const t3Bin = options.t3Bin;
  // Reading needs no lock; only a refresh does.
  const loaded = await mode.cache.load();
  if (loaded.kind === "unavailable") {
    options.notify(noKeyring(loaded.reason));
    return await withOnceSession(t3Bin, guard, read);
  }
  const usable = usableEntry(loaded, Date.now());
  let rejected: string | null = null;
  if (usable) {
    try {
      return await read(usable.token);
    } catch (error) {
      if (!(error instanceof Error && isAuthRejection(error))) throw error;
      rejected = usable.sessionId;
    }
  }
  const refresh = await refreshUnderLock(t3Bin, mode, guard, rejected);
  switch (refresh.kind) {
    case "once":
      options.notify(refresh.note);
      return await withOnceSession(t3Bin, guard, read);
    case "theirs":
      return await read(refresh.token);
    case "unsaved":
      options.notify(refresh.note);
      return await usingRevokedSession(t3Bin, guard, refresh.issued, read);
    case "stored":
      break;
  }
  const issued = refresh.issued;
  options.notify(storeWarning(mode.ttl.text));
  try {
    return await read(issued.token);
  } catch (error) {
    if (error instanceof Error && isAuthRejection(error)) {
      // A fresh token T3 refuses is useless: do not keep it around, but only drop our own entry.
      await revokeSession(t3Bin, issued.sessionId);
      await mode.cache.removeIfOwner(issued.sessionId);
    }
    throw error;
  }
}

/**
 * Fetch T3's `server.getConfig` payload, which carries every provider's usage
 * limits. Endpoints resolve from the URL's origin; a path prefix is ignored.
 */
export async function fetchT3ServerConfig(options: T3ClientOptions): Promise<JsonValue> {
  const baseUrl = new URL(options.url);
  const mode = options.mode;
  if (mode.kind === "external" && !HEADER_SAFE_TOKEN.test(mode.token)) {
    throw new T3Error(
      "t3_auth_failed",
      "LLM_BUDGET_T3_TOKEN is not a valid bearer token (expected printable ASCII without spaces or line breaks).",
    );
  }
  if (mode.kind !== "external" && !isLoopbackHost(baseUrl.hostname)) {
    throw new T3Error(
      "t3_token_required",
      `${baseUrl.origin} is not a loopback address, so no session is minted with the local t3 CLI. Set LLM_BUDGET_T3_TOKEN to a token issued by that server.`,
    );
  }
  const protocolVersion = await probeProtocolVersion(baseUrl);
  const wsUrl = websocketUrl(baseUrl, protocolVersion);
  const read: ConfigReader = (token) => readConfig(baseUrl, wsUrl, token);
  if (mode.kind === "external") return await read(mode.token);
  const guard = signalGuard(options.t3Bin);
  try {
    if (mode.kind === "once") return await withOnceSession(options.t3Bin, guard, read);
    const cache = mode.cache;
    if ("unavailable" in cache) {
      options.notify(noKeyring(cache.unavailable));
      return await withOnceSession(options.t3Bin, guard, read);
    }
    return await withCachedSession(options, { cache, ttl: mode.ttl, lock: mode.lock }, guard, read);
  } finally {
    // After a signal the handler owns the exit; never let the caller print and exit 0 first.
    await guard.checkpoint();
    guard.dispose();
  }
}

export type RevokeOutcome = "revoked" | "failed" | "not_needed";

export interface ForgetResult {
  /** An entry for this origin was in the keyring. */
  found: boolean;
  revoke: RevokeOutcome;
  /** Why the revoke failed. */
  revokeNote?: string;
  /** The keyring entry is gone (or there was none). False when it was kept because the revoke failed. */
  deleted: boolean;
}

async function t3Reachable(url: string): Promise<boolean> {
  try {
    await probeProtocolVersion(new URL(url));
    return true;
  } catch {
    return false;
  }
}

/**
 * `--forget`: revoke the cached session, then delete the keyring entry.
 * `t3 auth session revoke` works on T3's local auth store, so it needs no
 * running server. If the revoke fails the entry is kept, so the session id
 * is not lost and a later `--forget` can retry.
 */
export async function forgetCachedToken(
  url: string,
  t3Bin: string,
  cache: TokenCache,
  lock: () => Promise<LockAcquire>,
): Promise<ForgetResult> {
  // Without the lock (another run stuck for 15s) it still goes ahead: it
  // only deletes an entry it has just revoked.
  const acquired = await lock();
  try {
    const loaded = await cache.load();
    if (loaded.kind === "unavailable") {
      throw new T3Error("keyring_unavailable", `Could not read the OS keyring: ${loaded.reason}.`);
    }
    if (loaded.kind === "miss") return { found: false, revoke: "not_needed", deleted: true };
    if (loaded.kind !== "hit") {
      // A placeholder or an unreadable blob: no session to revoke.
      return { found: true, revoke: "not_needed", deleted: await deleteOrThrow(() => cache.remove()) };
    }
    const { sessionId, expiresAt } = loaded.entry;
    if (Date.parse(expiresAt) <= Date.now()) {
      return { found: true, revoke: "not_needed", deleted: await deleteOrThrow(() => cache.removeIfOwner(sessionId)) };
    }
    if (await revokeSession(t3Bin, sessionId)) {
      return { found: true, revoke: "revoked", deleted: await deleteOrThrow(() => cache.removeIfOwner(sessionId)) };
    }
    const down = (await t3Reachable(url)) ? "" : ` (T3 is not reachable at ${new URL(url).origin} either)`;
    return {
      found: true,
      revoke: "failed",
      revokeNote: `\`${t3Bin} auth session revoke ${sessionId}\` failed${down}. The keyring entry was kept so a later --forget can retry; the session expires at ${expiresAt}.`,
      deleted: false,
    };
  } finally {
    if (acquired.ok) acquired.lock.release();
  }
}

async function deleteOrThrow(remove: () => Promise<boolean>): Promise<boolean> {
  if (await remove()) return true;
  throw new T3Error("keyring_unavailable", "Could not delete the cached T3 token from the OS keyring.");
}
