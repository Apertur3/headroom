/**
 * One fixture per row of the Antigravity root-cause history (2026-09-29).
 * Each recorded or synthetic `observe --record` answer runs through the shared
 * lane classifier, and asserts every lane's state, that no "placeholder"
 * appears anywhere, and that one bad lane leaves the other lanes fresh.
 *
 * History rows without a payload of their own (09-12 packaging, 09-23 orphan
 * agy, 09-27 leaked PTYs) are process and packaging faults, not lane states.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityLaneObservations, classifyAntigravityLanes, type AntigravityLaneState } from "../src/antigravity-lanes.js";
import { findStaleLanes } from "../src/canary.js";
import { gateFor } from "../src/orchestrator-reads.js";
import { canConsume, defaultPolicy, freshnessGate, isAcceptedLaneReading, paceDecision } from "../src/policy.js";
import { formatMeters } from "../src/status-view.js";
import { HeadroomStore } from "../src/store.js";
import type { Account, Observation, ProviderAccount } from "../src/types.js";
import { ENGINE_ERROR_TEXT, loadRecord, payloadFromRecord, type RecordPrincipal } from "./helpers/antigravity-fixtures.js";

const PRINCIPAL = "agy";
const ACCOUNT: ProviderAccount = { name: PRINCIPAL, vendor: "antigravity", location: "agy", adapter: "native-ts" };
const NOW = "2026-09-29T20:20:00Z";
type LaneKey = "gemini 5h" | "gemini weekly" | "claude-gpt 5h" | "claude-gpt weekly";
type Expected = Record<LaneKey, AntigravityLaneState>;

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function principalFrom(name: string): Promise<RecordPrincipal> {
  const file = await loadRecord(name);
  expect(file.principals).toHaveLength(1);
  return file.principals[0];
}

function laneRow(rows: Observation[], lane: LaneKey): Observation | undefined {
  const [meter, window] = lane.split(" ");
  return rows.find((row) => row.meter_id === `${PRINCIPAL}:${meter}` && row.window?.minutes === (window === "5h" ? 300 : 10_080));
}

function statesOf(classification: ReturnType<typeof classifyAntigravityLanes>): Expected {
  return Object.fromEntries(classification.lanes.map((lane) => [`${lane.meter} ${lane.minutes === 300 ? "5h" : "weekly"}`, lane.state])) as Expected;
}

/** Every lane row matches its state's observation shape, fresh lanes carry a
 * real number, and nothing anywhere says "placeholder". */
function expectLaneRows(rows: Observation[], expected: Expected): void {
  for (const [lane, state] of Object.entries(expected) as [LaneKey, AntigravityLaneState][]) {
    const row = laneRow(rows, lane);
    expect(row, lane).toBeDefined();
    if (state === "fresh") expect(row, lane).toMatchObject({ freshness: "fresh", quantity: { unit: "percent" } });
    else if (state === "blocked_by_weekly") expect(row, lane).toMatchObject({ freshness: "failed", quantity: null, metadata: { lane_state: "blocked_by_weekly" } });
    else if (state === "missing" && lane.endsWith("5h")) expect(row, lane).toMatchObject({ freshness: "not_enforced", quantity: null, reason: "vendor sent no 5h bucket in this response" });
    else expect(row, lane).toMatchObject({ freshness: "failed", quantity: null });
  }
  expect(JSON.stringify(rows)).not.toMatch(/placeholder/i);
}

function read(record: RecordPrincipal): { rows: Observation[]; states: Expected } {
  const classification = classifyAntigravityLanes(payloadFromRecord(record));
  return { rows: antigravityLaneObservations(classification, PRINCIPAL, { now: NOW, source: "test" }), states: statesOf(classification) };
}

describe("09-29 weekly exhausted (recorded live fixture)", () => {
  const expected: Expected = { "gemini 5h": "blocked_by_weekly", "gemini weekly": "fresh", "claude-gpt 5h": "fresh", "claude-gpt weekly": "fresh" };

  it("classifies the disabled gemini 5h bucket as blocked by the weekly, the other lanes fresh, with no invented number", async () => {
    const { rows, states } = read(await principalFrom("2026-09-29-weekly-exhausted.json"));
    expect(states).toEqual(expected);
    expect(rows).toHaveLength(4);
    expectLaneRows(rows, expected);
    expect(laneRow(rows, "gemini 5h")).toMatchObject({ reason: "blocked: weekly exhausted until 2026-09-30T20:21:49Z", resets_at: null, metadata: { blocked_until: "2026-09-30T20:21:49Z" } });
    expect(laneRow(rows, "gemini weekly")?.quantity).toMatchObject({ used: 100, remaining: 0 });
  });

  it("status names the block instead of a generic UNKNOWN, the canary accepts it, and gates fail closed for that lane only", async () => {
    const record = await principalFrom("2026-09-29-weekly-exhausted.json");
    const { rows } = read(record);
    const root = await mkdtemp(join(tmpdir(), "headroom-agy-blocked-"));
    temporary.push(root);
    const store = await HeadroomStore.open(join(root, ".headroom"));
    try {
      // Hourly polls for seven hours, all answering the same way.
      for (let hour = 0; hour <= 7; hour += 1) {
        const at = new Date(Date.parse(NOW) + hour * 3_600_000).toISOString();
        store.insertPoll(rows.map((row) => ({ ...row, observed_at: at, fetched_at: at })));
      }
      const now = new Date(Date.parse(NOW) + 7 * 3_600_000 + 60_000);
      const gemini5h = store.latestPerWindow(`${PRINCIPAL}:gemini`).find((row) => row.window?.minutes === 300)!;
      expect(gemini5h).toMatchObject({ freshness: "failed", metadata: { lane_state: "blocked_by_weekly" } });

      expect(paceDecision(gemini5h, defaultPolicy, now)).toEqual({ state: "UNKNOWN", reason: "blocked: weekly exhausted until 2026-09-30T20:21:49Z" });
      expect(formatMeters([gemini5h], defaultPolicy, new Map(), new Map(), new Map(), now).join("\n")).toContain("5h blocked until 2026-09-30T20:21:49Z (weekly exhausted)");

      expect(isAcceptedLaneReading(gemini5h)).toBe(true);
      const accounts: Account[] = [ACCOUNT];
      expect(findStaleLanes(store, accounts, 6, now)).toEqual([]);

      expect(freshnessGate(gemini5h, 15, now)).toEqual({ ok: false, reason: "blocked: weekly exhausted until 2026-09-30T20:21:49Z", blocked: true });
      const gate = gateFor(store, [{ window: "5h", points: 1 }], `${PRINCIPAL}:gemini`, 0, false, now);
      expect(gate.allowed).toBe(false);
      expect(gate.unknown).toBeUndefined();
      expect(gate.reason).toContain("5h blocked: weekly exhausted until 2026-09-30T20:21:49Z");
      expect(gateFor(store, [{ window: "5h", points: 1 }], `${PRINCIPAL}:claude-gpt`, 0, false, now).allowed).toBe(true);

      const latest = new Map([[`${PRINCIPAL}:gemini`, store.latestPerWindow(`${PRINCIPAL}:gemini`)]]);
      const can = canConsume([`${PRINCIPAL}:gemini`], latest, defaultPolicy, false, now);
      expect(can).toMatchObject({ allowed: false, state: "FREEZE" });
    } finally { store.close(); }
  });
});

describe("09-22 idle 5h bucket missing, issue #55 (synthetic)", () => {
  const expected: Expected = { "gemini 5h": "missing", "gemini weekly": "fresh", "claude-gpt 5h": "fresh", "claude-gpt weekly": "fresh" };

  it("reads the idle lane as not enforced and keeps the others fresh", async () => {
    const { rows, states } = read(await principalFrom("2026-09-22-idle-5h-missing.synthetic.json"));
    expect(states).toEqual(expected);
    expectLaneRows(rows, expected);
  });
});

describe("09-23 to 09-28 weekly lanes not in the answer (synthetic)", () => {
  const expected: Expected = { "gemini 5h": "fresh", "gemini weekly": "missing", "claude-gpt 5h": "fresh", "claude-gpt weekly": "missing" };

  it("fails the weekly lanes and keeps the 5h lanes fresh", async () => {
    const { rows, states } = read(await principalFrom("2026-09-23-weekly-loading.synthetic.json"));
    expect(states).toEqual(expected);
    expectLaneRows(rows, expected);
    expect(laneRow(rows, "gemini weekly")?.reason).toBe("vendor returned no quota bucket for this window");
  });
});

describe("09-23 to 09-28 whole-meter error (synthetic)", () => {
  const expected: Expected = { "gemini 5h": "error", "gemini weekly": "error", "claude-gpt 5h": "error", "claude-gpt weekly": "error" };

  it("keeps the source's own error text on every lane", async () => {
    const { rows, states } = read(await principalFrom("2026-09-25-whole-meter-error.synthetic.json"));
    expect(states).toEqual(expected);
    expectLaneRows(rows, expected);
    expect(rows.every((row) => row.reason === ENGINE_ERROR_TEXT.timed_out)).toBe(true);
  });
});

describe("partial read: gemini 5h absent, weekly without usage (review finding)", () => {
  const HOUR = 3_600_000;
  const bucket = (meter: "gemini" | "claude-gpt", minutes: 300 | 10_080, usage: boolean) => ({
    meter, minutes, remaining: usage ? 0.9 : null, usageKnown: usage, disabled: null, resetsAt: usage ? "2026-10-01T00:00:00Z" : null,
  });
  const rowsAt = (hour: number, geminiWeeklyUsage: boolean): Observation[] => {
    const at = new Date(Date.parse(NOW) + hour * HOUR).toISOString();
    const payload = { kind: "quota_summary" as const, buckets: [bucket("gemini", 10_080, geminiWeeklyUsage), bucket("claude-gpt", 300, true), bucket("claude-gpt", 10_080, true)] };
    return antigravityLaneObservations(classifyAntigravityLanes(payload), PRINCIPAL, { now: at, source: "test" });
  };

  const retiredWeeklies = (store: HeadroomStore, meter: string) =>
    store.history(meter, "1970-01-01T00:00:00Z").filter((row) => row.window?.minutes === 10_080 && row.metadata?.retired);

  it("keeps the failed weekly lane, refuses can and gate, and lets the canary see it go stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "headroom-agy-partial-"));
    temporary.push(root);
    const store = await HeadroomStore.open(join(root, ".headroom"));
    try {
      for (let hour = 0; hour <= 7; hour += 1) store.insertPoll(rowsAt(hour, false));
      const now = new Date(Date.parse(NOW) + 7 * HOUR + 60_000);
      const meter = `${PRINCIPAL}:gemini`;
      expect(retiredWeeklies(store, meter)).toEqual([]);

      const can = canConsume([meter], new Map([[meter, store.latestPerWindow(meter)]]), defaultPolicy, false, now);
      expect(can.allowed).toBe(false);
      expect(gateFor(store, [{ window: "5h", points: 1 }], meter, 0, true, now).allowed).toBe(false);
      expect(gateFor(store, [{ window: "wk", points: 1 }], meter, 0, false, now).allowed).toBe(false);

      expect(findStaleLanes(store, [ACCOUNT], 6, now).map((lane) => `${lane.meter}:${lane.window_minutes}`)).toContain(`${meter}:10080`);
    } finally { store.close(); }
  });

  it("only retires a lane the poll never mentioned", async () => {
    const root = await mkdtemp(join(tmpdir(), "headroom-agy-retire-"));
    temporary.push(root);
    const store = await HeadroomStore.open(join(root, ".headroom"));
    try {
      const meter = `${PRINCIPAL}:gemini`;
      store.insertPoll(rowsAt(0, true));
      store.insertPoll(rowsAt(2, true).filter((row) => !(row.meter_id === meter && row.window?.minutes === 10_080)));
      expect(retiredWeeklies(store, meter)).toHaveLength(1);
    } finally { store.close(); }
  });
});

describe("weekly resets while the 5h bucket keeps failing (review finding)", () => {
  const HOUR = 3_600_000;
  const meter = `${PRINCIPAL}:gemini`;

  it("shows the newer ordinary failure, not the older blocked row, and keeps the gate unknown", async () => {
    const record = await principalFrom("2026-09-29-weekly-exhausted.json");
    const { rows: blocked } = read(record);
    const at = new Date(Date.parse(NOW) + HOUR).toISOString();
    // Weekly is back to fresh capacity; the 5h bucket still has no usage.
    const bucket = (name: "gemini" | "claude-gpt", minutes: 300 | 10_080, usage: boolean) => ({
      meter: name, minutes, remaining: usage ? 0.9 : null, usageKnown: usage, disabled: null, resetsAt: usage ? "2026-10-08T00:00:00Z" : null,
    });
    const payload = { kind: "quota_summary" as const, buckets: [bucket("gemini", 300, false), bucket("gemini", 10_080, true), bucket("claude-gpt", 300, true), bucket("claude-gpt", 10_080, true)] };
    const newer = antigravityLaneObservations(classifyAntigravityLanes(payload), PRINCIPAL, { now: at, source: "test" });
    const root = await mkdtemp(join(tmpdir(), "headroom-agy-newer-failure-"));
    temporary.push(root);
    const store = await HeadroomStore.open(join(root, ".headroom"));
    try {
      store.insertPoll(blocked.map((row) => ({ ...row, observed_at: NOW, fetched_at: NOW })));
      store.insertPoll(newer);
      const now = new Date(Date.parse(at) + 60_000);
      const five = store.latestPerWindow(meter).find((row) => row.window?.minutes === 300)!;
      expect(five.freshness).toBe("failed");
      expect(five.metadata?.lane_state).not.toBe("blocked_by_weekly");
      expect(five.fetched_at).toBe(at);
      expect(paceDecision(five, defaultPolicy, now).state).toBe("UNKNOWN");
      expect(paceDecision(five, defaultPolicy, now).reason).not.toContain("weekly exhausted");
      const can = canConsume([meter], new Map([[meter, store.latestPerWindow(meter)]]), defaultPolicy, false, now);
      expect(can.allowed).toBe(false);
      expect(can.state).not.toBe("FREEZE");
      const gate = gateFor(store, [{ window: "5h", points: 1 }], meter, 0, false, now);
      expect(gate).toMatchObject({ allowed: false, unknown: true });
    } finally { store.close(); }
  });
});
