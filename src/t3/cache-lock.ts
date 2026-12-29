import { createHash, randomBytes } from "node:crypto";
import { closeSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as v from "valibot";
import { parseJsonText } from "../json-value.js";

/**
 * A cross-process lock around "read the cached token, maybe mint a new one,
 * store it", so parallel runs do not each mint a long-lived session. It is an
 * `O_EXCL` lockfile (mode 0600) under $XDG_RUNTIME_DIR, else the OS tmpdir,
 * one per T3 origin. It holds no secret: only the owner's pid and a nonce.
 */

/** Total time a run waits for another run's lock before giving up. */
export const LOCK_WAIT_MS = 15_000;
/** A lock this old is taken over even if its pid looks alive (pid reuse). */
const LOCK_STALE_MS = 120_000;
const POLL_MIN_MS = 25;
const POLL_MAX_MS = 200;

export interface CacheLock {
  /** Delete the lockfile if it is still ours. Safe to call more than once. */
  release: () => void;
}

export type LockAcquire = { ok: true; lock: CacheLock } | { ok: false; reason: string };

const LockContentSchema = v.object({ pid: v.pipe(v.number(), v.integer()), nonce: v.string() });

function lockDir(env: NodeJS.ProcessEnv): string {
  const runtime = env.XDG_RUNTIME_DIR ?? "";
  return runtime !== "" && isAbsolute(runtime) ? runtime : tmpdir();
}

export function lockPath(env: NodeJS.ProcessEnv, origin: string): string {
  const uid = String(process.getuid?.() ?? "user");
  const key = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  return join(lockDir(env), `llm-budget-t3-${uid}-${key}.lock`);
}

function readLock(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function lockOwner(text: string | null): { pid: number; nonce: string } | null {
  if (text === null) return null;
  try {
    const parsed = v.safeParse(LockContentSchema, parseJsonText(text));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/** True when the lock at `path` (content `text`) belongs to nobody alive. */
function isStale(path: string, text: string | null): boolean {
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(path).mtimeMs;
  } catch {
    return false; // Gone already: the next create attempt decides.
  }
  if (ageMs > LOCK_STALE_MS) return true;
  const owner = lockOwner(text);
  // A lock without readable content may be mid-write; only age can retire it.
  return owner !== null && !pidAlive(owner.pid);
}

/**
 * Move a stale lock out of the way without deleting a fresh one that replaced
 * it in the meantime: rename it aside, then check it is the one judged stale.
 */
function retireStale(path: string, judged: string | null): void {
  const aside = `${path}.stale-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch {
    return;
  }
  if (readLock(aside) !== judged) {
    // Someone's fresh lock: put it back unless the path was taken again.
    try {
      linkSync(aside, path);
    } catch {
      // The path is taken; that owner's release still checks its nonce.
    }
  }
  try {
    unlinkSync(aside);
  } catch {
    // Nothing left to clean.
  }
}

function tryCreate(path: string, content: string): "created" | "exists" | { error: string } {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "unknown error";
    return code === "EEXIST" ? "exists" : { error: `cannot create the cache lock (${code})` };
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return "created";
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Take the lock for `origin`, waiting up to `waitMs` for another run to
 * release it. The lockfile is also removed on process exit.
 */
export async function acquireCacheLock(
  env: NodeJS.ProcessEnv,
  origin: string,
  waitMs = LOCK_WAIT_MS,
): Promise<LockAcquire> {
  const path = lockPath(env, origin);
  const nonce = randomBytes(12).toString("hex");
  const content = JSON.stringify({ pid: process.pid, nonce });
  const deadline = Date.now() + waitMs;
  for (;;) {
    const created = tryCreate(path, content);
    if (created === "created") break;
    if (created !== "exists") return { ok: false, reason: created.error };
    const text = readLock(path);
    if (isStale(path, text)) {
      retireStale(path, text);
      continue;
    }
    if (Date.now() >= deadline) {
      return { ok: false, reason: `another llm-budget run held the token cache lock for ${Math.round(waitMs / 1000)}s` };
    }
    await sleep(POLL_MIN_MS + Math.random() * (POLL_MAX_MS - POLL_MIN_MS));
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", release);
    if (lockOwner(readLock(path))?.nonce !== nonce) return;
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  };
  process.on("exit", release);
  return { ok: true, lock: { release } };
}
