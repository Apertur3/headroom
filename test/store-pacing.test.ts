import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deliverNotifications, parseNotifyConfig } from "../src/notify.js";
import { HeadroomStore } from "../src/store.js";
import type { Observation } from "../src/types.js";
import { useTemporary } from "./helpers/common.js";

const temporary = useTemporary();

async function open(): Promise<HeadroomStore> {
  const root = await mkdtemp(join(tmpdir(), "headroom-pacing-"));
  temporary.push(root);
  return HeadroomStore.open(join(root, ".headroom"));
}

function rolling(used: number, fetchedAt: string, resetsAt: string, overrides: Partial<Observation> = {}): Observation {
  return {
    principal_id: "claude-main", meter_id: "claude-main:all", window: { kind: "rolling", minutes: 300, enforcement: "hard" },
    quantity: { used, limit: 100, remaining: 100 - used, unit: "percent" }, resets_at: resetsAt,
    observed_at: fetchedAt, fetched_at: fetchedAt, source: "fixture", truth: "official", freshness: "fresh",
    confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture", ...overrides,
  };
}

function weekly(used: number, fetchedAt: string, resetsAt: string, overrides: Partial<Observation> = {}): Observation {
  return rolling(used, fetchedAt, resetsAt, { window: { kind: "fixed", minutes: 10_080, enforcement: "hard" }, ...overrides });
}

function windowless(meterId: string, fetchedAt: string, reason = "Keychain grant lapsed"): Observation {
  return {
    principal_id: "claude-main", meter_id: meterId, window: null, quantity: null, resets_at: null,
    observed_at: fetchedAt, fetched_at: fetchedAt, source: "fixture", truth: "estimated", freshness: "failed",
    confidence: 0, adapter_version: "fixture", upstream_schema_version: "fixture", reason,
  };
}

describe("early usage drops", () => {
  it.each([
    [93, 47, "usage_dropped"], [98, 0, "free_reset_used"], [60, 50, null],
    [60, 40, "usage_dropped"], [60, 41, null], [20, 9, "usage_dropped"],
    [0.9, 0, null], [1, 0, "free_reset_used"], [93.4, 47.2, "usage_dropped"],
  ])("classifies %s%% to %s%% with an unchanged reset as %s", async (before, after, kind) => {
    const store = await open();
    try {
      const overrides = { principal_id: "codex-main", meter_id: "codex-main:main" };
      const resetsAt = "2026-09-08T12:00:00Z";
      const baseline = store.insert(weekly(before, "2026-09-03T12:00:00Z", resetsAt, overrides));
      const current = store.insert(weekly(after, "2026-09-03T12:06:00Z", resetsAt, overrides));
      // One low reading alerts nobody yet; the next one confirms it.
      const news = () => store.recentUnscheduledResets(["codex-main:main"], new Date("2026-09-03T13:00:00Z"));
      expect(news()).toEqual([]);
      store.insert(weekly(after, "2026-09-03T12:12:00Z", resetsAt, overrides));
      const events = store.events("2026-09-03T00:00:00Z");
      expect(events.filter((event) => event.kind === "free_reset_used")).toHaveLength(kind === "free_reset_used" ? 1 : 0);
      if (kind === null) expect(events).toEqual([]);
      else expect(events).toEqual([expect.objectContaining({
        kind, origin: "inferred", confidence: 0.8, evidence_observation_ids: [baseline.id, current.id],
        reason: `usage dropped from ${Math.round(before)}% to ${Math.round(after)}% before the scheduled reset`,
        metadata: before - after < 10 ? undefined : { used_percent: Math.round(after), previous_used_percent: Math.round(before),
          ...(kind === "free_reset_used" ? { unscheduled: true, window_minutes: 10_080, resets_at: resetsAt } : {}) },
      })]);
      // Real new capacity reaches gate, plan and fill; a 1% flicker near zero does not.
      expect(news()).toHaveLength(before === 98 ? 1 : 0);
      // Its window has ended, or another window is asked for: no news.
      expect(store.recentUnscheduledResets(["codex-main:main"], new Date("2026-09-08T12:00:01Z"))).toEqual([]);
      expect(store.recentUnscheduledResets(["codex-main:main"], new Date("2026-09-03T13:00:00Z"), 300)).toEqual([]);
    } finally { store.close(); }
  });

  const soft = { window: { kind: "rolling", minutes: 10_080, enforcement: "soft" }, metadata: { unconfirmed: true } } as Partial<Observation>;
  const statusline = { source: "native:claude-statusline" };
  it.each<[string, number, [number, string, Partial<Observation>?][]]>([
    ["a zero that lasted one poll", 0, [[96, "12:00"], [0, "12:05"], [96, "12:10"], [97, "12:15"]]],
    ["a second source still holding the old number", 0, [[3, "11:55"], [95, "12:00", statusline], [3, "12:05"], [4, "12:10"]]],
    ["one low reading stored twice from the cache", 0, [[95, "11:50"], [95, "11:55", { observed_at: "2026-09-03T11:50:00Z" }], [0, "12:00"], [0, "12:05", { observed_at: "2026-09-03T12:00:00Z" }], [95, "12:10"]]],
    ["a zero followed by nearly the old number", 0, [[95, "12:00"], [0, "12:05"], [85, "12:10"]]],
    ["an exhausted report that still stands", 0, [[3, "11:55"], [100, "12:00", { metadata: { exhausted: true } }], [3, "12:05"], [3, "12:10"]]],
    ["a cleared exhausted report", 0, [[3, "11:55"], [100, "12:00", { metadata: { exhausted: true, exhausted_ignored: true } }], [3, "12:05"], [3, "12:10"]]],
    ["a meter that gates nothing", 0, [[40, "12:00", soft], [0, "12:05", soft], [0, "12:10", soft]]],
    ["readings that arrive out of order", 0, [[50, "12:05"], [0, "12:00"], [50, "12:10"]]],
    ["a real one, with cached copies in between", 1, [[90, "11:50"], [90, "11:55", { observed_at: "2026-09-03T11:50:00Z" }], [0, "12:00"], [0, "12:05", { observed_at: "2026-09-03T12:00:00Z" }], [1, "12:10"]]],
    ["a real one, seen first by another source that then goes quiet", 1, [[90, "11:55"], [90, "12:00", statusline], [0, "12:03", statusline], [0, "12:05"], [1, "12:10"]]],
    ["a real one, read by its own source on both sides", 1, [[90, "11:55"], [95, "12:00", statusline], [0, "12:05"], [4, "12:10"]]],
  ])("announces only a confirmed free reset: %s", async (_name, count, polls) => {
    const store = await open();
    try {
      for (const [used, time, overrides] of polls) store.insert(weekly(used, `2026-09-03T${time}:00Z`, "2026-09-08T12:00:00Z", overrides));
      expect(store.recentUnscheduledResets(["claude-main:all"], new Date("2026-09-03T13:00:00Z"))).toHaveLength(count);
    } finally { store.close(); }
  });

  it("sends a second free reset in the same week as its own message", async () => {
    const store = await open();
    try {
      const sent: string[] = [];
      const fetcher = (async (request: Request) => { sent.push(await request.text()); return new Response("ok"); }) as unknown as typeof fetch;
      const config = parseNotifyConfig('[notify]\nchannels = ["ntfy"]\n[notify.ntfy]\ntopic = "test-topic"\n')!;
      store.initializeNotificationEvents();
      for (const [day, before] of [["04", 70], ["06", 60]] as const) {
        for (const [used, time] of [[before, "10:00"], [0, "10:05"], [1, "10:10"]] as const) {
          store.insert(weekly(used, `2026-09-${day}T${time}:00Z`, "2026-09-08T12:00:00Z"));
          await deliverNotifications(store, { config, fetcher, now: new Date(`2026-09-${day}T${time}:30Z`) });
        }
      }
      expect(sent.filter((text) => text.includes("Free reset"))).toHaveLength(2);
      expect(sent[0]).toMatch(/back to 0% \(was 70%\)/);
    } finally { store.close(); }
  });
});

describe("store.burnRateFor", () => {
  it("is null for a window with fewer than two fresh samples in the lookback", async () => {
    const store = await open();
    try {
      store.insert(rolling(10, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z"));
      const current = store.latest("claude-main:all")!;
      const burn = store.burnRateFor([current], new Date("2026-09-03T12:00:00Z"));
      expect(burn.get("claude-main:all:300")).toEqual({ burn_percent_per_hour: null, empty_in_seconds: null });
    } finally { store.close(); }
  });

  it("uses one source, cut at a reset any source saw", async () => {
    const store = await open();
    try {
      const reset = "2026-09-03T17:00:00Z", usage = { source: "native:claude-usage" }, statusline = { source: "native:claude-statusline" };
      store.insert(rolling(20, "2026-09-03T12:00:00Z", reset, usage));
      store.insert(rolling(0, "2026-09-03T12:31:00Z", reset, statusline)); // a free reset, seen first by the statusline
      store.insert(rolling(30, "2026-09-03T12:40:00Z", reset, usage));
      expect(store.burnRateFor([store.latest("claude-main:all")!], new Date("2026-09-03T12:40:00Z")).get("claude-main:all:300")?.burn_percent_per_hour).toBeNull();
    } finally { store.close(); }
  });

  it("computes the exact two-point slope and the projected time to empty", async () => {
    const store = await open();
    try {
      store.insert(rolling(10, "2026-09-03T11:00:00Z", "2026-09-03T17:00:00Z"));
      store.insert(rolling(70, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z"));
      const current = store.latest("claude-main:all")!;
      const now = new Date("2026-09-03T12:00:00Z");
      const burn = store.burnRateFor([current], now).get("claude-main:all:300");
      expect(burn!.burn_percent_per_hour).toBeCloseTo(60, 6);
      expect(burn!.empty_in_seconds).toBeCloseTo((30 / 60) * 3600, 3);
    } finally { store.close(); }
  });

  it("excludes samples older than the lookback window", async () => {
    const store = await open();
    try {
      // 90 minutes before "now", outside a 60-minute lookback.
      store.insert(rolling(10, "2026-09-03T10:30:00Z", "2026-09-03T17:00:00Z"));
      store.insert(rolling(70, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z"));
      const current = store.latest("claude-main:all")!;
      const now = new Date("2026-09-03T12:00:00Z");
      const burn = store.burnRateFor([current], now, 60).get("claude-main:all:300");
      expect(burn).toEqual({ burn_percent_per_hour: null, empty_in_seconds: null });
    } finally { store.close(); }
  });

  it("never treats a local pool or a credit count as a burn-rate window", async () => {
    const store = await open();
    try {
      const local: Observation = { principal_id: "workstation", meter_id: "workstation:capacity", window: { kind: "state", minutes: null, enforcement: "soft" }, quantity: { used: 1, limit: null, remaining: null, unit: "requests" }, resets_at: null, observed_at: "2026-09-03T12:00:00Z", fetched_at: "2026-09-03T12:00:00Z", source: "fixture", truth: "official", freshness: "fresh", confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture" };
      store.insert(local);
      const burn = store.burnRateFor([local], new Date("2026-09-03T12:00:00Z"));
      expect(burn.size).toBe(0);
    } finally { store.close(); }
  });

  // Issue #7: a lookback that spans a reset paired a near-full pre-reset
  // sample with a near-empty post-reset one and reported a wildly negative
  // burn ("-113%/h"). Samples must be cut off at the reset instead.
  it("cuts a burn-rate window off at its reset, reporting only the post-reset slope", async () => {
    const store = await open();
    try {
      // 90% used, then a weekly reset lands (resets_at jumps forward far more
      // than the 1h between polls), then usage climbs again post-reset.
      store.insert(rolling(90, "2026-09-03T11:00:00Z", "2026-09-03T17:00:00Z"));
      store.insert(rolling(10, "2026-09-03T12:00:00Z", "2026-09-04T19:00:00Z"));
      store.insert(rolling(30, "2026-09-03T12:30:00Z", "2026-09-04T19:00:00Z"));
      const current = store.latest("claude-main:all")!;
      const now = new Date("2026-09-03T12:30:00Z");
      const burn = store.burnRateFor([current], now, 120).get("claude-main:all:300");
      // Only the two post-reset samples (10% at 12:00, 30% at 12:30) count:
      // (30 - 10) / 0.5h = 40%/h, not a negative slope back to the 90% peak.
      expect(burn!.burn_percent_per_hour).toBeCloseTo(40, 6);
    } finally { store.close(); }
  });

  it("restarts burn and empty-in at a 93% to 47% drop with the reset unchanged", async () => {
    const store = await open();
    try {
      const resetsAt = "2026-09-08T12:00:00Z";
      store.insert(weekly(91, "2026-09-03T11:54:00Z", resetsAt));
      const before = store.insert(weekly(93, "2026-09-03T12:00:00Z", resetsAt));
      expect(store.burnRateFor([before], new Date(before.fetched_at)).get("claude-main:all:10080")!.burn_percent_per_hour).toBeCloseTo(20);
      const drop = store.insert(weekly(47, "2026-09-03T12:06:00Z", resetsAt));
      expect(store.burnRateFor([drop], new Date(drop.fetched_at)).get("claude-main:all:10080")).toEqual({ burn_percent_per_hour: null, empty_in_seconds: null });
      const current = store.insert(weekly(48, "2026-09-03T12:12:00Z", resetsAt));
      const burn = store.burnRateFor([current], new Date(current.fetched_at)).get("claude-main:all:10080")!;
      expect(burn.burn_percent_per_hour).toBeCloseTo(10);
      expect(burn.empty_in_seconds).toBeCloseTo(52 / 10 * 3600);
    } finally { store.close(); }
  });

  it("is null, not negative, with only one fresh sample since the reset", async () => {
    const store = await open();
    try {
      store.insert(rolling(90, "2026-09-03T11:00:00Z", "2026-09-03T17:00:00Z"));
      store.insert(rolling(10, "2026-09-03T12:00:00Z", "2026-09-04T19:00:00Z"));
      const current = store.latest("claude-main:all")!;
      const now = new Date("2026-09-03T12:00:00Z");
      const burn = store.burnRateFor([current], now, 120).get("claude-main:all:300");
      expect(burn).toEqual({ burn_percent_per_hour: null, empty_in_seconds: null });
    } finally { store.close(); }
  });

  it("clamps a small negative slope from rounding noise to 0, not a negative rate", async () => {
    const store = await open();
    try {
      // A whole-percent meter jittering down by 1 point between polls with no
      // reset anywhere near it (the drop is nowhere near the >50% threshold).
      store.insert(rolling(42, "2026-09-03T11:00:00Z", "2026-09-03T17:00:00Z"));
      store.insert(rolling(41, "2026-09-03T11:30:00Z", "2026-09-03T17:00:00Z"));
      const current = store.latest("claude-main:all")!;
      const now = new Date("2026-09-03T11:30:00Z");
      const burn = store.burnRateFor([current], now, 120).get("claude-main:all:300");
      expect(burn!.burn_percent_per_hour).toBe(0);
      expect(burn!.empty_in_seconds).toBeNull();
    } finally { store.close(); }
  });
});

describe("pace_projection_conserve event", () => {
  it("fires once an observation's own burn projects it emptying before its reset, throttled to once per window per hour", async () => {
    const store = await open();
    try {
      const resetsAt = "2026-09-03T14:00:00Z";
      // 60%/h burn: at that rate the window would be empty in 30 minutes,
      // well inside the 2 hours left until its real reset.
      store.insert(rolling(10, "2026-09-03T11:00:00Z", resetsAt));
      store.insert(rolling(70, "2026-09-03T12:00:00Z", resetsAt)); // <- first projection event
      // 5 minutes later, still burning fast: throttled, no second event.
      store.insert(rolling(75, "2026-09-03T12:05:00Z", resetsAt));

      const afterFirstHour = store.events("2000-01-01T00:00:00Z").filter((event) => event.kind === "pace_projection_conserve");
      expect(afterFirstHour).toHaveLength(1);
      expect(afterFirstHour[0]).toMatchObject({ origin: "inferred", meter_id: "claude-main:all" });
      expect(afterFirstHour[0].reason).toMatch(/^burning \d+%\/h, empty in .+, reset in .+$/);

      // More than an hour after the first event: a fresh projection fires again.
      store.insert(rolling(89, "2026-09-03T13:01:00Z", resetsAt));
      const afterSecondHour = store.events("2000-01-01T00:00:00Z").filter((event) => event.kind === "pace_projection_conserve");
      expect(afterSecondHour).toHaveLength(2);
    } finally { store.close(); }
  });

  it("does not fire for a straight-line CONSERVE that is not also a burn-rate projection", async () => {
    const store = await open();
    try {
      // Halfway through the window, usage behind the straight-line pace
      // enough to classify CONSERVE on its own (surplus < -0.10, and well
      // under the freeze reserve), but the burn (2%/h) is far too slow to
      // empty the window before its 2.5h-away reset -- this is the ordinary
      // "behind pace" rule, not a burn projection.
      store.insert(rolling(63, "2026-09-03T11:00:00Z", "2026-09-03T14:30:00Z"));
      store.insert(rolling(65, "2026-09-03T12:00:00Z", "2026-09-03T14:30:00Z"));
      expect(store.events("2000-01-01T00:00:00Z").filter((event) => event.kind === "pace_projection_conserve")).toHaveLength(0);
    } finally { store.close(); }
  });
});

describe("action_class on leases", () => {
  it("is null by default and set when startLease is given one", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      const plain = store.startLease("cadence", "codex-main:main", null, 60_000, null, now);
      const classed = store.startLease("cadence", "codex-main:main", null, 60_000, null, now, "review");
      expect(plain.action_class).toBeNull();
      expect(classed.action_class).toBe("review");
      const listed = store.leases(undefined, false, now);
      expect(listed.find((item) => item.id === plain.id)?.action_class).toBeNull();
      expect(listed.find((item) => item.id === classed.id)?.action_class).toBe("review");
    } finally { store.close(); }
  });
});

describe("store.learnedCost", () => {
  it("groups per-lease spent percent by action_class, reporting median, IQR and sample count", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      // Three "review" leases on three different meters, each the sole
      // active lease on its own meter across one usage delta, so each
      // lease's attributed spend is exactly that delta with no splitting.
      const spend = (meterId: string, percentDelta: number, actionClass: string, at: Date) => {
        const lease = store.startLease("cadence", meterId, null, 3_600_000, null, at, actionClass);
        store.insert({ principal_id: "codex-main", meter_id: meterId, window: { kind: "fixed", minutes: 100, enforcement: "hard" }, quantity: { used: 0, limit: 100, remaining: 100, unit: "percent" }, resets_at: "2026-09-03T20:00:00Z", observed_at: at.toISOString(), fetched_at: at.toISOString(), source: "fixture", truth: "official", freshness: "fresh", confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture" });
        store.insert({ principal_id: "codex-main", meter_id: meterId, window: { kind: "fixed", minutes: 100, enforcement: "hard" }, quantity: { used: percentDelta, limit: 100, remaining: 100 - percentDelta, unit: "percent" }, resets_at: "2026-09-03T20:00:00Z", observed_at: new Date(at.getTime() + 1000).toISOString(), fetched_at: new Date(at.getTime() + 1000).toISOString(), source: "fixture", truth: "official", freshness: "fresh", confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture" });
        store.endLease(lease.id, "cadence", false, new Date(at.getTime() + 1000));
      };
      spend("codex-main:one", 2, "review", now);
      spend("codex-main:two", 4, "review", new Date(now.getTime() + 2000));
      spend("codex-main:three", 4, "review", new Date(now.getTime() + 4000));
      // All three ended at their final readings, with complete coverage.
      const wellAfterExpiry = new Date(now.getTime() + 2 * 3_600_000);

      const learned = store.learnedCost("review", wellAfterExpiry);
      expect(learned).toHaveLength(1);
      expect(learned[0]).toMatchObject({ action_class: "review", sample_count: 3, median_percent: 4 });

      // A class with no leases at all is simply absent, not a zero-sample row.
      expect(store.learnedCost("nonexistent", wellAfterExpiry)).toEqual([]);
      // With no filter, every class with a sample is returned.
      expect(store.learnedCost(undefined, wellAfterExpiry).map((item) => item.action_class)).toEqual(["review"]);
    } finally { store.close(); }
  });

  it("excludes an ended lease with no readings instead of inventing a zero-cost sample", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      const lease = store.startLease("cadence", "codex-main:main", null, 60_000, null, now, "idle-check");
      store.endLease(lease.id, "cadence", false, new Date(now.getTime() + 1000));
      const learned = store.learnedCost("idle-check", new Date(now.getTime() + 2000));
      expect(learned).toEqual([]);
    } finally { store.close(); }
  });

  it("keeps an in-progress lease out of the statistics until it ends or expires", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      // Still well inside its 60s ttl: no spend has been observed yet, so
      // this must not look like a completed, genuinely free job.
      store.startLease("cadence", "codex-main:main", null, 60_000, null, now, "idle-check");
      expect(store.learnedCost("idle-check", new Date(now.getTime() + 1000))).toEqual([]);
      // Expiry provides no measurement evidence either.
      expect(store.learnedCost("idle-check", new Date(now.getTime() + 61_000))).toEqual([]);
    } finally { store.close(); }
  });
});

describe("store.learnedCostForMeter", () => {
  it("excludes expired leases without evidence regardless of action_class", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.startLease("cadence", "claude-main:all", null, 60_000, null, now, "review");
      store.startLease("cadence", "claude-main:all", null, 60_000, null, new Date(now.getTime() + 1000), "design-pass");
      const stillActive = new Date(now.getTime() + 2000);
      expect(store.learnedCostForMeter("claude-main:all", stillActive)?.sample_count).toBeUndefined();
      const pastExpiry = new Date(now.getTime() + 61_000);
      expect(store.learnedCostForMeter("claude-main:all", pastExpiry)).toBeUndefined();
      expect(store.learnedCostForMeter("no-such-meter", pastExpiry)).toBeUndefined();
    } finally { store.close(); }
  });
});

describe("store.lastKnownFor", () => {
  it("returns the newest fresh reading of the same meter and window, with its age", async () => {
    const store = await open();
    try {
      store.insert(rolling(41, "2026-09-03T00:05:00Z", "2026-09-03T05:00:00Z"));
      // The failed reading itself must never be picked up as its own last
      // known: only the fresh row above should ever come back here.
      const failed = store.insert({ ...rolling(0, "2026-09-03T01:10:00Z", "2026-09-03T05:00:00Z"), quantity: null, freshness: "failed", reason: "Keychain grant lapsed; run: headroom keychain grant --principal claude-main" });
      const now = new Date("2026-09-03T01:10:00Z");
      const known = store.lastKnownFor([failed], now).get("claude-main:all:300");
      expect(known).toEqual({ used_percent: 41, resets_at: "2026-09-03T05:00:00Z", observed_at: "2026-09-03T00:05:00Z", age_seconds: 65 * 60 });
    } finally { store.close(); }
  });

  it("is absent when nothing fresh exists for that meter and window within 7 days", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.insert(rolling(41, new Date(now.getTime() - 8 * 86_400_000).toISOString(), "2026-09-03T05:00:00Z"));
      const failed = store.insert({ ...rolling(0, now.toISOString(), "2026-09-03T05:00:00Z"), quantity: null, freshness: "failed" });
      expect(store.lastKnownFor([failed], now).has("claude-main:all:300")).toBe(false);
      // A meter with no history at all behaves the same way: an empty map,
      // not a thrown error.
      expect(store.lastKnownFor([{ meter_id: "no-such-meter:all", window: { kind: "rolling", minutes: 300, enforcement: "hard" } }], now).size).toBe(0);
    } finally { store.close(); }
  });

  it("skips local pools and credit counts, which have no used percent to show", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      const localPool: Observation = { principal_id: "gpu-box", meter_id: "gpu-box:capacity", window: { kind: "state", minutes: null, enforcement: "soft" }, quantity: { used: 1, limit: null, remaining: null, unit: "requests" }, resets_at: null, observed_at: now.toISOString(), fetched_at: now.toISOString(), source: "fixture", truth: "estimated", freshness: "failed", confidence: 0, adapter_version: "fixture", upstream_schema_version: "fixture" };
      const credits: Observation = { principal_id: "codex-main", meter_id: "codex-main:credits", window: { kind: "count", minutes: null, enforcement: "hard" }, quantity: null, resets_at: null, observed_at: now.toISOString(), fetched_at: now.toISOString(), source: "fixture", truth: "official", freshness: "failed", confidence: 0, adapter_version: "fixture", upstream_schema_version: "fixture" };
      expect(store.lastKnownFor([localPool, credits], now).size).toBe(0);
    } finally { store.close(); }
  });

  it("for a windowless failure, borrows the newest fresh reading from any window of the same meter, keyed by meter:none", async () => {
    const store = await open();
    try {
      store.insert(weekly(41, "2026-09-03T00:05:00Z", "2026-09-10T00:00:00Z", { meter_id: "claude-main:fable" }));
      const failed = store.insert(windowless("claude-main:fable", "2026-09-03T06:05:00Z"));
      const now = new Date("2026-09-03T06:05:00Z");
      const known = store.lastKnownFor([failed], now).get("claude-main:fable:none");
      expect(known).toEqual({ used_percent: 41, resets_at: "2026-09-10T00:00:00Z", observed_at: "2026-09-03T00:05:00Z", age_seconds: 6 * 60 * 60, window_minutes: 10_080 });
    } finally { store.close(); }
  });

  it("for a windowless failure, prefers the tighter window when several windows have a fresh reading", async () => {
    const store = await open();
    try {
      store.insert(weekly(41, "2026-09-02T00:00:00Z", "2026-09-10T00:00:00Z", { meter_id: "claude-main:fable" }));
      store.insert(rolling(22, "2026-09-03T05:00:00Z", "2026-09-03T10:00:00Z", { meter_id: "claude-main:fable" }));
      const failed = store.insert(windowless("claude-main:fable", "2026-09-03T06:00:00Z"));
      const now = new Date("2026-09-03T06:00:00Z");
      const known = store.lastKnownFor([failed], now).get("claude-main:fable:none");
      expect(known).toEqual({ used_percent: 22, resets_at: "2026-09-03T10:00:00Z", observed_at: "2026-09-03T05:00:00Z", age_seconds: 60 * 60, window_minutes: 300 });
    } finally { store.close(); }
  });

  it("is absent for a windowless failure when nothing fresh exists for that meter in any window", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      const failed = store.insert(windowless("claude-main:routines", now.toISOString()));
      expect(store.lastKnownFor([failed], now).has("claude-main:routines:none")).toBe(false);
    } finally { store.close(); }
  });
});
