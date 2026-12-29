import assert from "node:assert/strict";
import test from "node:test";
import { tempHome } from "../test-home.js";
import { writeFakeKeyring } from "./fake-t3-testkit.js";
import { keyringFromEnv, type Keyring, type KeyringRead } from "./keyring.js";
import { keyringTokenCache } from "./token-cache.js";

const ORIGIN = "http://127.0.0.1:3773";

function memoryKeyring(): Keyring & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    backend: "secret-tool",
    store,
    read: async (account): Promise<KeyringRead> => {
      const secret = store.get(account);
      return secret === undefined ? { kind: "missing" } : { kind: "found", secret };
    },
    write: async (account, _label, secret) => {
      store.set(account, secret);
      return null;
    },
    remove: async (account) => {
      store.delete(account);
      return true;
    },
  };
}

const entry = (sessionId: string) => ({
  token: "tok-xyz",
  sessionId,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  scope: "orchestration:read",
});

test("removeIfOwner only removes the entry or placeholder it names", async () => {
  const keyring = memoryKeyring();
  const cache = keyringTokenCache(keyring, ORIGIN);
  await cache.save(entry("sess-theirs"));
  assert.equal(await cache.removeIfOwner("sess-mine"), true, "nothing of ours left");
  assert.equal((await cache.load()).kind, "hit", "their entry stays");
  assert.equal(await cache.removeIfOwner("sess-mine", "sess-theirs"), true);
  assert.equal((await cache.load()).kind, "miss");

  const probe = await cache.probeWritable();
  assert.ok(probe.ok);
  const pending = await cache.load();
  assert.deepEqual(pending, { kind: "pending", nonce: probe.nonce });
  await cache.removeIfOwner("pending-other");
  assert.equal((await cache.load()).kind, "pending");
  await cache.removeIfOwner(probe.nonce);
  assert.equal((await cache.load()).kind, "miss");
});

test("the security keyring refuses names it would have to rewrite", async () => {
  const home = tempHome("llm-budget-security-names-");
  const fake = writeFakeKeyring(home, "security");
  const choice = keyringFromEnv(fake.env, "darwin");
  assert.ok(choice.ok);
  const keyring = choice.keyring;
  assert.equal((await keyring.read("t3:has space")).kind, "unavailable");
  assert.match(String(await keyring.write("t3:ok", "label with space", "s")), /cannot take/);
  assert.match(String(await keyring.write('t3:"quoted"', "label", "s")), /cannot take/);
  assert.equal(await keyring.remove("t3:has space"), false);
  assert.deepEqual(fake.calls(), [], "nothing reached the tool");
  // The cache's own names pass, so storing works.
  const cache = keyringTokenCache(keyring, ORIGIN);
  assert.equal(await cache.save(entry("sess-1")), null);
  assert.equal((await cache.load()).kind, "hit");
});
