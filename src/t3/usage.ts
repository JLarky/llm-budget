import * as v from "valibot";
import { asJsonArray, asJsonObject, type JsonValue } from "../json-value.js";

/**
 * Maps the provider list from T3 Code's `server.getConfig` RPC into the
 * stable JSON that `llm-budget t3` prints. T3's own types live in
 * packages/contracts/src/providerUsageLimits.ts; only the fields used here
 * are validated, so unrelated T3 changes do not break the command.
 */

export type WindowKind = "session" | "weekly" | "monthly" | "other";
export type Pace = "ahead" | "under" | "on";

export interface T3UsageWindow {
  id: string;
  kind: WindowKind;
  label: string;
  usedPercent: number;
  leftPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
  windowElapsedPercent?: number;
  pace?: Pace;
}

export interface T3ProviderUsage {
  id: string;
  driver: string;
  name: string;
  checkedAt: string;
  status: "available" | "unavailable";
  error?: string;
  /** Set when T3 reports the provider available but with no limit windows. */
  note?: string;
  windows: T3UsageWindow[];
}

const WindowSchema = v.object({
  id: v.string(),
  kind: v.string(),
  label: v.string(),
  usedPercent: v.pipe(v.number(), v.finite()),
  resetsAt: v.optional(v.string()),
  windowDurationMins: v.optional(v.pipe(v.number(), v.finite())),
});

const UsageLimitsSchema = v.object({
  checkedAt: v.string(),
  windows: v.array(v.unknown()),
  unavailable: v.optional(
    v.object({
      reason: v.string(),
      message: v.optional(v.string()),
    }),
  ),
});

const ProviderSchema = v.object({
  instanceId: v.string(),
  driver: v.optional(v.string()),
  displayName: v.optional(v.string()),
  enabled: v.optional(v.boolean()),
  installed: v.optional(v.boolean()),
  availability: v.optional(v.string()),
  usageLimits: v.optional(UsageLimitsSchema),
});

/** Same ±5 point band the T3 Usage page uses for its pace marker. */
const PACE_TOLERANCE_PERCENT = 5;
const MINUTE_MS = 60_000;

const WINDOW_KINDS: readonly WindowKind[] = ["session", "weekly", "monthly", "other"];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function windowKind(kind: string): WindowKind {
  return WINDOW_KINDS.find((known) => known === kind) ?? "other";
}

/**
 * Share of the window already elapsed (0..1), or null when T3 did not report
 * both the reset time and the window length. Mirrors T3's `elapsedShare`.
 */
export function elapsedShare(
  resetsAt: string | undefined,
  windowDurationMins: number | undefined,
  nowMs: number,
): number | null {
  if (resetsAt === undefined || windowDurationMins === undefined) return null;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const lengthMs = windowDurationMins * MINUTE_MS;
  if (lengthMs <= 0) return null;
  return Math.max(0, Math.min(1, (lengthMs - (resetMs - nowMs)) / lengthMs));
}

/** "ahead" = spending faster than the window elapses; "under" = headroom left. */
export function paceOf(usedPercent: number, elapsedPercent: number): Pace {
  const gap = usedPercent - elapsedPercent;
  if (gap > PACE_TOLERANCE_PERCENT) return "ahead";
  if (gap < -PACE_TOLERANCE_PERCENT) return "under";
  return "on";
}

export function mapWindow(raw: JsonValue, nowMs: number): T3UsageWindow | null {
  const parsed = v.safeParse(WindowSchema, raw);
  if (!parsed.success) return null;
  const input = parsed.output;
  const used = clampPercent(input.usedPercent);
  const window: T3UsageWindow = {
    id: input.id,
    kind: windowKind(input.kind),
    label: input.label,
    usedPercent: round2(used),
    leftPercent: round2(100 - used),
  };
  if (input.resetsAt !== undefined) window.resetsAt = input.resetsAt;
  if (input.windowDurationMins !== undefined) window.windowDurationMins = input.windowDurationMins;
  const elapsed = elapsedShare(input.resetsAt, input.windowDurationMins, nowMs);
  if (elapsed !== null) {
    window.windowElapsedPercent = round2(elapsed * 100);
    window.pace = paceOf(used, elapsed * 100);
  }
  return window;
}

/** Wording follows T3's `limitsNotice` so agents see what the Usage page says. */
function unavailableMessage(reason: string, message: string | undefined): string {
  if (message) return message;
  if (reason === "unsupported") return "This account has no subscription limits.";
  if (reason === "probeFailed") return "Could not read limits.";
  return `Limits unavailable (${reason}).`;
}

/**
 * Mirrors T3's `providersWithLimits` (packages/shared/src/usageLimits.ts):
 * only enabled, installed, available providers that carry `usageLimits`
 * appear on the Usage page.
 */
export function mapProvider(raw: JsonValue, nowMs: number): T3ProviderUsage | null {
  const parsed = v.safeParse(ProviderSchema, raw);
  if (!parsed.success) return null;
  const provider = parsed.output;
  const limits = provider.usageLimits;
  if (
    provider.enabled !== true ||
    provider.installed !== true ||
    provider.availability === "unavailable" ||
    limits === undefined
  ) {
    return null;
  }
  const rawWindows = asJsonArray(asJsonObject(asJsonObject(raw)?.usageLimits)?.windows) ?? [];
  const windows: T3UsageWindow[] = [];
  for (const rawWindow of rawWindows) {
    const window = mapWindow(rawWindow, nowMs);
    if (window) windows.push(window);
  }
  const result: T3ProviderUsage = {
    id: provider.instanceId,
    driver: provider.driver ?? provider.instanceId,
    name: provider.displayName ?? provider.instanceId,
    checkedAt: limits.checkedAt,
    status: limits.unavailable ? "unavailable" : "available",
    windows,
  };
  if (limits.unavailable) {
    result.error = unavailableMessage(limits.unavailable.reason, limits.unavailable.message);
  } else if (windows.length === 0) {
    result.note = "T3 has not reported any limit windows for this provider yet.";
  }
  return result;
}

/**
 * Providers on T3's Usage page, in T3's order (see `mapProvider` for the
 * filter). Returns null when the payload is not a T3 server config.
 */
export function mapServerConfig(config: JsonValue, nowMs: number): T3ProviderUsage[] | null {
  const rawProviders = asJsonArray(asJsonObject(config)?.providers);
  if (rawProviders === null) return null;
  const providers: T3ProviderUsage[] = [];
  for (const rawProvider of rawProviders) {
    const provider = mapProvider(rawProvider, nowMs);
    if (provider) providers.push(provider);
  }
  return providers;
}
