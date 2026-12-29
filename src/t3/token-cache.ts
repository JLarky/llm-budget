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
  | { kind: "miss" }
  | { kind: "unavailable"; reason: string };

export interface TokenCache {
  load: () => Promise<CacheLoad>;
  /** Null when the keyring accepts a write, else why not. Writes a placeholder. */
  probeWritable: () => Promise<string | null>;
  save: (entry: CachedToken) => Promise<string | null>;
  remove: () => Promise<boolean>;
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
  const label = `llm-budget T3 read token (${origin})`;
  return {
    load: async () => {
      const read = await keyring.read(account);
      if (read.kind === "unavailable") return { kind: "unavailable", reason: read.reason };
      if (read.kind === "missing") return { kind: "miss" };
      const entry = parseBlob(read.secret);
      return entry ? { kind: "hit", entry } : { kind: "invalid" };
    },
    probeWritable: () => keyring.write(account, label, JSON.stringify({ version: BLOB_VERSION, pending: true })),
    save: (entry) => keyring.write(account, label, JSON.stringify({ version: BLOB_VERSION, ...entry })),
    remove: () => keyring.remove(account),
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
