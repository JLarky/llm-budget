import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface CliResult {
  code: number;
  /** The signal that ended the process, if any (e.g. SIGKILL after timeoutMs). */
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

export interface CliOptions {
  /** SIGKILL the CLI if it is still running after this long. */
  timeoutMs?: number;
}

export interface SpawnedCli {
  child: ChildProcess;
  result: Promise<CliResult>;
}

/**
 * Start the compiled CLI (`dist/llm/cli.js`) in a temp HOME. Only valid after
 * `tsc`, which `npm test` guarantees.
 */
export function spawnCli(
  args: string[],
  home: string,
  env: NodeJS.ProcessEnv = {},
  options: CliOptions = {},
): SpawnedCli {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const started = Date.now();
  const child = spawn(process.execPath, [cli, ...args], {
    env: { ...process.env, ...env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = new Promise<CliResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer =
      options.timeoutMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, signal, stdout, stderr, elapsedMs: Date.now() - started });
    });
  });
  return { child, result };
}

/** Run the compiled CLI to completion; see `spawnCli`. */
export function runCli(
  args: string[],
  home: string,
  env: NodeJS.ProcessEnv = {},
  options: CliOptions = {},
): Promise<CliResult> {
  return spawnCli(args, home, env, options).result;
}
