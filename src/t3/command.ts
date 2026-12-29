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
never called directly.

Options:
  --url <base-url>   T3 server (default ${DEFAULT_T3_URL}, env LLM_BUDGET_T3_URL)

Environment:
  LLM_BUDGET_T3_URL     Default for --url
  LLM_BUDGET_T3_BIN     t3 executable used to mint the session (default: t3)
  LLM_BUDGET_T3_TOKEN   Existing bearer token to use instead (not revoked)

Exit status 0 on success. On failure the JSON has an "error" object with a
code: t3_unreachable, t3_cli_unavailable, t3_auth_failed, t3_rpc_failed, or
t3_protocol_error.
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

export async function t3Command(args: string[], env: NodeJS.ProcessEnv): Promise<T3CommandResult> {
  if (args.includes("-h") || args.includes("--help") || args[0] === "help") {
    return { exitCode: 0, output: T3_HELP };
  }
  const flagUrl = parseUrlFlag(args);
  const url = (flagUrl ?? env.LLM_BUDGET_T3_URL ?? DEFAULT_T3_URL).replace(/\/+$/, "");
  const unknown = args.filter((arg, i) => arg !== "--url" && args[i - 1] !== "--url" && !arg.startsWith("--url="));
  if (flagUrl === "" || unknown.length > 0) {
    const detail = flagUrl === "" ? "--url needs a value" : `Unknown argument: ${unknown[0]}`;
    return errorReport(url, "usage", `${detail}. Run \`llm-budget t3 --help\`.`);
  }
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
    if (error instanceof T3Error) return errorReport(url, error.code, error.message);
    const message = error instanceof Error ? error.message : String(error);
    return errorReport(url, "t3_rpc_failed", message);
  }
}
