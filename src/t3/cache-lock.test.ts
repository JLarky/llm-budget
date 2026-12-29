import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tempHome } from "../test-home.js";
import { acquireCacheLock, LOCK_STALE_MS, lockPath } from "./cache-lock.js";

const ORIGIN = "http://127.0.0.1:3773";

test("cache lock is a 0600 file holding only a pid and a nonce, removed on release", async () => {
  const env = { XDG_RUNTIME_DIR: tempHome("llm-budget-lock-") };
  const acquired = await acquireCacheLock(env, ORIGIN, 1_000);
  assert.ok(acquired.ok);
  const path = lockPath(env, ORIGIN);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const content = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(content).sort(), ["nonce", "pid"]);
  assert.equal(content.pid, process.pid);

  // A second taker waits, then gives up without touching the lock.
  const second = await acquireCacheLock(env, ORIGIN, 300);
  assert.equal(second.ok, false);
  assert.ok(existsSync(path));

  acquired.lock.release();
  assert.ok(!existsSync(path));
  acquired.lock.release(); // idempotent
});

test("cache lock waiters get it once the holder releases", async () => {
  const env = { XDG_RUNTIME_DIR: tempHome("llm-budget-lock-wait-") };
  const first = await acquireCacheLock(env, ORIGIN, 1_000);
  assert.ok(first.ok);
  const waiting = acquireCacheLock(env, ORIGIN, 5_000);
  setTimeout(() => first.lock.release(), 300);
  const second = await waiting;
  assert.ok(second.ok);
  second.lock.release();
});

test("cache lock release leaves a lock it no longer owns", async () => {
  const env = { XDG_RUNTIME_DIR: tempHome("llm-budget-lock-own-") };
  const acquired = await acquireCacheLock(env, ORIGIN, 1_000);
  assert.ok(acquired.ok);
  const path = lockPath(env, ORIGIN);
  writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "someone-else" }));
  acquired.lock.release();
  assert.ok(existsSync(path), "another owner's lock survives");
});

test("cache lock is per origin and falls back to a per-user dir under the OS tmpdir", () => {
  assert.notEqual(lockPath({ XDG_RUNTIME_DIR: "/run/user/1" }, ORIGIN), lockPath({ XDG_RUNTIME_DIR: "/run/user/1" }, "http://localhost:3773"));
  assert.match(lockPath({ XDG_RUNTIME_DIR: "/run/user/1" }, ORIGIN), /^\/run\/user\/1\/llm-budget-t3-.+\.lock$/);
  const fallback = join(tmpdir(), `llm-budget-${process.getuid?.()}`);
  assert.equal(lockPath({ XDG_RUNTIME_DIR: "relative" }, ORIGIN).startsWith(`${fallback}/llm-budget-t3-`), true);
  assert.equal(lockPath({}, ORIGIN).startsWith(`${fallback}/llm-budget-t3-`), true);
});

const isRoot = process.getuid?.() === 0;

test("a stale lock that cannot be moved aside gives up within the wait, without blocking the event loop", { skip: isRoot && "root ignores directory permissions" }, async () => {
  const dir = tempHome("llm-budget-lock-ro-");
  const env = { XDG_RUNTIME_DIR: dir };
  const path = lockPath(env, ORIGIN);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(path, JSON.stringify({ pid: dead, nonce: "stale" }), { mode: 0o600 });
  chmodSync(dir, 0o500); // rename (and create) now fail with EACCES; the lock still looks stale
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 10);
  try {
    const started = Date.now();
    const acquired = await acquireCacheLock(env, ORIGIN, 500);
    const elapsed = Date.now() - started;
    assert.equal(acquired.ok, false);
    assert.match(acquired.ok ? "" : acquired.reason, /stale token cache lock .* could not be removed/);
    assert.ok(elapsed >= 450 && elapsed < 2_000, `gave up after ${elapsed}ms`);
    assert.ok(ticks >= 10, `the event loop kept running (${ticks} ticks)`);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).nonce, "stale", "left in place");
  } finally {
    clearInterval(ticker);
    chmodSync(dir, 0o700);
  }
});

test("a lock older than the stale age is taken over even when its pid is alive", async () => {
  const env = { XDG_RUNTIME_DIR: tempHome("llm-budget-lock-age-") };
  const path = lockPath(env, ORIGIN);
  writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "old-but-alive" }), { mode: 0o600 });
  const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
  utimesSync(path, old, old);
  const acquired = await acquireCacheLock(env, ORIGIN, 1_000);
  assert.ok(acquired.ok);
  assert.notEqual(JSON.parse(readFileSync(path, "utf8")).nonce, "old-but-alive");
  acquired.lock.release();

  // Just under the stale age, a live pid keeps it.
  writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "young" }), { mode: 0o600 });
  const young = new Date(Date.now() - LOCK_STALE_MS + 30_000);
  utimesSync(path, young, young);
  const second = await acquireCacheLock(env, ORIGIN, 300);
  assert.equal(second.ok, false);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).nonce, "young");
});

test("touch keeps a held lock from aging into a takeover, and never touches another owner's lock", async () => {
  const env = { XDG_RUNTIME_DIR: tempHome("llm-budget-lock-touch-") };
  const acquired = await acquireCacheLock(env, ORIGIN, 1_000);
  assert.ok(acquired.ok);
  const path = lockPath(env, ORIGIN);
  const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
  utimesSync(path, old, old);
  acquired.lock.touch();
  assert.ok(Date.now() - statSync(path).mtimeMs < 5_000, "mtime refreshed");
  assert.equal((await acquireCacheLock(env, ORIGIN, 300)).ok, false, "a fresh lock is not taken over");

  writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "someone-else" }));
  utimesSync(path, old, old);
  acquired.lock.touch();
  assert.ok(Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS, "another owner's lock is left as it was");
  acquired.lock.release();
});

/** Run `body` with TMPDIR pointing at a fresh temp dir, so os.tmpdir() is under test control. */
async function withTmpdir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = tempHome("llm-budget-lock-tmpdir-");
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    await body(dir);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
}

const privateDirName = `llm-budget-${process.getuid?.()}`;

test("without XDG_RUNTIME_DIR the lock lives in a private 0700 per-user dir", async () => {
  await withTmpdir(async (dir) => {
    const acquired = await acquireCacheLock({}, ORIGIN, 1_000);
    assert.ok(acquired.ok, acquired.ok ? "" : acquired.reason);
    const stats = lstatSync(join(dir, privateDirName));
    assert.ok(stats.isDirectory());
    assert.equal(stats.mode & 0o777, 0o700);
    assert.ok(existsSync(lockPath({}, ORIGIN)));
    assert.ok(lockPath({}, ORIGIN).startsWith(join(dir, privateDirName)));
    acquired.lock.release();
    // An existing private dir is reused.
    const again = await acquireCacheLock({}, ORIGIN, 1_000);
    assert.ok(again.ok);
    again.lock.release();
  });
});

test("an insecure, symlinked or non-directory lock dir is refused", async () => {
  await withTmpdir(async (dir) => {
    const target = join(dir, privateDirName);
    mkdirSync(target, { mode: 0o755 });
    chmodSync(target, 0o755);
    const acquired = await acquireCacheLock({}, ORIGIN, 1_000);
    assert.equal(acquired.ok, false);
    assert.match(acquired.ok ? "" : acquired.reason, /open to other users/);
    assert.equal(existsSync(lockPath({}, ORIGIN)), false, "no lock written there");
  });
  await withTmpdir(async (dir) => {
    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(dir, privateDirName));
    const acquired = await acquireCacheLock({}, ORIGIN, 1_000);
    assert.equal(acquired.ok, false);
    assert.match(acquired.ok ? "" : acquired.reason, /not a directory/);
  });
  await withTmpdir(async (dir) => {
    writeFileSync(join(dir, privateDirName), "");
    const acquired = await acquireCacheLock({}, ORIGIN, 1_000);
    assert.equal(acquired.ok, false);
    assert.match(acquired.ok ? "" : acquired.reason, /not a directory/);
  });
  // $XDG_RUNTIME_DIR gets the same check.
  const open = tempHome("llm-budget-lock-xdg-open-");
  chmodSync(open, 0o777);
  const acquired = await acquireCacheLock({ XDG_RUNTIME_DIR: open }, ORIGIN, 1_000);
  assert.equal(acquired.ok, false);
  assert.match(acquired.ok ? "" : acquired.reason, /open to other users/);
});
