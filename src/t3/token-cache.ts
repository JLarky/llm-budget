import { randomBytes } from "node:crypto";
import * as v from "valibot";
import { parseJsonText } from "../json-value.js";
import type { Keyring } from "./keyring.js";

/**
 * The cached T3 read token, one keyring entry per T3 origin: service
 * `llm-budget`, account `t3:<origin>`, data a small JSON blob.
 */

export interface CachedToken {
  token: string;
  sessionId: string;
  /** ISO time the session expires on the T3 server. */
  expiresAt: string;
  scope: string;
}

export type CacheLoad =
  | { kind: "hit"; entry: CachedToken }
  /** Something is stored but it is not a usable token blob. */
  | { kind: "invalid" }
  /** The placeholder `probeWritable` wrote, tagged with that call's nonce. */
  | { kind: "pending"; nonce: string }
  | { kind: "miss" }
  | { kind: "unavailable"; reason: string };

export type ProbeResult = { ok: true; nonce: string } | { ok: false; reason: string };

export interface TokenCache {
  load: () => Promise<CacheLoad>;
  /** Check the keyring accepts a write by storing a placeholder tagged with a fresh nonce. */
  probeWritable: () => Promise<ProbeResult>;
  save: (entry: CachedToken) => Promise<string | null>;
  /** Delete whatever is stored. Only for `--forget`. */
  remove: () => Promise<boolean>;
  /**
   * Delete the entry only if it is still one of `owners`: a token blob with
   * that session id, or a placeholder with that nonce. Another run's entry is
   * left alone. True when no entry of theirs is left.
   */
  removeIfOwner: (...owners: string[]) => Promise<boolean>;
}

const BLOB_VERSION = 1;
/** Printable ASCII without spaces, the same rule as for any bearer token we send. */
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

const CachedTokenSchema = v.object({
  version: v.literal(BLOB_VERSION),
  token: v.pipe(v.string(), v.regex(HEADER_SAFE_TOKEN)),
  sessionId: v.pipe(v.string(), v.minLength(1)),
  expiresAt: v.pipe(v.string(), v.isoTimestamp()),
  scope: v.string(),
});

export function keyringAccount(origin: string): string {
  return `t3:${origin}`;
}

const PendingSchema = v.object({ version: v.literal(BLOB_VERSION), pending: v.pipe(v.string(), v.minLength(1)) });

function parsePending(secret: string): string | null {
  try {
    const parsed = v.safeParse(PendingSchema, parseJsonText(secret));
    return parsed.success ? parsed.output.pending : null;
  } catch {
    return null;
  }
}

function parseBlob(secret: string): CachedToken | null {
  try {
    const parsed = v.safeParse(CachedTokenSchema, parseJsonText(secret));
    if (!parsed.success) return null;
    const { token, sessionId, expiresAt, scope } = parsed.output;
    return { token, sessionId, expiresAt, scope };
  } catch {
    return null;
  }
}

export function keyringTokenCache(keyring: Keyring, origin: string): TokenCache {
  const account = keyringAccount(origin);
  // One word, so `security -i` needs no quoting (see keyring.ts).
  const label = `llm-budget:t3-read-token:${origin}`;
  const load = async (): Promise<CacheLoad> => {
    const read = await keyring.read(account);
    if (read.kind === "unavailable") return { kind: "unavailable", reason: read.reason };
    if (read.kind === "missing") return { kind: "miss" };
    const entry = parseBlob(read.secret);
    if (entry) return { kind: "hit", entry };
    const nonce = parsePending(read.secret);
    return nonce === null ? { kind: "invalid" } : { kind: "pending", nonce };
  };
  return {
    load,
    probeWritable: async () => {
      const nonce = `pending-${randomBytes(12).toString("hex")}`;
      const failed = await keyring.write(account, label, JSON.stringify({ version: BLOB_VERSION, pending: nonce }));
      return failed === null ? { ok: true, nonce } : { ok: false, reason: failed };
    },
    // The token is redacted on its own too: a tool may quote only part of the blob.
    save: (entry) => keyring.write(account, label, JSON.stringify({ version: BLOB_VERSION, ...entry }), [entry.token]),
    remove: () => keyring.remove(account),
    removeIfOwner: async (...owners) => {
      const current = await load();
      const owned =
        (current.kind === "hit" && owners.includes(current.entry.sessionId)) ||
        (current.kind === "pending" && owners.includes(current.nonce));
      if (!owned) return current.kind !== "unavailable";
      return await keyring.remove(account);
    },
  };
}

export interface TokenTtl {
  /** As given and as passed to `t3 auth session issue --ttl`, e.g. "2d". */
  text: string;
  ms: number;
}

export const DEFAULT_CACHED_TTL = "2d";
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
/** A token must outlive the 5-minute reuse margin by a useful amount. */
const MIN_TTL_MS = 10 * UNIT_MS.m;
const MAX_TTL_MS = 30 * UNIT_MS.d;

export type TtlParse = { ok: true; ttl: TokenTtl } | { ok: false; message: string };

/** `<n>m`, `<n>h` or `<n>d`, between 10m and 30d. */
export function parseTokenTtl(raw: string): TtlParse {
  const match = /^([1-9]\d{0,5})([mhd])$/.exec(raw);
  const unit = match?.[2];
  if (!match || (unit !== "m" && unit !== "h" && unit !== "d")) {
    return { ok: false, message: `Invalid --ttl "${raw.slice(0, 40)}": use minutes, hours or days, e.g. 30m, 12h, 2d.` };
  }
  const ms = Number(match[1]) * UNIT_MS[unit];
  if (ms < MIN_TTL_MS || ms > MAX_TTL_MS) {
    return { ok: false, message: `Invalid --ttl "${raw}": it must be between 10m and 30d.` };
  }
  return { ok: true, ttl: { text: raw, ms } };
}
