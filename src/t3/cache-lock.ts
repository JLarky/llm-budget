import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as v from "valibot";
import { parseJsonText } from "../json-value.js";

/**
 * A cross-process lock around "read the cached token, maybe mint a new one,
 * store it", so parallel runs do not each mint a long-lived session. It is an
 * `O_EXCL` lockfile (mode 0600), one per T3 origin, in $XDG_RUNTIME_DIR or
 * else a private `llm-budget-<uid>` directory under the OS tmpdir. Either
 * directory must be a real directory owned by this user and closed to
 * everyone else, so no other user can plant or hold our lock. It holds no
 * secret: only the owner's pid and a nonce.
 */

/** Total time a run waits for another run's lock before giving up. */
export const LOCK_WAIT_MS = 15_000;
/**
 * A lock this old is taken over even if its pid looks alive (pid reuse). The
 * holder touches the lockfile between its steps (`CacheLock.touch`), and a
 * whole refresh, every keyring and `t3` call at its 10s timeout, stays well
 * under this.
 */
export const LOCK_STALE_MS = 10 * 60_000;
/** Stale locks moved aside in one acquire before it only waits for the deadline. */
const MAX_TAKEOVERS = 5;
const POLL_MIN_MS = 25;
const POLL_MAX_MS = 200;

export interface CacheLock {
  /** Mark the lock as alive (refresh its mtime) if it is still ours. */
  touch: () => void;
  /** Delete the lockfile if it is still ours. Safe to call more than once. */
  release: () => void;
}

export type LockAcquire = { ok: true; lock: CacheLock } | { ok: false; reason: string };

const LockContentSchema = v.object({ pid: v.pipe(v.number(), v.integer()), nonce: v.string() });

const ErrnoSchema = v.object({ code: v.string() });

/** The errno code (EEXIST, EACCES, ...) of a parsed fs error, never its message. */
function codeOf(parsed: v.SafeParseResult<typeof ErrnoSchema>): string {
  return parsed.success ? parsed.output.code : "unknown error";
}

function lockDir(env: NodeJS.ProcessEnv): string {
  const runtime = env.XDG_RUNTIME_DIR ?? "";
  if (runtime !== "" && isAbsolute(runtime)) return runtime;
  return join(tmpdir(), `llm-budget-${String(process.getuid?.() ?? "user")}`);
}

export function lockPath(env: NodeJS.ProcessEnv, origin: string): string {
  const uid = String(process.getuid?.() ?? "user");
  const key = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  return join(lockDir(env), `llm-budget-t3-${uid}-${key}.lock`);
}

/**
 * Make sure the lock directory exists and is ours alone: a real directory
 * (not a symlink), owned by this uid, with no group or other permission bits.
 * Null when it is fine, else why not.
 */
function securePrivateDir(dir: string, create: boolean): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return "no per-user lock directory on this platform";
  if (create) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      const code = codeOf(v.safeParse(ErrnoSchema, error));
      if (code !== "EEXIST") return `cannot create the lock directory ${dir} (${code})`;
    }
  }
  let stats;
  try {
    stats = lstatSync(dir);
  } catch (error) {
    return `cannot inspect the lock directory ${dir} (${codeOf(v.safeParse(ErrnoSchema, error))})`;
  }
  if (!stats.isDirectory()) return `the lock directory ${dir} is not a directory`;
  if (stats.uid !== uid) return `the lock directory ${dir} belongs to another user`;
  if ((stats.mode & 0o077) !== 0) return `the lock directory ${dir} is open to other users`;
  return null;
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
    return codeOf(v.safeParse(ErrnoSchema, error)) === "EPERM";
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
 * True when the path was moved, so it is worth trying to create it at once;
 * false when it could not be (EACCES, EPERM, EROFS, EBUSY, ...), and the
 * caller must wait like for a live lock.
 */
function retireStale(path: string, judged: string | null): boolean {
  const aside = `${path}.stale-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch {
    return false;
  }
  if (readLock(aside) !== judged) {
    // Someone's fresh lock: put it back unless the path was taken again. In
    // between, a third run can create the path and also believe it holds the
    // lock. That is accepted: the lock only saves work, and correctness does
    // not rest on it. Each run re-reads the cache before minting and checks
    // after storing that the entry is its own, revoking its session if not
    // (see refreshUnderLock in client.ts), and each release checks its nonce.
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
  return true;
}

function tryCreate(path: string, content: string): "created" | "exists" | { error: string } {
  let fd: number;
  try {
    // O_CREAT|O_EXCL: never follows a symlink, never opens an existing file.
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    const code = codeOf(v.safeParse(ErrnoSchema, error));
    return code === "EEXIST" ? "exists" : { error: `cannot create the cache lock (${code})` };
  }
  try {
    writeSync(fd, content);
  } catch (error) {
    // Do not leave an empty lockfile that only age could retire.
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
    return { error: `cannot write the cache lock (${codeOf(v.safeParse(ErrnoSchema, error))})` };
  }
  closeSync(fd);
  return "created";
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Take the lock for `origin`, waiting up to `waitMs` for another run to
 * release it. Every pass through the loop either creates the lock, moves a
 * stale one aside (at most MAX_TAKEOVERS times), or sleeps, so the wait is
 * bounded and signals are handled throughout. The lockfile is also removed on
 * process exit.
 */
export async function acquireCacheLock(
  env: NodeJS.ProcessEnv,
  origin: string,
  waitMs = LOCK_WAIT_MS,
): Promise<LockAcquire> {
  const path = lockPath(env, origin);
  const dir = lockDir(env);
  const insecure = securePrivateDir(dir, dir !== env.XDG_RUNTIME_DIR);
  if (insecure !== null) return { ok: false, reason: insecure };
  const nonce = randomBytes(12).toString("hex");
  const content = JSON.stringify({ pid: process.pid, nonce });
  const deadline = Date.now() + waitMs;
  let takeovers = 0;
  let stuckStale = false;
  for (;;) {
    const created = tryCreate(path, content);
    if (created === "created") break;
    if (created !== "exists") return { ok: false, reason: created.error };
    const text = readLock(path);
    if (isStale(path, text)) {
      if (takeovers < MAX_TAKEOVERS && retireStale(path, text)) {
        takeovers++;
        continue;
      }
      stuckStale = true;
    }
    if (Date.now() >= deadline) {
      return {
        ok: false,
        reason: stuckStale
          ? `a stale token cache lock at ${path} could not be removed`
          : `another llm-budget run held the token cache lock for ${Math.round(waitMs / 1000)}s`,
      };
    }
    await sleep(POLL_MIN_MS + Math.random() * (POLL_MAX_MS - POLL_MIN_MS));
  }
  const ours = (): boolean => lockOwner(readLock(path))?.nonce === nonce;
  let released = false;
  const touch = (): void => {
    if (released || !ours()) return;
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      // Gone or not ours any more; release still checks the nonce.
    }
  };
  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", release);
    if (!ours()) return;
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  };
  process.on("exit", release);
  return { ok: true, lock: { touch, release } };
}
