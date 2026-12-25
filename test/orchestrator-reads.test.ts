import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { leasedAtRealCost } from "../src/harvest-max.js";
import { admitCanCost, fillFor, gateFor, planFor, rateLines } from "../src/orchestrator-reads.js";
import { defaultPolicy, type ReserveEntry } from "../src/policy.js";
import { HeadroomStore } from "../src/store.js";
import type { Lease, Observation } from "../src/types.js";
import { fiveHour, useTemporary, weekly } from "./helpers/common.js";

const temporary = useTemporary();

async function open(): Promise<HeadroomStore> {
  const root = await mkdtemp(join(tmpdir(), "headroom-orchestrator-reads-"));
  temporary.push(root);
  return HeadroomStore.open(join(root, ".headroom"));
}

/** The exact shape Codex's adapter emits for its 5h window when the vendor
 * confirms it is not enforced: a real window (so it is not simply "unread
 * yet"), but no quantity to report. */
function notEnforcedFiveHour(fetchedAt: string, meterId = "codex-main:main"): Observation {
  return {
    principal_id: "codex-main", meter_id: meterId, window: { kind: "rolling", minutes: 300, enforcement: "hard" },
    quantity: null, resets_at: null, observed_at: fetchedAt, fetched_at: fetchedAt, source: "fixture", truth: "official",
    freshness: "not_enforced", confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture", reason: "no 5-hour window from endpoint or session logs",
  };
}

/** The shape a Claude adapter emits while a Keychain grant is pending: no
 * window at all, just a failed observation carrying the operator-facing
 * reason. */
function grantBlocked(fetchedAt: string, meterId = "claude-main:all", reason = "Keychain grant needed; run: headroom keychain grant --principal claude-main"): Observation {
  return {
    principal_id: "claude-main", meter_id: meterId, window: null, quantity: null, resets_at: null,
    observed_at: fetchedAt, fetched_at: fetchedAt, source: "fixture", truth: "estimated", freshness: "failed",
    confidence: 0, adapter_version: "fixture", upstream_schema_version: "fixture", reason,
  };
}

describe("rateLines", () => {
  it("reports every window of a given meter, unknown-burn windows included", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T11:00:00Z", "2026-09-03T16:00:00Z"));
      store.insert(fiveHour(30, "2026-09-03T12:00:00Z", "2026-09-03T16:00:00Z"));
      store.insert(weekly(50, "2026-09-03T12:00:00Z", "2026-09-10T12:00:00Z"));
      const now = new Date("2026-09-03T12:00:00Z");
      const lines = rateLines(store, "claude-main:all", 60, now);
      expect(lines).toHaveLength(2);
      const fiveHourLine = lines.find((line) => line.window_minutes === 300)!;
      expect(fiveHourLine.burn_percent_per_hour).toBeCloseTo(20, 6);
      const weeklyLine = lines.find((line) => line.window_minutes === 10_080)!;
      expect(weeklyLine.burn_percent_per_hour).toBeNull(); // only one weekly sample
    } finally { store.close(); }
  });

  it("without a meter, reports only each meter's shortest window", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T12:00:00Z", "2026-09-03T16:00:00Z", "claude-main:all"));
      store.insert(weekly(20, "2026-09-03T12:00:00Z", "2026-09-10T12:00:00Z", "claude-main:all"));
      store.insert(fiveHour(5, "2026-09-03T12:00:00Z", "2026-09-03T16:00:00Z", "codex-main:main"));
      const lines = rateLines(store, undefined, 60, new Date("2026-09-03T12:00:00Z"));
      expect(lines.map((line) => `${line.meter}:${line.window_minutes}`).sort()).toEqual(["claude-main:all:300", "codex-main:main:300"]);
    } finally { store.close(); }
  });
});

describe("planFor", () => {
  it("errors clearly when the meter has no weekly window yet", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T12:00:00Z", "2026-09-03T16:00:00Z"));
      const result = planFor(store, "claude-main:all", 10, new Date("2026-09-03T12:00:00Z"));
      expect(result).toMatchObject({ meter: "claude-main:all", error: expect.stringContaining("no weekly window") });
    } finally { store.close(); }
  });

  it("uses the meter's own short-window duration for the plan's hours-per-window", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(0, "2026-09-03T12:00:00Z", "2026-09-03T16:00:00Z"));
      store.insert(weekly(40, "2026-09-03T12:00:00Z", "2026-09-04T12:00:00Z")); // 24h to reset
      const result = planFor(store, "claude-main:all", 10, new Date("2026-09-03T12:00:00Z"));
      if ("error" in result) throw new Error("expected a plan, not an error");
      expect(result.hours_per_window).toBe(5);
      expect(result.remaining_5h_windows).toBe(5); // ceil(24/5)
    } finally { store.close(); }
  });

  it("still finds the weekly window when the 5h one is vendor-confirmed not enforced (Codex's main pool)", async () => {
    const store = await open();
    try {
      store.insert(notEnforcedFiveHour("2026-09-03T12:00:00Z"));
      store.insert(weekly(83, "2026-09-03T12:00:00Z", "2026-09-10T12:00:00Z", "codex-main:main"));
      const result = planFor(store, "codex-main:main", 10, new Date("2026-09-03T12:00:00Z"));
      if ("error" in result) throw new Error("expected a plan, not an error");
      expect(result.weekly_remaining_percent).toBe(17);
      expect(result.hours_per_window).toBe(5); // the not_enforced row's own window duration, still meaningful
    } finally { store.close(); }
  });
});

describe("gateFor: plain reserve and plan-line checks", () => {
  it("allows a need that fits and refuses one that would cross the reserve", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(80, "2026-09-03T12:00:00Z", "2026-09-03T13:00:00Z"));
      const now = new Date("2026-09-03T12:00:00Z");
      expect(gateFor(store, [{ window: "5h", points: 5 }], "claude-main:all", 10, false, now)).toMatchObject({ allowed: true });
      expect(gateFor(store, [{ window: "5h", points: 15 }], "claude-main:all", 10, false, now)).toMatchObject({ allowed: false });
    } finally { store.close(); }
  });

  it("with --plan, refuses as unknown when the weekly window the plan line reads is stale", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.insert(fiveHour(0, "2026-09-03T12:00:00Z", "2026-09-03T15:00:00Z"));
      store.insert(weekly(5, "2026-08-31T12:00:00Z", "2026-09-07T12:00:00Z"));
      expect(gateFor(store, [{ window: "5h", points: 1 }], "claude-main:all", 10, true, now)).toMatchObject({ allowed: false, unknown: true, reason: expect.stringContaining("read by the plan line") });
      store.insert(weekly(5, "2026-09-03T12:00:00Z", "2026-09-07T12:00:00Z"));
      expect(gateFor(store, [{ window: "5h", points: 1 }], "claude-main:all", 10, true, now)).toMatchObject({ allowed: true });
    } finally { store.close(); }
  });

  it("with --plan, refuses as unknown when the weekly window's newest poll failed or lacks a reset", async () => {
    const now = new Date("2026-09-03T12:00:00Z");
    const failed = await open();
    try {
      failed.insert(fiveHour(0, "2026-09-03T12:00:00Z", "2026-09-03T15:00:00Z"));
      failed.insert(weekly(5, "2026-09-03T11:00:00Z", "2026-09-07T12:00:00Z"));
      failed.insert({ ...weekly(0, "2026-09-03T11:59:00Z", "2026-09-07T12:00:00Z"), quantity: null, resets_at: null, freshness: "failed", reason: "vendor error" });
      expect(gateFor(failed, [{ window: "5h", points: 1 }], "claude-main:all", 10, true, now)).toMatchObject({ allowed: false, unknown: true, reason: expect.stringContaining("read by the plan line") });
    } finally { failed.close(); }
    const noReset = await open();
    try {
      noReset.insert(fiveHour(0, "2026-09-03T12:00:00Z", "2026-09-03T15:00:00Z"));
      noReset.insert({ ...weekly(5, "2026-09-03T12:00:00Z", "2026-09-07T12:00:00Z"), resets_at: null });
      expect(gateFor(noReset, [{ window: "5h", points: 1 }], "claude-main:all", 10, true, now)).toMatchObject({ allowed: false, unknown: true });
    } finally { noReset.close(); }
  });

  it("with --plan, a meter that has never reported a weekly window has no plan line to refuse on", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.insert(fiveHour(0, "2026-09-03T12:00:00Z", "2026-09-03T15:00:00Z"));
      expect(gateFor(store, [{ window: "5h", points: 1 }], "claude-main:all", 10, true, now)).toMatchObject({ allowed: true });
    } finally { store.close(); }
  });

  it("counts another owner's active reservation before allowing a gate", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.insert(fiveHour(20, now.toISOString(), "2026-09-03T17:00:00Z"));
      store.insert(weekly(20, now.toISOString(), "2026-09-10T12:00:00Z"));
      store.startLease("owner-a", "claude-main:all", 75, 60 * 60_000, "other work", now);
      const result = gateFor(store, [{ window: "wk", points: 10 }], "claude-main:all", 0, false, now, { owner: "owner-b", pacing: "none" });
      expect(result).toMatchObject({ allowed: false, meters_checked: ["claude-main:all"] });
      expect(result.reason).toContain("75.0% already leased");
    } finally { store.close(); }
  });

  it("checks a requested can cost against every consumed meter, not only the pace limiter", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.insert(fiveHour(20, now.toISOString(), "2026-09-03T17:00:00Z", "claude-main:all"));
      store.insert(fiveHour(89, now.toISOString(), "2026-09-03T17:00:00Z", "claude-main:fable"));
      const decision = admitCanCost(store, { allowed: true, meter: "claude-main:all", state: "NORMAL", reason: "fits", meters: [] }, ["claude-main:all", "claude-main:fable"], defaultPolicy, 2, now);
      expect(decision).toMatchObject({ allowed: false, meter: "claude-main:fable" });
      expect(decision.reason).toContain("10% reserve");
    } finally { store.close(); }
  });

  it("checks every meter when no --meter is given, failing closed on the first that does not fit", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z", "claude-main:all"));
      store.insert(fiveHour(95, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z", "codex-main:main"));
      const result = gateFor(store, [{ window: "5h", points: 1 }], undefined, 10, false, new Date("2026-09-03T12:00:00Z"));
      expect(result.allowed).toBe(false);
      expect(result.meters_checked).toContain("codex-main:main");
    } finally { store.close(); }
  });
});

describe("HARVEST MAX", () => {
  it("turns even pacing off and says so when a mostly unused week resets within a day", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      // 5h window 2h in and 17% used; the week is 5% used and resets in 90 minutes.
      store.insert(fiveHour(17, "2026-09-03T12:00:00Z", "2026-09-03T15:00:00Z"));
      store.insert(weekly(5, "2026-09-03T12:00:00Z", "2026-09-03T13:30:00Z"));
      const gate = (points: number, options = {}) => gateFor(store, [{ window: "5h", points }], "claude-main:all", 10, false, now, { owner: "lead", pacing: "even", ...options });
      expect(gate(40)).toMatchObject({ allowed: true, notices: ["HARVEST MAX on claude-main:all: 95% of the week unused, lost in 1h 30m; even pacing is off, run as much as fits"] });
      expect(gate(80)).toMatchObject({ allowed: false, reason: expect.stringContaining("10% reserve") });
      expect(gate(40, { reserves: { "claude-main:all": 100 } })).toMatchObject({ allowed: false, notices: [] });
      expect(await fillFor(store, "claude-main:all", 5, 10, now, { owner: "lead", pacing: "even" })).toMatchObject({ allowance_basis: "full", lanes: { lanes: 15 }, notices: [expect.stringContaining("HARVEST MAX")] });
      // What a reserve or a lease already claims is not spare: under 25% left, the brake is back.
      expect(gateFor(store, [{ window: "5h", points: 10 }], "claude-main:all", 75, false, now, { owner: "lead", pacing: "even" }).notices).toEqual([]);
      expect(planFor(store, "claude-main:all", 100, now).notices).toEqual([]);
      const lease = store.startLease("other", "claude-main:all", 65, 3_600_000, "big job", now);
      expect(gate(5).notices).toEqual([]);
      expect(await fillFor(store, "claude-main:all", 5, 10, now, { owner: "lead", pacing: "even" })).toMatchObject({ allowance_basis: "pro_rata", notices: [] });
      store.endLease(lease.id, "other");
      // An unreadable 5h window: nothing can run, so nothing is promised.
      store.insert({ ...fiveHour(17, "2026-09-03T12:00:30Z", "2026-09-03T15:00:00Z"), quantity: null, freshness: "failed", reason: "HTTP 500" });
      expect(gate(5)).toMatchObject({ allowed: false, unknown: true, notices: [] });
      store.insert(fiveHour(17, "2026-09-03T12:00:40Z", "2026-09-03T15:00:00Z"));
      // A limit report blocks the meter, also after the next poll shows room.
      store.reportExhausted("claude-main:all", null, "429", now);
      store.insert(fiveHour(17, "2026-09-03T12:00:50Z", "2026-09-03T15:00:00Z"));
      store.insert(weekly(5, "2026-09-03T12:00:50Z", "2026-09-03T13:30:00Z"));
      expect(store.dispatchBlockForMeterReadOnly("claude-main:all", now)).toBeTruthy();
      expect(planFor(store, "claude-main:all", 10, now).notices).toEqual([]);
      store.recoverExhausted("claude-main:all", null, now);
      // The same usage with days to go keeps the brake on.
      store.insert(weekly(5, "2026-09-03T12:01:00Z", "2026-09-08T13:30:00Z"));
      expect(gate(40)).toMatchObject({ allowed: false, reason: expect.stringContaining("pro-rata"), notices: [] });
    } finally { store.close(); }
  });
});

describe("HARVEST MAX with many jobs running", () => {
  it("counts running jobs at what they really cost, not at what they booked", async () => {
    const store = await open();
    try {
      const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 8, 3, 11, minute, second));
      const poll = (used: number, when: Date) => {
        store.insert(fiveHour(used, when.toISOString(), "2026-09-03T14:30:00Z"));
        store.insert(weekly(9, when.toISOString(), "2026-09-03T12:45:00Z"));
      };
      // Six finished jobs, each booked at 6 points, used about 1 each; now nine more run.
      for (let job = 0; job < 6; job += 1) {
        poll(27 + job, at(job * 5));
        const lease = store.startLease(`done-${job}`, "claude-main:all", 6, 3_600_000, null, at(job * 5));
        poll(28 + job, at(job * 5 + 4));
        store.endLease(lease.id, `done-${job}`, false, at(job * 5 + 4));
      }
      const now = at(35);
      const startNine = () => { for (let job = 0; job < 9; job += 1) store.startLease(`busy-${job}`, "claude-main:all", 6, 3_600_000, null, at(34)); };
      startNine();
      const gate = (allowance: "pro_rata" | "fill", points = 5) => gateFor(store, [{ window: "5h", points }], "claude-main:all", 10, false, now, { owner: "next", pacing: "even", allowance, durationMinutes: 40 });
      // 33 used + 54 booked + 5 would pass the 90 cap; six jobs used 6 of the 36 they booked, plus 1 for rounding, so the nine count as 21.
      expect(gate("pro_rata")).toMatchObject({ allowed: true, notices: [expect.stringContaining("HARVEST MAX")] });
      expect(gate("fill")).toMatchObject({ allowed: true, reason: expect.stringContaining("the larger of reserved") });
      // Real use still counts: a job that does not fit is refused.
      expect(gate("pro_rata", 60).allowed).toBe(false);
      expect(await fillFor(store, "claude-main:all", undefined, 10, now, { owner: "next", pacing: "even" })).toMatchObject({ lane_cost_percent: 1, lanes: { lanes: 41 } });
      // Days from the reset, a booking counts in full again.
      store.insert(weekly(9, at(34, 30).toISOString(), "2026-09-08T12:45:00Z"));
      startNine(); // storing a reading expires these old-dated leases
      expect(gate("pro_rata")).toMatchObject({ allowed: false, reason: expect.stringContaining("54.0% already leased") });
    } finally { store.close(); }
  });
});

describe("leasedAtRealCost", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 8, 3, 10, minute));
  const nine = Array.from({ length: 9 }, () => ({ expected_percent: 10 })) as Lease[];
  type Poll = [minute: number, used: number, overrides?: Partial<Observation>];
  /** Six jobs, each booked at 10, from minute 0 to 30. */
  async function counted(polls: Poll[], length = 5): Promise<number> {
    const store = await open();
    try {
      for (let job = 0; job < 6; job += 1) store.startLease(`j${job}`, "claude-main:all", 10, 9 * 3_600_000, null, at(job * 5));
      for (const lease of store.leases("claude-main:all", true, at(0))) store.endLease(lease.id, lease.owner, false, new Date(Date.parse(lease.started_at) + length * 60_000));
      for (const [minute, used, overrides] of polls) store.insert({ ...fiveHour(used, at(minute).toISOString(), minute < 50 ? "2026-09-03T10:50:00Z" : "2026-09-03T15:50:00Z"), ...overrides });
      return leasedAtRealCost(store, nine, "claude-main:all", at(58));
    } finally { store.close(); }
  }
  const light: Poll[] = [[0, 20], [15, 22], [31, 23]];
  const heavy: Poll[] = [[0, 20], [15, 50], [31, 80]];
  it.each<[string, number, Poll[], number?]>([
    ["light jobs count at twice what they used, rounded up", 12, light],
    ["jobs too light to move the meter still count one point each", 9, [[0, 20], [15, 20], [31, 20]]],
    ["jobs cut off by a window reset count in full", 90, [[0, 40], [20, 50], [52, 0], [57, 0]]],
    ["an old reading fetched again does not cover them", 90, [[0, 20], [31, 20, { observed_at: at(0).toISOString() }]]],
    ["heavy jobs count in full", 90, heavy],
    ["heavy jobs still do right after a window reset", 90, [...heavy, [52, 0], [57, 0]]],
    ["heavy jobs still do after a pause", 90, [...heavy, [45, 80], [57, 80]]],
    ["heavy jobs still do when another source takes over", 90, [...heavy, [55, 80, { source: "other" }], [57, 80, { source: "other" }]]],
    ["bookings stand when no reading covers the start", 90, [[15, 22], [31, 23]]],
    ["bookings stand when no reading covers the end", 90, [[0, 20], [15, 22]]],
    ["bookings stand when the jobs only failed to start", 90, light, 1],
  ])("%s", async (_name, points, polls, length) => { expect(await counted(polls, length)).toBeCloseTo(points); });
});

describe("gateFor: even pacing (pro-rata line + burst)", () => {
  it("refuses a burst: twelve lanes spiking a window from 1% to 23% inside 10 minutes, far ahead of a 4 pts/h plan", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T17:00:00Z"; // 5h window, plenty of time left
    store.insert(fiveHour(1, "2026-09-03T11:29:00Z", resetsAt));
    store.insert(fiveHour(15, "2026-09-03T11:50:00Z", resetsAt));
    store.insert(fiveHour(19, "2026-09-03T11:55:00Z", resetsAt));
    store.insert(fiveHour(23, "2026-09-03T12:00:00Z", resetsAt)); // now
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      // Planned share: 20 points for this 5h window -> plan rate 4 pts/h.
      const result = gateFor(store, [{ window: "5h", points: 2 }], "claude-main:all", 10, false, now, { owner: "orchestrator", planSharePercent: 20, pacing: "even" });
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("burst:");
      expect(result.reason).toMatch(/cap around \d{2}:\d{2} UTC, before the reset at 17:00 UTC/);
    } finally { store.close(); }
  });

  it("does not hold back a small job because the last ten minutes were fast in a nearly empty window", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T14:00:00Z"; // two hours left
    store.insert(fiveHour(2, "2026-09-03T11:50:00Z", resetsAt));
    store.insert(fiveHour(3, "2026-09-03T11:55:00Z", resetsAt));
    store.insert(fiveHour(4, "2026-09-03T12:00:00Z", resetsAt)); // 12 pts/h, for a 2-point job
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      const ask = (reserves: Record<string, number>) => gateFor(store, [{ window: "5h", points: 2 }], "claude-main:all", 10, false, now, { owner: "orchestrator", pacing: "even", reserves });
      expect(ask({}).allowed).toBe(true);
      // The reserve still counts: with 80% of the window held back it does run dry.
      expect(ask({ "claude-main:all": 80 }).reason).toContain("burst:");
    } finally { store.close(); }
  });

  it("passes an even, on-plan spend at the same plan rate", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T17:00:00Z"; // window started at 12:00 (5h before 17:00)
    // A steady ~4%/h climb, exactly the plan rate, sampled every 10 minutes.
    store.insert(fiveHour(3.0, "2026-09-03T12:45:00Z", resetsAt));
    store.insert(fiveHour(3.67, "2026-09-03T12:55:00Z", resetsAt));
    store.insert(fiveHour(4.0, "2026-09-03T13:00:00Z", resetsAt)); // now: 1h into the window
    try {
      const now = new Date("2026-09-03T13:00:00Z");
      const result = gateFor(store, [{ window: "5h", points: 2 }], "claude-main:all", 10, false, now, { owner: "orchestrator", planSharePercent: 20, pacing: "even" });
      expect(result.allowed).toBe(true);
    } finally { store.close(); }
  });

  it("skips the pro-rata and burst checks entirely when policy.toml sets pacing to none", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T17:00:00Z";
    store.insert(fiveHour(1, "2026-09-03T11:50:00Z", resetsAt));
    store.insert(fiveHour(23, "2026-09-03T12:00:00Z", resetsAt));
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      // Same burst as the refusal test above, but pacing "none" -- the plain
      // reserve check still applies (and passes: 23+2=25 is well under 90).
      const result = gateFor(store, [{ window: "5h", points: 2 }], "claude-main:all", 10, false, now, { owner: "orchestrator", planSharePercent: 20, pacing: "none" });
      expect(result.allowed).toBe(true);
    } finally { store.close(); }
  });

  it("reports the caller's remaining lane count for a learned action class alongside an allowed gate", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(60, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z"));
      const now = new Date("2026-09-03T12:00:00Z");
      store.startLease("cadence", "claude-main:all", null, 60_000, null, now, "review");
      store.insert({ ...fiveHour(64, "2026-09-03T12:00:01Z", "2026-09-03T17:00:00Z") }); // +4 spent under the lease
      const result = gateFor(store, [{ window: "5h", points: 1 }], "claude-main:all", 10, false, new Date("2026-09-03T12:00:01Z"), { actionClass: "review", pacing: "none" });
      expect(result.allowed).toBe(true);
      expect(result.lanes_remaining_for_class).not.toBeUndefined();
    } finally { store.close(); }
  });
});

describe("gateFor: a not-enforced window is skipped, not treated as unknown", () => {
  it("evaluates a weekly need correctly even though the meter's 5h window is not enforced", async () => {
    const store = await open();
    try {
      store.insert(notEnforcedFiveHour("2026-09-03T12:00:00Z"));
      store.insert(weekly(83, "2026-09-03T12:00:00Z", "2026-09-10T12:00:00Z", "codex-main:main"));
      const now = new Date("2026-09-03T12:00:00Z");
      // Previously usedWk resolved to null here (the not_enforced row stole
      // the "short" slot), so this refused with "wk usage unknown" even
      // though the weekly window is fresh at 83%.
      expect(gateFor(store, [{ window: "wk", points: 3 }], "codex-main:main", 10, false, now)).toMatchObject({ allowed: true });
      expect(gateFor(store, [{ window: "wk", points: 10 }], "codex-main:main", 10, false, now)).toMatchObject({ allowed: false, reason: expect.stringContaining("wk needs") });
    } finally { store.close(); }
  });

  it("passes a 5h need trivially and names the not-enforced window, rather than failing with 'usage unknown'", async () => {
    const store = await open();
    try {
      store.insert(notEnforcedFiveHour("2026-09-03T12:00:00Z"));
      store.insert(weekly(10, "2026-09-03T12:00:00Z", "2026-09-10T12:00:00Z", "codex-main:main"));
      const now = new Date("2026-09-03T12:00:00Z");
      const result = gateFor(store, [{ window: "5h", points: 50 }], "codex-main:main", 10, false, now);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("5h not enforced");
      expect(result.reason).toContain("codex-main:main");
    } finally { store.close(); }
  });

  it("still says 'usage unknown' for a genuinely stale or missing window, not a not_enforced one", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z", "claude-main:all")); // no weekly window at all
      const now = new Date("2026-09-03T12:00:00Z");
      expect(gateFor(store, [{ window: "wk", points: 3 }], "claude-main:all", 10, false, now)).toMatchObject({ allowed: false, reason: "wk usage unknown" });
    } finally { store.close(); }
  });
});

describe("gateFor/fillFor: fail closed on a stale, failed, or long-unpolled reading (F5)", () => {
  it("gate answers UNKNOWN once the reading is older than a tiny staleness threshold, even though the same numbers would otherwise fit", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T11:00:00Z", "2026-09-03T16:00:00Z")); // an hour old by `now` below
      const now = new Date("2026-09-03T12:00:00Z");
      const result = gateFor(store, [{ window: "5h", points: 5 }], "claude-main:all", 10, false, now, { staleness_minutes: 0.000001 });
      expect(result.allowed).toBe(false);
      expect(result.unknown).toBe(true);
      expect(result.reason).toContain("claude-main:all");
    } finally { store.close(); }
  });

  it("gate still passes the same reading once it is within the staleness threshold", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z"));
      const now = new Date("2026-09-03T12:00:00Z");
      const result = gateFor(store, [{ window: "5h", points: 5 }], "claude-main:all", 10, false, now, { staleness_minutes: 15 });
      expect(result.allowed).toBe(true);
    } finally { store.close(); }
  });

  it("fill answers UNKNOWN (an error result) once the reading is older than a tiny staleness threshold", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T11:00:00Z", "2026-09-03T16:00:00Z"));
      const now = new Date("2026-09-03T12:00:00Z");
      const result = await fillFor(store, "claude-main:all", 2, 10, now, { staleness_minutes: 0.000001 });
      expect("error" in result).toBe(true);
    } finally { store.close(); }
  });

  it("gate fails the whole check when one meter in a multi-meter class has never been observed at all, instead of silently skipping it and passing on the populated one", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T12:00:00Z", "2026-09-03T17:00:00Z", "claude-main:all"));
      // codex-main:main is a real member of this action class but has never
      // produced any reading -- not a local pool, not an availability
      // count, just genuinely unread.
      const now = new Date("2026-09-03T12:00:00Z");
      const result = gateFor(store, [{ window: "5h", points: 1 }], ["claude-main:all", "codex-main:main"], 10, false, now);
      expect(result.allowed).toBe(false);
      expect(result.unknown).toBe(true);
      expect(result.reason).toContain("codex-main:main");
    } finally { store.close(); }
  });
});

describe("rate/plan/gate/fill surface a meter's own reason instead of a generic unknown", () => {
  it("rate prints the pending-grant reason for a meter with no window at all", async () => {
    const store = await open();
    try {
      store.insert(grantBlocked("2026-09-03T12:00:00Z"));
      const lines = rateLines(store, "claude-main:all", 30, new Date("2026-09-03T12:00:01Z"));
      expect(lines).toEqual([expect.objectContaining({ meter: "claude-main:all", reason: "Keychain grant needed; run: headroom keychain grant --principal claude-main" })]);
    } finally { store.close(); }
  });

  it("plan reports the pending-grant reason instead of the generic 'no weekly window'", async () => {
    const store = await open();
    try {
      store.insert(grantBlocked("2026-09-03T12:00:00Z"));
      const result = planFor(store, "claude-main:all", 10, new Date("2026-09-03T12:00:01Z"));
      expect(result).toMatchObject({ meter: "claude-main:all", error: "Keychain grant needed; run: headroom keychain grant --principal claude-main" });
    } finally { store.close(); }
  });

  it("gate reports the pending-grant reason instead of the generic 'no windowed reading'", async () => {
    const store = await open();
    try {
      store.insert(grantBlocked("2026-09-03T12:00:00Z"));
      const result = gateFor(store, [{ window: "5h", points: 5 }], "claude-main:all", 10, false, new Date("2026-09-03T12:00:01Z"));
      expect(result).toMatchObject({ allowed: false, reason: "Keychain grant needed; run: headroom keychain grant --principal claude-main" });
    } finally { store.close(); }
  });

  it("fill reports the pending-grant reason and exits with the no-enforced-window flag", async () => {
    const store = await open();
    try {
      store.insert(grantBlocked("2026-09-03T12:00:00Z"));
      const result = await fillFor(store, "claude-main:all", 2, 10, new Date("2026-09-03T12:00:01Z"));
      expect(result).toMatchObject({ meter: "claude-main:all", error: "Keychain grant needed; run: headroom keychain grant --principal claude-main", no_enforced_window: true });
    } finally { store.close(); }
  });
});

describe("fillFor: falls back to the tightest enforced window", () => {
  it("subtracts another owner's reservation from the lane offer", async () => {
    const store = await open();
    try {
      const now = new Date("2026-09-03T12:00:00Z");
      store.insert(fiveHour(20, now.toISOString(), "2026-09-03T17:00:00Z"));
      store.insert(weekly(20, now.toISOString(), "2026-09-10T12:00:00Z"));
      store.startLease("owner-a", "claude-main:all", 75, 60 * 60_000, "other work", now);
      const result = await fillFor(store, "claude-main:all", 5, 0, now, { owner: "owner-b", pacing: "none" });
      if ("error" in result) throw new Error("expected a fill result");
      expect(result.used_5h_percent).toBe(95);
      expect(result.used_weekly_percent).toBe(95);
      expect(result.lanes?.lanes).toBe(0);
    } finally { store.close(); }
  });

  it("uses the weekly window (and says so) when the 5h window is not enforced", async () => {
    const store = await open();
    try {
      store.insert(notEnforcedFiveHour("2026-09-03T12:00:00Z"));
      store.insert(weekly(90, "2026-09-03T12:00:00Z", "2026-09-10T12:00:00Z", "codex-main:main"));
      const now = new Date("2026-09-03T12:00:00Z");
      const result = await fillFor(store, "codex-main:main", 2, 10, now);
      if ("error" in result) throw new Error("expected a fill result");
      expect(result.window_used).toBe("wk");
      expect(result.used_weekly_percent).toBe(90);
      // Weekly used 90%, reserve 10% -> 0 weekly budget left, correctly
      // binding even though the mislabeled-as-5h remaining (100-90-5=5) would
      // otherwise have allowed 2 lanes at a 2%-per-lane cost.
      expect(result.lanes?.lanes).toBe(0);
    } finally { store.close(); }
  });

  it("exits with the no-enforced-window flag when nothing on the meter is enforced at all", async () => {
    const store = await open();
    try {
      store.insert(notEnforcedFiveHour("2026-09-03T12:00:00Z"));
      const now = new Date("2026-09-03T12:00:00Z");
      const result = await fillFor(store, "codex-main:main", 2, 10, now);
      expect(result).toMatchObject({ meter: "codex-main:main", no_enforced_window: true });
    } finally { store.close(); }
  });

  it("keeps the old 5h-only behavior (weekly unknown, no separate cap) when the weekly window has simply never been read", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(10, "2026-09-03T13:00:00Z", "2026-09-03T18:00:00Z"));
      const now = new Date("2026-09-03T13:00:00Z");
      const result = await fillFor(store, "claude-main:all", 2, 10, now);
      if ("error" in result) throw new Error("expected a fill result");
      expect(result.window_used).toBe("5h");
      expect(result.used_weekly_percent).toBe(0);
    } finally { store.close(); }
  });
});

describe("fillFor: even pacing restricts the offer before the final stretch", () => {
  it("offers only the pro-rata allowance well before reset under even pacing", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T17:00:00Z"; // 5h window starting at 12:00, now 1h in -> not the final 45 minutes
    store.insert(fiveHour(10, "2026-09-03T13:00:00Z", resetsAt));
    const now = new Date("2026-09-03T13:00:00Z");
    store.startLease("orchestrator", "claude-main:all", null, 3_600_000, null, now);
    try {
      const result = await fillFor(store, "claude-main:all", 2, 10, now, { owner: "orchestrator", planSharePercent: 20, pacing: "even" });
      if ("error" in result) throw new Error("expected a fill result");
      expect(result.allowance_basis).toBe("pro_rata");
      // 1h elapsed of a 5h window at a 20-point plan share -> line = 4 points,
      // no owner spend yet -> lanes bounded by ~4 points (minus margin), not 100-10.
      expect(result.lanes!.lanes).toBeLessThan(computeFullLanes());
      function computeFullLanes(): number { return Math.floor((100 - 10 - 5) / 2); }
    } finally { store.close(); }
  });

  it("offers the full remaining window in the last 45 minutes before reset even under even pacing", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T16:40:00Z"; // 20 minutes away: inside the final 45-minute stretch
    store.insert(fiveHour(10, "2026-09-03T16:20:00Z", resetsAt));
    const now = new Date("2026-09-03T16:20:00Z");
    try {
      const result = await fillFor(store, "claude-main:all", 2, 10, now, { owner: "orchestrator", planSharePercent: 20, pacing: "even" });
      if ("error" in result) throw new Error("expected a fill result");
      expect(result.allowance_basis).toBe("full");
      expect(result.lanes!.lanes).toBe(Math.floor((100 - 10 - 5) / 2));
    } finally { store.close(); }
  });

  it("never restricts the offer when pacing is none", async () => {
    const store = await open();
    const resetsAt = "2026-09-03T17:00:00Z";
    store.insert(fiveHour(10, "2026-09-03T13:00:00Z", resetsAt));
    const now = new Date("2026-09-03T13:00:00Z");
    try {
      const result = await fillFor(store, "claude-main:all", 2, 10, now, { owner: "orchestrator", planSharePercent: 20, pacing: "none" });
      if ("error" in result) throw new Error("expected a fill result");
      expect(result.allowance_basis).toBe("full");
      expect(result.lanes!.lanes).toBe(Math.floor((100 - 10 - 5) / 2));
    } finally { store.close(); }
  });
});

describe("gateFor/fillFor: explicit fill allowance basis", () => {
  const meter = "claude-main:all";
  const now = new Date("2026-09-03T12:00:00Z");
  const resetsAt = "2026-09-03T16:30:00Z"; // 4.5h left, outside the final stretch

  /** Two same-used 5h samples inside the 60-minute burn lookback: a real,
   * measured zero burn (history exists, the rate just happens to be flat),
   * never the "no observation to derive a rate from at all" case a lone
   * sample produces. Every test below that expects the fill projection to
   * actually run seeds this rather than a single insert. */
  function seedZeroBurn(store: HeadroomStore, used: number, resets = resetsAt): void {
    store.insert(fiveHour(used, new Date(now.getTime() - 3 * 60_000).toISOString(), resets, meter));
    store.insert(fiveHour(used, now.toISOString(), resets, meter));
  }

  it("keeps the pro-rata default but lets an explicit caller spend the unclaimed window", async () => {
    const store = await open();
    try {
      seedZeroBurn(store, 1);
      const proRataGate = gateFor(store, [{ window: "5h", points: 50 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even" });
      const fillGate = gateFor(store, [{ window: "5h", points: 50 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      const proRataFill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "even" });
      const fill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect(proRataGate.allowed).toBe(false);
      expect(fillGate).toMatchObject({ allowed: true, allowance_basis: "fill", projected_percent: 1, cap_percent: 90 });
      expect("error" in proRataFill ? null : proRataFill.lanes?.lanes).toBe(0);
      expect(fill).toMatchObject({ allowance_basis: "fill" });
      expect("error" in fill ? null : fill.lanes?.lanes).toBe(Math.floor((100 - 1 - 5) / 2));
    } finally { store.close(); }
  });

  it("applies the fill projection even with no owner given -- it is never gated on one", async () => {
    const store = await open();
    try {
      seedZeroBurn(store, 1);
      const result = gateFor(store, [{ window: "5h", points: 50 }], meter, 10, false, now, { pacing: "even", allowance: "fill" });
      expect(result).toMatchObject({ allowed: true, allowance_basis: "fill", projected_percent: 1, cap_percent: 90 });
    } finally { store.close(); }
  });

  it("projects competing leases and 60-minute burn to the lane horizon", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(0, "2026-09-03T11:57:00Z", "2026-09-03T14:00:00Z", meter));
      store.insert(fiveHour(1, now.toISOString(), "2026-09-03T14:00:00Z", meter)); // 20 pts/h over the last 3 minutes
      const lease = store.startLease("other-owner", meter, 40, 3_600_000, null, now);
      const withLease = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      store.endLease(lease.id, "other-owner");
      const withBurn = gateFor(store, [{ window: "5h", points: 50 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill", durationMinutes: 120 });
      expect("error" in withLease ? null : withLease.lanes?.lanes).toBe(Math.floor((100 - 1 - 40 - 40 - 5) / 2));
      expect(withBurn).toMatchObject({ allowed: false, allowance_basis: "fill", projected_percent: 41, cap_percent: 90 });
    } finally { store.close(); }
  });

  it("never crosses the reserve-derived cap and honours a tighter cap", async () => {
    const store = await open();
    try {
      seedZeroBurn(store, 1);
      expect(gateFor(store, [{ window: "5h", points: 95 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" }).allowed).toBe(false);
      expect(gateFor(store, [{ window: "5h", points: 50 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill", capPercent: 50 }).allowed).toBe(false);
    } finally { store.close(); }
  });

  it("keeps applying the fill projection through the final stretch, catching a burst the old full-capacity fallback would have missed", async () => {
    const store = await open();
    try {
      const nowFinal = new Date("2026-09-03T15:50:00Z");
      const resetSoon = "2026-09-03T16:10:00Z"; // 20 minutes left: inside the 45-minute final stretch
      store.insert(fiveHour(10, "2026-09-03T15:00:00Z", resetSoon, meter));
      store.insert(fiveHour(50, nowFinal.toISOString(), resetSoon, meter)); // 48 pts/h over the last 50 minutes
      const gate = gateFor(store, [{ window: "5h", points: 40 }], meter, 10, false, nowFinal, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      // Projected ~50 + 48 pts/h * (20/60)h ~= 66; +40 requested is over the
      // 90% reserve-derived cap. The old code instead fell back to a plain
      // reserve check on the raw 50% used once inside the final stretch,
      // silently dropping the burn projection exactly when it matters most.
      expect(gate).toMatchObject({ allowed: false, allowance_basis: "fill" });
      const fill = await fillFor(store, meter, 2, 10, nowFinal, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect(fill).toMatchObject({ allowance_basis: "fill" });
      expect("error" in fill ? null : fill.lanes?.lanes).toBeLessThan(Math.floor((100 - 50 - 5) / 2));
    } finally { store.close(); }
  });

  it("refuses as UNKNOWN rather than assuming zero burn when the 60-minute burn cannot be computed", async () => {
    const store = await open();
    try {
      // A single sample gives leastSquaresBurnPerHour nothing to fit a slope
      // to -- burn is null, not a measured zero.
      store.insert(fiveHour(1, now.toISOString(), resetsAt, meter));
      const gate = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect(gate).toMatchObject({ allowed: false, unknown: true });
      expect(gate.reason).toContain("burn");
      const fill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect("error" in fill).toBe(true);
    } finally { store.close(); }
  });

  it("refuses as UNKNOWN when the 5h window has no finite future reset", async () => {
    const store = await open();
    try {
      store.insert({ ...fiveHour(1, now.toISOString(), resetsAt, meter), resets_at: null });
      const gate = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect(gate).toMatchObject({ allowed: false, unknown: true });
      const fill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect("error" in fill).toBe(true);
      // A reset already in the past is just as unusable a horizon to project to.
      store.insert({ ...fiveHour(1, now.toISOString(), resetsAt, meter), resets_at: "2026-09-03T11:00:00Z" });
      const pastReset = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect(pastReset).toMatchObject({ allowed: false, unknown: true });
    } finally { store.close(); }
  });

  it("treats a held/vendor-inconsistent 5h row as unknown for fill even at a fresh age", async () => {
    const store = await open();
    try {
      store.insert({ ...fiveHour(1, now.toISOString(), resetsAt, meter), metadata: { vendor_window_held: true } });
      const gate = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect(gate).toMatchObject({ allowed: false, unknown: true });
      const fill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      expect("error" in fill).toBe(true);
    } finally { store.close(); }
  });

  it("uses the exact 5h row's usage, reset and burn -- never the meter's merely-shortest window", async () => {
    const store = await open();
    try {
      // A 90-minute window narrower than the 5h one: meterWindows' `short`
      // (the meter's shortest window under a day) would resolve to THIS
      // row, not the 300-minute one a 5h --need is actually asking about.
      store.insert({ ...fiveHour(90, now.toISOString(), "2026-09-03T13:00:00Z", meter), window: { kind: "rolling", minutes: 90, enforcement: "hard" } });
      // The real 300-minute window: barely used, reset far away, zero burn.
      seedZeroBurn(store, 1);
      const result = gateFor(store, [{ window: "5h", points: 50 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      // Using the 90m row's 90% used and its 1h-away reset would refuse this
      // outright; the correct 300-minute row (1% used, 4.5h away) fits.
      expect(result).toMatchObject({ allowed: true, allowance_basis: "fill", projected_percent: 1, cap_percent: 90 });
    } finally { store.close(); }
  });

  it("uses a class-resolved shorter duration rather than projecting past the lane end", async () => {
    const store = await open();
    try {
      store.insert(fiveHour(0, "2026-09-03T11:57:00Z", "2026-09-03T14:00:00Z", meter));
      store.insert(fiveHour(1, now.toISOString(), "2026-09-03T14:00:00Z", meter));
      const fullHorizon = gateFor(store, [{ window: "5h", points: 60 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill" });
      const classDuration = gateFor(store, [{ window: "5h", points: 60 }], meter, 10, false, now, { owner: "orchestrator", pacing: "even", allowance: "fill", actionClass: "review", durationMinutes: 60 });
      expect(fullHorizon.allowed).toBe(false);
      expect(classDuration).toMatchObject({ allowed: true, projected_percent: 21, cap_percent: 90 });
    } finally { store.close(); }
  });

  it("threads a dated reserve's ceiling and attribution through the fill cap -- the tighter of the two always wins", async () => {
    const store = await open();
    try {
      // 20 pts/h burn over the last 3 minutes (49% -> 50%), reset far away.
      store.insert(fiveHour(49, new Date(now.getTime() - 3 * 60_000).toISOString(), resetsAt, meter));
      store.insert(fiveHour(50, now.toISOString(), resetsAt, meter));
      const reserveMeta: Record<string, ReserveEntry> = {
        [meter]: { percent: 20, reason: "protect burst headroom", set_at: "2026-08-01T00:00:00.000Z" },
      };
      const commonOptions = { owner: "orchestrator", pacing: "even" as const, allowance: "fill" as const, reserves: { [meter]: 20 }, reserveMeta, durationMinutes: 60 };

      const fits = gateFor(store, [{ window: "5h", points: 5 }], meter, 0, false, now, commonOptions);
      // The 20% reserve caps this meter at 80%; projected 50 + 20 pts/h x 1h
      // = 70, leaving 10 points under the cap for the 5-point request.
      expect(fits).toMatchObject({ allowed: true, allowance_basis: "fill", cap_percent: 80 });

      const overReserve = gateFor(store, [{ window: "5h", points: 15 }], meter, 0, false, now, commonOptions);
      // 50 + 15 = 65 alone would fit comfortably under the plain 80% ceiling
      // -- this is exactly the case the fill basis exists to catch: once the
      // 20 pts/h burn is projected to the lane end (70) the 15-point request
      // crosses the cap, and the refusal still names the reserve's own
      // reason/set_at the same way the plain (non-fill) reserve refusal does.
      expect(overReserve).toMatchObject({ allowed: false, allowance_basis: "fill", cap_percent: 80 });
      expect(overReserve.reason).toContain("protect burst headroom");
      expect(overReserve.reason).toContain("set 2026-08-01");
      expect(overReserve.reason).toContain(`[${meter}:`);

      // A caller-supplied capPercent tighter than the reserve floor wins
      // instead, and carries no reserve attribution (there is none to name).
      const tighterCallerCap = gateFor(store, [{ window: "5h", points: 5 }], meter, 0, false, now, { ...commonOptions, capPercent: 65 });
      expect(tighterCallerCap).toMatchObject({ allowed: false, allowance_basis: "fill", cap_percent: 65 });
      expect(tighterCallerCap.reason).not.toContain("protect burst headroom");
    } finally { store.close(); }
  });
});

describe("gateFor/fillFor: explicit fill allowance is independent of pacing", () => {
  const meter = "claude-main:all";
  const now = new Date("2026-09-03T12:00:00Z");
  const resetsAt = "2026-09-03T16:30:00Z"; // 4.5h left

  function seedZeroBurn(store: HeadroomStore, used: number): void {
    store.insert(fiveHour(used, new Date(now.getTime() - 3 * 60_000).toISOString(), resetsAt, meter));
    store.insert(fiveHour(used, now.toISOString(), resetsAt, meter));
  }

  /** 100 pts/h over the last 3 minutes (0% -> 5%): the plain reserve-ceiling
   * check the main need loop always runs (regardless of pacing) only ever
   * sees the raw 5% currently used, so a small request against it still
   * passes under pacing "none" -- only the fill projection (which also
   * carries this burn to the lane's end) diverges from it. */
  function seedBurn(store: HeadroomStore): void {
    store.insert(fiveHour(0, new Date(now.getTime() - 3 * 60_000).toISOString(), resetsAt, meter));
    store.insert(fiveHour(5, now.toISOString(), resetsAt, meter));
  }

  it("still projects and can refuse a 5h fill request under pacing \"none\" -- the pre-fix bug let it silently fall through to \"fits\"", async () => {
    const store = await open();
    try {
      seedBurn(store);
      // Plain (pro-rata-basis) pacing "none" runs no smoothing at all: a
      // 5-point request against the raw 5% used passes the ordinary reserve
      // ceiling check on its own, with no burn projection in sight.
      const plain = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "none" });
      expect(plain.allowed).toBe(true);
      // The explicit fill basis must still run its own projection (5% used,
      // 100 pts/h over the last 3 minutes, projected to the 4.5h lane end)
      // and refuse the very same request once that projection crosses the
      // 90% reserve-derived cap -- pacing "none" only ever disables the
      // pro-rata/burst smoothing below, never this opt-in allowance.
      const fillGate = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "none", allowance: "fill" });
      expect(fillGate).toMatchObject({ allowed: false, allowance_basis: "fill", projected_percent: 100, cap_percent: 90 });
    } finally { store.close(); }
  });

  it("applies with no owner given under pacing \"none\" too -- never gated on one, same as under even pacing", async () => {
    const store = await open();
    try {
      seedBurn(store);
      const result = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { pacing: "none", allowance: "fill" });
      expect(result).toMatchObject({ allowed: false, allowance_basis: "fill" });
    } finally { store.close(); }
  });

  it("fillFor also runs the fill projection (never \"full\") under pacing \"none\"", async () => {
    const store = await open();
    try {
      seedZeroBurn(store, 50);
      const proRata = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "none" });
      if ("error" in proRata) throw new Error("expected a fill result");
      expect(proRata.allowance_basis).toBe("full"); // the default allowance is unaffected by this fix
      const fill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "none", allowance: "fill" });
      if ("error" in fill) throw new Error("expected a fill result");
      expect(fill.allowance_basis).toBe("fill");
      expect(fill.used_5h_percent).toBe(50);
    } finally { store.close(); }
  });

  it("still fails closed as UNKNOWN under pacing \"none\" when the 60-minute burn cannot be computed", async () => {
    const store = await open();
    try {
      // A single sample: leastSquaresBurnPerHour has nothing to fit a slope
      // to, so burn is null -- never silently treated as a measured zero.
      store.insert(fiveHour(1, now.toISOString(), resetsAt, meter));
      const gate = gateFor(store, [{ window: "5h", points: 5 }], meter, 10, false, now, { owner: "orchestrator", pacing: "none", allowance: "fill" });
      expect(gate).toMatchObject({ allowed: false, unknown: true });
      expect(gate.reason).toContain("burn");
      const fill = await fillFor(store, meter, 2, 10, now, { owner: "orchestrator", pacing: "none", allowance: "fill" });
      expect("error" in fill).toBe(true);
    } finally { store.close(); }
  });
});

describe("gateFor/planFor/fillFor: unscheduled-reset notices (issue #20)", () => {
  it("carries one notice on gate, plan and fill for 24 hours after an unscheduled reset on a checked meter, then none", async () => {
    const store = await open();
    try {
      // The exact live Codex incident: 88% to 0%, five days before the
      // scheduled reset, no reset credit consumed.
      store.insert(weekly(88, "2026-09-03T01:00:00Z", "2026-09-08T01:24:26Z", "codex-main:main"));
      store.insert(weekly(0, "2026-09-03T01:24:26Z", "2026-09-15T01:24:26Z", "codex-main:main"));
      store.insert(weekly(0, "2026-09-03T01:25:00Z", "2026-09-15T01:24:26Z", "codex-main:main"));
      store.insert(fiveHour(10, "2026-09-03T01:24:26Z", "2026-09-03T06:24:26Z", "codex-main:main"));
      const resetEvent = store.events("2026-09-03T00:00:00Z").find((event) => event.kind === "reset_seen");
      const expectedNotice = `unscheduled reset on codex-main:main at ${resetEvent!.created_at}; capacity appeared, re-plan`;

      const soon = new Date("2026-09-03T01:30:00Z");
      const plan = planFor(store, "codex-main:main", 10, soon);
      expect(plan.notices).toEqual([expectedNotice]);
      const gate = gateFor(store, [{ window: "5h", points: 1 }], "codex-main:main", 10, false, soon);
      expect(gate.notices).toEqual([expectedNotice]);
      const fill = await fillFor(store, "codex-main:main", 2, 10, soon);
      expect(fill.notices).toEqual([expectedNotice]);

      // 25 hours after the reset: past the flat 24h window, gone from all three.
      const later = new Date("2026-09-04T02:30:00Z");
      expect(planFor(store, "codex-main:main", 10, later, 15, {}).notices).toEqual([]);
    } finally { store.close(); }
  });

  it("carries no notice for a scheduled reset", async () => {
    const store = await open();
    try {
      store.insert(weekly(92, "2026-09-03T12:00:00Z", "2026-09-03T13:00:00Z", "claude-main:all"));
      // Polled at, not before, the 13:00 scheduled instant.
      store.insert(weekly(0, "2026-09-03T13:00:05Z", "2026-09-10T13:00:00Z", "claude-main:all"));
      store.insert(weekly(0, "2026-09-03T13:00:30Z", "2026-09-10T13:00:00Z", "claude-main:all"));
      store.insert(fiveHour(10, "2026-09-03T13:00:05Z", "2026-09-03T18:00:05Z", "claude-main:all"));
      const now = new Date("2026-09-03T13:05:00Z");
      expect(planFor(store, "claude-main:all", 10, now).notices).toEqual([]);
      expect(gateFor(store, [{ window: "5h", points: 1 }], "claude-main:all", 10, false, now).notices).toEqual([]);
      expect((await fillFor(store, "claude-main:all", 2, 10, now)).notices).toEqual([]);
    } finally { store.close(); }
  });

  it("does not carry a notice for a meter the call never touched", async () => {
    const store = await open();
    try {
      store.insert(weekly(88, "2026-09-03T01:00:00Z", "2026-09-08T01:24:26Z", "codex-main:main"));
      store.insert(weekly(0, "2026-09-03T01:24:26Z", "2026-09-15T01:24:26Z", "codex-main:main"));
      store.insert(weekly(0, "2026-09-03T01:25:00Z", "2026-09-15T01:24:26Z", "codex-main:main"));
      store.insert(weekly(20, "2026-09-03T01:24:26Z", "2026-09-10T01:24:26Z", "claude-main:all"));
      store.insert(fiveHour(10, "2026-09-03T01:24:26Z", "2026-09-03T06:24:26Z", "claude-main:all"));
      const soon = new Date("2026-09-03T01:30:00Z");
      expect(planFor(store, "claude-main:all", 10, soon).notices).toEqual([]);
    } finally { store.close(); }
  });
});

describe("gateFor: unstarted weekly window", () => {
  it("skips the plan-line check when weekly is fresh at 0% with no reset, fails closed above 0% and for fill", async () => {
    const store = await open();
    const now = new Date("2026-09-03T12:00:00Z");
    const meter = "antigravity-2:claude-gpt";
    try {
      store.insert(fiveHour(0, now.toISOString(), null as unknown as string, meter));
      store.insert(weekly(0, now.toISOString(), null as unknown as string, meter));
      const unstarted = gateFor(store, [{ window: "5h", points: 10 }], meter, 10, true, now);
      expect(unstarted.allowed).toBe(true);
      expect(unstarted.unknown).toBeUndefined();

      const fillUnstarted = gateFor(store, [{ window: "5h", points: 10 }], meter, 10, true, now, { allowance: "fill" });
      expect(fillUnstarted.allowed).toBe(false);
      expect(fillUnstarted.unknown).toBe(true);

      store.insert(weekly(1, now.toISOString(), null as unknown as string, meter));
      const usedNoReset = gateFor(store, [{ window: "5h", points: 10 }], meter, 10, true, now);
      expect(usedNoReset.allowed).toBe(false);
      expect(usedNoReset.unknown).toBe(true);
    } finally { store.close(); }
  });
});
