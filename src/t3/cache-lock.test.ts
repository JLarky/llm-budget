import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tempHome } from "../test-home.js";
import { acquireCacheLock, lockPath } from "./cache-lock.js";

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

test("cache lock is per origin and falls back to the OS tmpdir", () => {
  assert.notEqual(lockPath({ XDG_RUNTIME_DIR: "/run/user/1" }, ORIGIN), lockPath({ XDG_RUNTIME_DIR: "/run/user/1" }, "http://localhost:3773"));
  assert.match(lockPath({ XDG_RUNTIME_DIR: "/run/user/1" }, ORIGIN), /^\/run\/user\/1\/llm-budget-t3-.+\.lock$/);
  assert.doesNotMatch(lockPath({ XDG_RUNTIME_DIR: "relative" }, ORIGIN), /^relative/);
});
