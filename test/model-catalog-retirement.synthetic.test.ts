/** Synthetic model catalogs and quota lanes; no account or recorded vendor data. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAgentLine } from "../src/agent-line.js";
import { antigravityLaneObservations, classifyAntigravityLanes } from "../src/antigravity-lanes.js";
import { defaultPolicy } from "../src/policy.js";
import { HeadroomStore } from "../src/store.js";

const BASE = [{ id: "synthetic-gemini", name: "Synthetic Gemini" }];
const NEW = { id: "synthetic-argon", name: "Synthetic Argon" };
const NOW = new Date("2026-10-01T12:00:00Z");
let home: string;
let store: HeadroomStore;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "headroom-synthetic-catalog-"));
  store = await HeadroomStore.open(home);
});
afterEach(async () => {
  store?.close();
  await rm(home, { recursive: true, force: true });
});

function modelEvents(kind: "model_available" | "model_retired") { return store.events("2026-01-01T00:00:00Z").filter((event) => event.kind === kind); }

it("headroom line names an unknown Antigravity weekly instead of a blank value", () => {
  const five = (meter: "gemini" | "claude-gpt") => ({ meter, minutes: 300 as const, remaining: 0.9, usageKnown: true, disabled: false, resetsAt: "2026-10-08T12:00:00Z" });
  const rows = antigravityLaneObservations(classifyAntigravityLanes({ kind: "quota_summary", buckets: [five("gemini"), five("claude-gpt")] }), "synthetic-agy", { now: NOW.toISOString(), source: "test" });
  const line = buildAgentLine(rows, defaultPolicy, ["synthetic-agy"], NOW);
  expect(line.line).toContain("synthetic-agy:gemini UNKNOWN (failed)");
  expect(line.line).not.toMatch(/Gemini wk\s*(?:·|$)/i);
});

describe("shared catalog retirement guard (synthetic)", () => {
  it.each(["codex", "claude"])("%s requires three absences, resets on reappearance and keeps addition deduplication", (vendor) => {
    store.recordModelCatalog(vendor, vendor, [...BASE, NEW], NOW);
    expect(store.recordModelCatalog(vendor, vendor, BASE).retired).toEqual([]);
    expect(store.recordModelCatalog(vendor, vendor, BASE).retired).toEqual([]);
    store.recordModelCatalog(vendor, vendor, [...BASE, NEW]);
    expect(store.recordModelCatalog(vendor, vendor, BASE).retired).toEqual([]);
    expect(store.recordModelCatalog(vendor, vendor, BASE).retired).toEqual([]);
    expect(store.recordModelCatalog(vendor, vendor, BASE).retired).toEqual([NEW.id]);
    store.recordModelCatalog(vendor, vendor, BASE);
    expect(modelEvents("model_retired")).toHaveLength(1);
    store.recordModelCatalog(vendor, vendor, [...BASE, NEW]);
    expect(modelEvents("model_available")).toEqual([]);
  });
});
