/** latestPerWindow() reuses its slow unfiltered read until the observations change. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HeadroomStore } from "../src/store.js";
import type { Observation } from "../src/types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

const reading = (used: number, at: string): Observation => ({
  principal_id: "claude-main", meter_id: "claude-main:all", window: { kind: "rolling", minutes: 300, enforcement: "hard" },
  quantity: { used, limit: 100, remaining: 100 - used, unit: "percent" }, resets_at: null, observed_at: at, fetched_at: at,
  source: "fixture", truth: "official", freshness: "fresh", confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture",
});

it("sees a new reading at once and hands out copies", async () => {
  const root = await mkdtemp(join(tmpdir(), "headroom-latest-")); roots.push(root);
  const store = await HeadroomStore.open(join(root, ".headroom"));
  try {
    store.insert(reading(10, "2026-11-11T10:00:00.000Z"));
    expect(store.latestPerWindow()[0].quantity?.used).toBe(10);
    store.latestPerWindow()[0].quantity!.used = 99; // a caller mutating its copy
    expect(store.latestPerWindow()[0].quantity?.used).toBe(10);
    store.insert(reading(20, "2026-11-11T10:05:00.000Z"));
    expect(store.latestPerWindow()[0].quantity?.used).toBe(20);
  } finally { store.close(); }
});

it("drops an empty stale placeholder once the meter has a newer reading, and keeps it until then", async () => {
  const root = await mkdtemp(join(tmpdir(), "headroom-placeholder-")); roots.push(root);
  const store = await HeadroomStore.open(join(root, ".headroom"));
  try {
    const old = reading(10, "2026-11-11T10:00:00.000Z");
    store.insertPoll([{ ...old, window: null, quantity: null, freshness: "stale", reason: "claude_probe is off" }]);
    expect(store.latestPerWindow().map((row) => row.freshness)).toEqual(["stale"]);
    store.insertPoll([{ ...old, quantity: null, freshness: "not_enforced", fetched_at: "2026-11-11T10:05:00.000Z" }]);
    expect(store.latestPerWindow().map((row) => row.freshness)).toEqual(["not_enforced"]);
  } finally { store.close(); }
});

it("seeks window candidates, previous readings and burn samples in the poll queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "headroom-plan-")); roots.push(root);
  const store = await HeadroomStore.open(join(root, ".headroom"));
  try {
    const item = reading(10, "2026-11-11T10:00:00.000Z");
    store.insert({ ...item, window: null, quantity: null, freshness: "failed" });
    store.insertPoll([item]);
    store.latestPerWindow();
    store.latestPerWindow(item.meter_id);
    store.burnRateFor([item], new Date(item.fetched_at));
    expect(store.laneLastAccepted().map(lane => lane.window_minutes)).toEqual([300]);
    store.hasReportedWindow(item.meter_id, 10080);
    // Explain the actual cached SQL so a change to the poll path exercises the test.
    const plans = (pattern: RegExp) => {
      const statements = [...store["statements"].keys()].filter(sql => pattern.test(sql));
      expect(statements.length).toBeGreaterThan(0);
      return statements.map(sql => store["db"].prepare("EXPLAIN QUERY PLAN " + sql).all()
        .map(row => row.detail).join("\n"));
    };
    const latest = plans(/ROW_NUMBER\(\)/);
    expect(latest).toHaveLength(2);
    for (const plan of latest) {
      expect(plan).toContain("SEARCH observations USING INDEX observations_window");
      expect(plan).toContain("SEARCH peer USING INDEX observations_peer");
      expect(plan).toContain("SEARCH retired USING INDEX observations_retired");
      expect(plan).not.toContain("SCAN observations");
    }
    for (const plan of plans(/FROM observations .*ORDER BY id DESC LIMIT 1/)) {
      expect(plan).toContain("SEARCH observations USING INDEX");
      expect(plan).not.toContain("TEMP B-TREE");
    }
    expect(plans(/AS INTEGER\) >= \? LIMIT 1/)[0]).toContain("observations_reported");
    expect(plans(/julianday\(fetched_at\) >=/)[0]).toContain("USING INDEX observations_burn");
    const lanes = plans(/WITH RECURSIVE lanes/)[0];
    expect(lanes).toContain("SEARCH observations USING INDEX observations_lanes");
    expect(lanes).not.toContain("SCAN observations");
    expect(plans(/AS window_minutes, fetched_at AS at/)[0]).toContain("SEARCH observations USING INDEX observations_retired");
  } finally { store.close(); }
});
