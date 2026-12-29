import assert from "node:assert/strict";
import test from "node:test";
import { parseJsonText } from "../json-value.js";
import { elapsedShare, mapServerConfig, mapWindow, paceOf } from "./usage.js";

const NOW = Date.parse("2026-12-29T01:00:00.000Z");
const HOUR_MS = 3_600_000;

const EMPTY_LIMITS = { checkedAt: "2026-12-29T00:55:00.000Z", windows: [] };

/** Trimmed from a real `server.getConfig` reply (T3 Code 0.1.16). */
const CONFIG_FIXTURE = parseJsonText(
  JSON.stringify({
    environment: { label: "ignored" },
    settings: { ignored: true },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        availability: "available",
        status: "ready",
        models: [{ slug: "ignored" }],
        usageLimits: {
          checkedAt: "2026-12-29T00:59:00.000Z",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "Session",
              usedPercent: 52,
              // 2h of a 5h window left → 60% elapsed.
              resetsAt: new Date(NOW + 2 * HOUR_MS).toISOString(),
              windowDurationMins: 300,
            },
            { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 8 },
          ],
          resetCredits: { availableCount: 0 },
        },
      },
      {
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        usageLimits: {
          checkedAt: "2026-12-29T00:58:00.000Z",
          windows: [
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini Models · Weekly",
              usedPercent: 25.427037477493286,
              resetsAt: new Date(NOW + 84 * HOUR_MS).toISOString(),
              windowDurationMins: 10080,
            },
            { id: "broken", kind: "weekly", label: "Broken" },
            { id: "future", kind: "quarterly", label: "Future kind", usedPercent: 3 },
          ],
        },
      },
      {
        instanceId: "opencode",
        driver: "opencode",
        displayName: "OpenCode",
        enabled: true,
        installed: true,
        usageLimits: {
          checkedAt: "2026-12-29T00:57:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported" },
        },
      },
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        installed: true,
        usageLimits: {
          checkedAt: "2026-12-29T00:56:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
          unavailable: { reason: "probeFailed", message: "HTTP 429 from usage API" },
        },
      },
      // Left out like on T3's Usage page: disabled, not installed, unavailable.
      { instanceId: "kiro", driver: "kiro", enabled: false, installed: true, usageLimits: EMPTY_LIMITS },
      { instanceId: "cursor", driver: "cursor", enabled: true, installed: false, usageLimits: EMPTY_LIMITS },
      {
        instanceId: "grok",
        driver: "grok",
        enabled: true,
        installed: true,
        availability: "unavailable",
        usageLimits: EMPTY_LIMITS,
      },
      { instanceId: "copilot", driver: "copilot", enabled: true, installed: true },
      { instanceId: "gemini", driver: "gemini", enabled: true, installed: true, usageLimits: EMPTY_LIMITS },
    ],
  }),
);

test("mapServerConfig keeps providers with usage limits, in T3 order", () => {
  const providers = mapServerConfig(CONFIG_FIXTURE, NOW);
  assert.ok(providers);
  assert.deepEqual(
    providers.map((p) => p.id),
    ["codex", "antigravity", "opencode", "claudeAgent", "gemini"],
  );
});

test("mapServerConfig notes an available provider with no windows", () => {
  const providers = mapServerConfig(CONFIG_FIXTURE, NOW) ?? [];
  const gemini = providers.find((p) => p.id === "gemini");
  assert.equal(gemini?.status, "available");
  assert.deepEqual(gemini?.windows, []);
  assert.match(gemini?.note ?? "", /not reported any limit windows/);
  assert.equal(providers.find((p) => p.id === "codex")?.note, undefined);
});

test("mapServerConfig maps windows with left percent and pace", () => {
  const providers = mapServerConfig(CONFIG_FIXTURE, NOW) ?? [];
  const codex = providers[0];
  assert.deepEqual(codex, {
    id: "codex",
    driver: "codex",
    name: "Codex",
    checkedAt: "2026-12-29T00:59:00.000Z",
    status: "available",
    windows: [
      {
        id: "primary",
        kind: "session",
        label: "Session",
        usedPercent: 52,
        leftPercent: 48,
        resetsAt: "2026-12-29T03:00:00.000Z",
        windowDurationMins: 300,
        windowElapsedPercent: 60,
        pace: "under",
      },
      // No reset time or duration: no elapsed share and no pace.
      { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 8, leftPercent: 92 },
    ],
  });
});

test("mapServerConfig rounds fractional percents and skips malformed windows", () => {
  const antigravity = (mapServerConfig(CONFIG_FIXTURE, NOW) ?? [])[1];
  assert.ok(antigravity);
  assert.deepEqual(
    antigravity.windows.map((w) => [w.id, w.kind, w.usedPercent, w.leftPercent, w.windowElapsedPercent, w.pace]),
    [
      ["gemini-weekly", "weekly", 25.43, 74.57, 50, "under"],
      ["future", "other", 3, 97, undefined, undefined],
    ],
  );
});

test("mapServerConfig reports unavailable providers with T3's wording", () => {
  const providers = mapServerConfig(CONFIG_FIXTURE, NOW) ?? [];
  const opencode = providers.find((p) => p.id === "opencode");
  assert.equal(opencode?.status, "unavailable");
  assert.equal(opencode?.error, "This account has no subscription limits.");
  assert.deepEqual(opencode?.windows, []);
  // A failed probe keeps the last good bars, flagged unavailable.
  const claude = providers.find((p) => p.id === "claudeAgent");
  assert.equal(claude?.status, "unavailable");
  assert.equal(claude?.error, "HTTP 429 from usage API");
  assert.equal(claude?.windows.length, 1);
});

test("mapServerConfig rejects a payload without a providers list", () => {
  assert.equal(mapServerConfig(parseJsonText('{"settings":{}}'), NOW), null);
  assert.equal(mapServerConfig(parseJsonText("[]"), NOW), null);
});

test("paceOf uses a ±5 point band around elapsed time", () => {
  assert.equal(paceOf(52, 40), "ahead");
  assert.equal(paceOf(45, 40), "on");
  assert.equal(paceOf(35, 40), "on");
  assert.equal(paceOf(34.9, 40), "under");
  assert.equal(paceOf(100, 0), "ahead");
});

test("elapsedShare clamps and needs both reset time and duration", () => {
  const in1h = new Date(NOW + HOUR_MS).toISOString();
  assert.equal(elapsedShare(in1h, 300, NOW), 0.8);
  assert.equal(elapsedShare(in1h, undefined, NOW), null);
  assert.equal(elapsedShare(undefined, 300, NOW), null);
  assert.equal(elapsedShare("not a date", 300, NOW), null);
  assert.equal(elapsedShare(in1h, 0, NOW), null);
  // Reset further away than one window (clock skew): clamp to 0.
  assert.equal(elapsedShare(new Date(NOW + 10 * HOUR_MS).toISOString(), 300, NOW), 0);
  // Reset already passed: the window is fully elapsed.
  assert.equal(elapsedShare(new Date(NOW - HOUR_MS).toISOString(), 300, NOW), 1);
});

test("mapWindow clamps usedPercent into 0..100", () => {
  const window = mapWindow(parseJsonText('{"id":"x","kind":"session","label":"X","usedPercent":130}'), NOW);
  assert.equal(window?.usedPercent, 100);
  assert.equal(window?.leftPercent, 0);
});
