import {
  DEFAULT_T3_URL,
  fetchT3ServerConfig,
  forgetCachedToken,
  T3Error,
  type ForgetResult,
  type T3ErrorCode,
  type T3TokenMode,
} from "./client.js";
import { acquireCacheLock } from "./cache-lock.js";
import { keyringFromEnv } from "./keyring.js";
import { DEFAULT_CACHED_TTL, keyringTokenCache, parseTokenTtl, type TokenCache } from "./token-cache.js";
import { mapServerConfig, type T3ProviderUsage } from "./usage.js";

export const T3_HELP = `llm-budget t3 — usage limits from the running T3 Code server, as JSON

Usage:
  llm-budget t3 [--url <base-url>] [--ttl <duration>]
  llm-budget t3 --once [--url <base-url>]
  llm-budget t3 --forget [--url <base-url>]

Prints one JSON document on stdout with the same limits as T3's Usage page
(Codex, Claude, Grok Build, Antigravity, ...): usedPercent, leftPercent,
resetsAt and pace ("ahead" | "on" | "under") per window. Provider APIs are
never called directly.

Token: by default it reuses a read-only (orchestration:read) T3 session token
cached in the OS keyring (macOS Keychain via \`security\`, Linux Secret
Service via \`secret-tool\`). When there is none, it has under 5 minutes
left, or T3 rejects it, a new one is minted with \`t3 auth session issue\`
(label "llm-budget t3 (cached)", lifetime --ttl) and stored. Storing prints a
warning on stderr: until the token expires, any process running as you can
read it without a prompt (macOS trusts /usr/bin/security for the entry; an
unlocked Secret Service collection is open to your processes). Without a
working keyring it falls back to --once and says so on stderr; it never writes
the token to a file. Parallel runs refresh the token under a lockfile in
$XDG_RUNTIME_DIR (else a private llm-budget-<uid> dir in the OS tmpdir) and
share it; a run that cannot get the lock within 15s falls back to --once.

A session is only minted for a loopback URL (localhost, 127.0.0.0/8, ::1);
other hosts need LLM_BUDGET_T3_TOKEN. List or revoke sessions with
\`t3 auth session list\` and \`t3 auth session revoke <session-id>\`.

Options:
  --url <base-url>   T3 server (default ${DEFAULT_T3_URL}, env LLM_BUDGET_T3_URL).
                     Only the origin counts: a path prefix is ignored, and a
                     URL with a username or password is rejected. The cache
                     is kept per origin.
  --ttl <duration>   Lifetime of a newly cached token: <n>m, <n>h or <n>d,
                     10m to 30d (default ${DEFAULT_CACHED_TTL}). An existing token is kept
                     until it is near expiry.
  --once             Mint a 2-minute token, revoke it afterwards (also on
                     Ctrl-C/SIGTERM); never read or write the keyring.
  --forget           Revoke the cached session (works while T3 is down), then
                     delete it from the keyring, and print {"forget": {...}}
                     as JSON. If the revoke fails the entry is kept, revoke
                     is "failed", and the exit status is 1.

Environment:
  LLM_BUDGET_T3_URL         Default for --url
  LLM_BUDGET_T3_BIN         t3 executable used to mint the session (default: t3)
  LLM_BUDGET_T3_TOKEN       Existing bearer token to use instead (not revoked,
                            not cached; wins over --once and the cache)
  LLM_BUDGET_KEYRING_BIN    Keyring tool path (default: security on macOS,
                            secret-tool elsewhere)
  LLM_BUDGET_KEYRING_BACKEND  secret-tool or security, to override the
                            platform default

Exit status 0 on success. On failure the JSON has an "error" object with a
code: usage, t3_unreachable, t3_cli_unavailable, t3_auth_failed,
t3_token_required, t3_rpc_failed, t3_protocol_error, or keyring_unavailable
(--forget only).
`;

export interface T3UsageReport {
  version: 1;
  source: "t3";
  url: string;
  fetchedAt: string;
  providers: T3ProviderUsage[];
}

export interface T3UsageErrorReport {
  version: 1;
  source: "t3";
  url: string;
  error: { code: T3ErrorCode | "usage"; message: string };
}

export interface T3ForgetReport {
  version: 1;
  source: "t3";
  url: string;
  forget: ForgetResult;
}

export interface T3CommandResult {
  exitCode: number;
  /** The single JSON document for stdout, or help text. */
  output: string;
}

interface T3Flags {
  url: string | null;
  ttl: string | null;
  once: boolean;
  forget: boolean;
  /** First problem with the arguments, if any. */
  problem: string | null;
}

function parseFlags(args: string[]): T3Flags {
  const flags: T3Flags = { url: null, ttl: null, once: false, forget: false, problem: null };
  const fail = (problem: string): void => {
    flags.problem ??= problem;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null];
    if (name === "--url" || name === "--ttl") {
      const value = inline ?? args[++i] ?? "";
      if (value === "") fail(`${name} needs a value`);
      if (name === "--url") flags.url = value;
      else flags.ttl = value;
    } else if ((name === "--once" || name === "--forget") && inline === null) {
      if (name === "--once") flags.once = true;
      else flags.forget = true;
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  if (flags.once && flags.forget) fail("--once and --forget cannot be combined");
  if (flags.ttl !== null && (flags.once || flags.forget)) fail("--ttl only applies to the cached token");
  return flags;
}

function errorReport(url: string, code: T3UsageErrorReport["error"]["code"], message: string): T3CommandResult {
  const report: T3UsageErrorReport = { version: 1, source: "t3", url, error: { code, message } };
  return { exitCode: 1, output: `${JSON.stringify(report, null, 2)}\n` };
}

type ParsedUrl = { ok: true; origin: string } | { ok: false; shown: string; message: string };

/** Accept an http(s) URL without credentials; the report shows only its origin. */
function parseBaseUrl(raw: string): ParsedUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Never echo what failed to parse: it may hold a password in any shape.
    return { ok: false, shown: "(invalid URL)", message: "Invalid T3 URL." };
  }
  const hadCredentials = url.username !== "" || url.password !== "";
  url.username = "";
  url.password = "";
  if (hadCredentials) {
    return {
      ok: false,
      shown: url.origin,
      message: "The T3 URL must not contain a username or password. Use LLM_BUDGET_T3_TOKEN for credentials.",
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, shown: url.origin, message: "The T3 URL must start with http:// or https://." };
  }
  return { ok: true, origin: url.origin };
}

function cacheFor(env: NodeJS.ProcessEnv, origin: string): TokenCache | { unavailable: string } {
  const choice = keyringFromEnv(env, process.platform);
  return choice.ok ? keyringTokenCache(choice.keyring, origin) : { unavailable: choice.reason };
}

function failureReport(url: string, error: Error): T3CommandResult {
  // The client only throws T3Error, with any token redacted.
  if (error instanceof T3Error) return errorReport(url, error.code, error.message);
  return errorReport(url, "t3_rpc_failed", "Unexpected failure while reading the T3 config.");
}

async function forgetCommand(url: string, env: NodeJS.ProcessEnv, t3Bin: string): Promise<T3CommandResult> {
  const cache = cacheFor(env, url);
  if ("unavailable" in cache) {
    return errorReport(url, "keyring_unavailable", `No OS keyring to forget a token from: ${cache.unavailable}.`);
  }
  try {
    const forget = await forgetCachedToken(url, t3Bin, cache, () => acquireCacheLock(env, url));
    const report: T3ForgetReport = { version: 1, source: "t3", url, forget };
    // A failed revoke keeps the entry: the job is not done, so exit non-zero.
    return { exitCode: forget.deleted ? 0 : 1, output: `${JSON.stringify(report, null, 2)}\n` };
  } catch (error) {
    return failureReport(url, error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Run `llm-budget t3`. `notify` gets stderr lines (the store warning and the
 * no-keyring note); the result holds the one stdout document.
 */
export async function t3Command(
  args: string[],
  env: NodeJS.ProcessEnv,
  notify: (line: string) => void,
): Promise<T3CommandResult> {
  if (args.includes("-h") || args.includes("--help") || args[0] === "help") {
    return { exitCode: 0, output: T3_HELP };
  }
  const flags = parseFlags(args);
  const parsedUrl = parseBaseUrl(flags.url || env.LLM_BUDGET_T3_URL || DEFAULT_T3_URL);
  const url = parsedUrl.ok ? parsedUrl.origin : parsedUrl.shown;
  if (flags.problem !== null) {
    return errorReport(url, "usage", `${flags.problem}. Run \`llm-budget t3 --help\`.`);
  }
  if (!parsedUrl.ok) return errorReport(url, "usage", parsedUrl.message);
  const ttl = parseTokenTtl(flags.ttl ?? DEFAULT_CACHED_TTL);
  if (!ttl.ok) return errorReport(url, "usage", ttl.message);
  const t3Bin = env.LLM_BUDGET_T3_BIN || "t3";
  if (flags.forget) return await forgetCommand(url, env, t3Bin);
  const externalToken = env.LLM_BUDGET_T3_TOKEN || undefined;
  let mode: T3TokenMode;
  if (externalToken !== undefined) mode = { kind: "external", token: externalToken };
  else if (flags.once) mode = { kind: "once" };
  else mode = { kind: "cached", cache: cacheFor(env, url), ttl: ttl.ttl, lock: () => acquireCacheLock(env, url) };
  try {
    const config = await fetchT3ServerConfig({ url, t3Bin, mode, notify });
    const now = new Date();
    const providers = mapServerConfig(config, now.getTime());
    if (providers === null) {
      return errorReport(url, "t3_protocol_error", "server.getConfig reply has no providers list.");
    }
    const report: T3UsageReport = {
      version: 1,
      source: "t3",
      url,
      fetchedAt: now.toISOString(),
      providers,
    };
    return { exitCode: 0, output: `${JSON.stringify(report, null, 2)}\n` };
  } catch (error) {
    return failureReport(url, error instanceof Error ? error : new Error(String(error)));
  }
}
