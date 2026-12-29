import { spawn } from "node:child_process";

/**
 * A thin wrapper over the OS keyring CLI: `secret-tool` (libsecret) on Linux
 * and `security` (Keychain) on macOS. Secrets travel over the child's stdin
 * or stdout only, never its argv, so they do not show up in `ps`. There is no
 * plaintext-file fallback: when no keyring works, callers get a reason string
 * and must not store anything.
 */

export type KeyringBackend = "secret-tool" | "security";

/** Every entry this tool writes uses this service name; the account names the entry. */
export const KEYRING_SERVICE = "llm-budget";
const KEYRING_TIMEOUT_MS = 10_000;
/** `security`'s exit status for errSecItemNotFound. */
const SECURITY_NOT_FOUND = 44;

export type KeyringRead =
  | { kind: "found"; secret: string }
  | { kind: "missing" }
  | { kind: "unavailable"; reason: string };

export interface Keyring {
  backend: KeyringBackend;
  read: (account: string) => Promise<KeyringRead>;
  /**
   * Resolves to null when stored, else a short reason it was not. The reason
   * never quotes `secret` or any of `redact` (e.g. the token inside it).
   */
  write: (account: string, label: string, secret: string, redact?: string[]) => Promise<string | null>;
  /** Resolves to true when an entry was deleted (or none was there to delete). */
  remove: (account: string) => Promise<boolean>;
}

export type KeyringChoice = { ok: true; keyring: Keyring } | { ok: false; reason: string };

interface ToolRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run the keyring tool without a shell; `input` goes to stdin, never argv. */
function runTool(bin: string, args: string[], input: string): Promise<ToolRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), KEYRING_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      if ("code" in error && error.code === "ENOENT") reject(new Error(`${bin} not found`));
      else reject(new Error(`could not run ${bin}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {
      // The tool may exit without reading stdin; its exit status says why.
    });
    child.stdin.end(input);
  });
}

/** Long hex runs (a hex-encoded secret, a token) never reach a note. */
const LONG_HEX = /[0-9a-f]{32,}/gi;

/**
 * First line of the tool's stderr, short: enough to say why without dumping
 * output. Every non-empty string in `secrets` (the whole stored blob, the
 * token inside it) and long hex runs are redacted, longest first; with
 * `quoteStderr` false only the exit status is used.
 */
function toolReason(bin: string, action: string, run: ToolRun, secrets: string[] = [], quoteStderr = true): string {
  if (run.code === null) return `${bin} ${action} timed out (is the keyring locked?)`;
  const first = quoteStderr ? run.stderr.split("\n").find((part) => part.trim() !== "")?.trim() : undefined;
  const ordered = secrets.filter((secret) => secret !== "").sort((a, b) => b.length - a.length);
  const scrubbed = ordered.reduce((text, secret) => text?.split(secret).join("[redacted]"), first);
  const line = scrubbed?.replace(LONG_HEX, "[redacted]").slice(0, 200);
  return line ? `${bin} ${action} failed: ${line}` : `${bin} ${action} exited with status ${run.code}`;
}

type ToolOutcome = { ran: true; run: ToolRun } | { ran: false; reason: string };

async function tryRun(bin: string, args: string[], input = ""): Promise<ToolOutcome> {
  try {
    return { ran: true, run: await runTool(bin, args, input) };
  } catch (error) {
    return { ran: false, reason: error instanceof Error ? error.message : `could not run ${bin}` };
  }
}

function secretToolKeyring(bin: string): Keyring {
  const attributes = (account: string): string[] => ["service", KEYRING_SERVICE, "account", account];
  return {
    backend: "secret-tool",
    read: async (account) => {
      const outcome = await tryRun(bin, ["lookup", ...attributes(account)]);
      if (!outcome.ran) return { kind: "unavailable", reason: outcome.reason };
      const run = outcome.run;
      if (run.code === 0 && run.stdout !== "") return { kind: "found", secret: run.stdout };
      // A plain miss exits 1 without a message; anything on stderr is a broken keyring.
      if (run.stderr.trim() === "" && run.code !== null) return { kind: "missing" };
      return { kind: "unavailable", reason: toolReason(bin, "lookup", run) };
    },
    write: async (account, label, secret, redact = []) => {
      // secret-tool reads the secret from stdin when stdin is not a terminal.
      const outcome = await tryRun(bin, ["store", `--label=${label}`, ...attributes(account)], secret);
      if (!outcome.ran) return outcome.reason;
      return outcome.run.code === 0 ? null : toolReason(bin, "store", outcome.run, [secret, ...redact]);
    },
    remove: async (account) => {
      const outcome = await tryRun(bin, ["clear", ...attributes(account)]);
      return outcome.ran && outcome.run.code === 0;
    },
  };
}

/**
 * True for one word for `security -i`'s line parser: words are kept free of
 * whitespace, quotes and backslashes instead of relying on its quoting rules.
 * Anything else is refused, not rewritten, so the entry written is the entry
 * read and removed.
 */
function isBareWord(text: string): boolean {
  return text !== "" && !/[\s"'\\]/.test(text);
}

const NOT_BARE = "the keyring entry name has characters `security -i` cannot take";

/** `find-generic-password -w` prints printable data as-is and anything else as hex. */
function decodeSecurityPassword(stdout: string): string {
  const text = stdout.replace(/\n$/, "");
  if (text.startsWith("{") || !/^(?:[0-9a-fA-F]{2})+$/.test(text)) return text;
  return Buffer.from(text, "hex").toString("utf8");
}

function securityKeyring(bin: string): Keyring {
  const read = async (account: string): Promise<KeyringRead> => {
    if (!isBareWord(account)) return { kind: "unavailable", reason: NOT_BARE };
    const outcome = await tryRun(bin, ["find-generic-password", "-s", KEYRING_SERVICE, "-a", account, "-w"]);
    if (!outcome.ran) return { kind: "unavailable", reason: outcome.reason };
    const run = outcome.run;
    if (run.code === 0) return { kind: "found", secret: decodeSecurityPassword(run.stdout) };
    if (run.code === SECURITY_NOT_FOUND) return { kind: "missing" };
    return { kind: "unavailable", reason: toolReason(bin, "find-generic-password", run) };
  };
  return {
    backend: "security",
    read,
    write: async (account, label, secret) => {
      // `add-generic-password -w <secret>` would put the secret on argv. Its
      // interactive mode reads the same command from stdin instead, and -X
      // takes the data as hex, so the JSON needs no quoting.
      if (![KEYRING_SERVICE, account, label].every(isBareWord)) return NOT_BARE;
      const hex = Buffer.from(secret, "utf8").toString("hex");
      const command = ["add-generic-password", "-U", "-s", KEYRING_SERVICE, "-a", account, "-l", label, "-X", hex].join(" ");
      const outcome = await tryRun(bin, ["-i"], `${command}\n`);
      if (!outcome.ran) return outcome.reason;
      // Interactive mode may echo the command, hex secret included: quote no stderr.
      if (outcome.run.code !== 0) return toolReason(bin, "-i add-generic-password", outcome.run, [], false);
      // Interactive mode may exit 0 after a failed command: read it back to be sure.
      const check = await read(account);
      if (check.kind === "found" && check.secret === secret) return null;
      return check.kind === "unavailable" ? check.reason : `${bin} add-generic-password did not store the entry`;
    },
    remove: async (account) => {
      if (!isBareWord(account)) return false;
      const outcome = await tryRun(bin, ["delete-generic-password", "-s", KEYRING_SERVICE, "-a", account]);
      return outcome.ran && (outcome.run.code === 0 || outcome.run.code === SECURITY_NOT_FOUND);
    },
  };
}

/**
 * Pick the keyring for this platform. `LLM_BUDGET_KEYRING_BIN` overrides the
 * tool's path and `LLM_BUDGET_KEYRING_BACKEND` (`secret-tool` | `security`)
 * the protocol, mainly so tests can use a fake tool.
 */
export function keyringFromEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): KeyringChoice {
  const requested = env.LLM_BUDGET_KEYRING_BACKEND || "";
  let backend: KeyringBackend;
  if (requested === "secret-tool" || requested === "security") backend = requested;
  else if (requested !== "") return { ok: false, reason: `unknown LLM_BUDGET_KEYRING_BACKEND "${requested.slice(0, 40)}"` };
  else if (platform === "darwin") backend = "security";
  else if (platform === "linux" || platform === "freebsd" || platform === "openbsd") backend = "secret-tool";
  else return { ok: false, reason: `no supported keyring on ${platform}` };
  const bin = env.LLM_BUDGET_KEYRING_BIN || (backend === "security" ? "/usr/bin/security" : "secret-tool");
  return { ok: true, keyring: backend === "security" ? securityKeyring(bin) : secretToolKeyring(bin) };
}
