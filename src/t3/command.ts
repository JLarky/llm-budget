import { DEFAULT_T3_URL, fetchT3ServerConfig, T3Error, type T3ErrorCode } from "./client.js";
import { mapServerConfig, type T3ProviderUsage } from "./usage.js";

export const T3_HELP = `llm-budget t3 — usage limits from the running T3 Code server, as JSON

Usage:
  llm-budget t3 [--url <base-url>]

Prints one JSON document on stdout with the same limits as T3's Usage page
(Codex, Claude, Grok Build, Antigravity, ...): usedPercent, leftPercent,
resetsAt and pace ("ahead" | "on" | "under") per window.

It mints a 2-minute read-only session with \`t3 auth session issue\`, reads
the config over T3's WebSocket, and revokes the session. Provider APIs are
never called directly. A session is only minted for a loopback URL
(localhost, 127.0.0.0/8, ::1); other hosts need LLM_BUDGET_T3_TOKEN.

Options:
  --url <base-url>   T3 server (default ${DEFAULT_T3_URL}, env LLM_BUDGET_T3_URL).
                     Only the origin counts: a path prefix is ignored, and a
                     URL with a username or password is rejected.

Environment:
  LLM_BUDGET_T3_URL     Default for --url
  LLM_BUDGET_T3_BIN     t3 executable used to mint the session (default: t3)
  LLM_BUDGET_T3_TOKEN   Existing bearer token to use instead (not revoked)

Exit status 0 on success. On failure the JSON has an "error" object with a
code: usage, t3_unreachable, t3_cli_unavailable, t3_auth_failed,
t3_token_required, t3_rpc_failed, or t3_protocol_error.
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

export interface T3CommandResult {
  exitCode: number;
  /** The single JSON document for stdout, or help text. */
  output: string;
}

function parseUrlFlag(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--url") return args[i + 1] ?? "";
    if (arg.startsWith("--url=")) return arg.slice("--url=".length);
  }
  return null;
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
    // Not a URL, so there is no userinfo part to hide; drop anything before "@" anyway.
    return { ok: false, shown: raw.replace(/^[^@]*@/, ""), message: "Invalid T3 URL." };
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

export async function t3Command(args: string[], env: NodeJS.ProcessEnv): Promise<T3CommandResult> {
  if (args.includes("-h") || args.includes("--help") || args[0] === "help") {
    return { exitCode: 0, output: T3_HELP };
  }
  const flagUrl = parseUrlFlag(args);
  const parsedUrl = parseBaseUrl(flagUrl || env.LLM_BUDGET_T3_URL || DEFAULT_T3_URL);
  const url = parsedUrl.ok ? parsedUrl.origin : parsedUrl.shown;
  const unknown = args.filter((arg, i) => arg !== "--url" && args[i - 1] !== "--url" && !arg.startsWith("--url="));
  if (flagUrl === "" || unknown.length > 0) {
    const detail = flagUrl === "" ? "--url needs a value" : `Unknown argument: ${unknown[0]}`;
    return errorReport(url, "usage", `${detail}. Run \`llm-budget t3 --help\`.`);
  }
  if (!parsedUrl.ok) return errorReport(url, "usage", parsedUrl.message);
  try {
    const config = await fetchT3ServerConfig({
      url,
      t3Bin: env.LLM_BUDGET_T3_BIN || "t3",
      token: env.LLM_BUDGET_T3_TOKEN || undefined,
    });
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
    // fetchT3ServerConfig only throws T3Error, with the token redacted.
    if (error instanceof T3Error) return errorReport(url, error.code, error.message);
    return errorReport(url, "t3_rpc_failed", "Unexpected failure while reading the T3 config.");
  }
}
