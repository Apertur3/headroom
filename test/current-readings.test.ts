import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disabledPrincipalNames, readCurrentReadings, selectCurrentReadings, storedReadingPrincipals } from "../src/current-readings.js";
import { HeadroomStore } from "../src/store.js";
import type { Account, Observation } from "../src/types.js";
import { useTemporary } from "./helpers/common.js";

const temporary = useTemporary();

const account = (name: string, enabled = true): Account => ({
  name,
  ...(enabled ? {} : { enabled: false }),
  vendor: "codex",
  location: `/fixture/${name}`,
  adapter: "native-ts",
});

function percentReading(principalId: string, used: number, at: Date, resetsAt: Date): Observation {
  return {
    principal_id: principalId,
    meter_id: `${principalId}:main`,
    window: { kind: "rolling", minutes: 300, enforcement: "hard" },
    quantity: { used, limit: 100, remaining: 100 - used, unit: "percent" },
    resets_at: resetsAt.toISOString(),
    observed_at: at.toISOString(),
    fetched_at: at.toISOString(),
    source: "fixture",
    truth: "official",
    freshness: "fresh",
    confidence: 1,
    adapter_version: "fixture",
    upstream_schema_version: "fixture",
  };
}

async function openTempStore(label: string): Promise<HeadroomStore> {
  const root = await mkdtemp(join(tmpdir(), `headroom-current-readings-${label}-`));
  temporary.push(root);
  return HeadroomStore.open(root);
}

describe("current-readings", () => {
  it("keeps only configured, enabled principals when onlyConfigured is true", async () => {
    const store = await openTempStore("configured");
    const now = new Date("2026-11-11T12:00:00.000Z");
    const resetsAt = new Date(now.getTime() + 3_600_000);
    try {
      store.insert(percentReading("live", 10, now, resetsAt));
      store.insert(percentReading("parked", 20, now, resetsAt));
      store.insert(percentReading("retired", 30, now, resetsAt));
      const accounts = [account("live", true), account("parked", false)];

      expect(selectCurrentReadings(store, { accounts, onlyConfigured: true }).map((row) => row.principal_id)).toEqual(["live"]);
      expect(selectCurrentReadings(store, { accounts: [], onlyConfigured: true })).toEqual([]);
      expect(selectCurrentReadings(store, { accounts, onlyConfigured: true, principal: "retired" })).toEqual([]);

      const result = readCurrentReadings(store, { accounts, onlyConfigured: true, stalenessMinutes: 15, now });
      expect(result.observations.map((row) => row.principal_id)).toEqual(["live"]);
      expect(result.disabled_principals).toEqual(["parked"]);
    } finally { store.close(); }
  });

  it("excludes only disabled principals when onlyConfigured is false", async () => {
    const store = await openTempStore("exclude-disabled");
    const now = new Date("2026-11-11T12:00:00.000Z");
    const resetsAt = new Date(now.getTime() + 3_600_000);
    try {
      store.insert(percentReading("live", 10, now, resetsAt));
      store.insert(percentReading("parked", 20, now, resetsAt));
      store.insert(percentReading("unlisted", 30, now, resetsAt));
      const accounts = [account("live", true), account("parked", false)];

      const all = readCurrentReadings(store, { accounts, onlyConfigured: false, stalenessMinutes: 15, now });
      expect(all.observations.map((row) => row.principal_id)).toEqual(["live", "unlisted"]);
      expect(all.disabled_principals).toEqual(["parked"]);

      const noRegistry = readCurrentReadings(store, { accounts: [], onlyConfigured: false, stalenessMinutes: 15, now });
      expect(noRegistry.observations.map((row) => row.principal_id)).toEqual(["live", "parked", "unlisted"]);
      expect(noRegistry.disabled_principals).toEqual([]);

      const narrowed = readCurrentReadings(store, { accounts, onlyConfigured: false, principal: "unlisted", stalenessMinutes: 15, now });
      expect(narrowed.observations.map((row) => row.principal_id)).toEqual(["unlisted"]);
      expect(narrowed.disabled_principals).toEqual([]);
      expect(disabledPrincipalNames(accounts, "parked")).toEqual(["parked"]);
    } finally { store.close(); }
  });

  it("enriches backoff reasons, served freshness, and lapsed credits on the same clock", async () => {
    const store = await openTempStore("enrichment");
    const now = new Date("2026-11-11T12:00:00.000Z");
    const staleAt = new Date(now.getTime() - 20 * 60_000);
    try {
      store.insert(percentReading("aged", 40, staleAt, new Date(now.getTime() + 3_600_000)));
      store.insert({
        principal_id: "limited",
        meter_id: "limited:main",
        window: null,
        quantity: null,
        resets_at: null,
        observed_at: now.toISOString(),
        fetched_at: now.toISOString(),
        source: "fixture",
        truth: "estimated",
        freshness: "failed",
        confidence: 0,
        adapter_version: "fixture",
        upstream_schema_version: "fixture",
        reason: "Codex usage request failed (429)",
      });
      store.recordManualCredits("aged", 1, new Date(now.getTime() - 1_000).toISOString(), false, now);

      const accounts = [account("aged", true), account("limited", true)];
      const result = readCurrentReadings(store, {
        accounts,
        onlyConfigured: true,
        stalenessMinutes: 15,
        now,
        backoffUntil: (id) => id === "limited" ? now.getTime() + 10 * 60_000 : undefined,
      });

      const aged = result.observations.find((row) => row.meter_id === "aged:main");
      expect(aged).toMatchObject({ freshness: "stale", stale: true, status_enriched_at: now.toISOString() });

      const credits = result.observations.find((row) => row.meter_id === "aged:credits");
      expect(credits).toMatchObject({ credits_lapsed: true });

      const limited = result.observations.find((row) => row.meter_id === "limited:main");
      expect(limited?.reason).toMatch(/^rate limited by the vendor \(429\); backing off until \d\d:\d\d$/);
    } finally { store.close(); }
  });

  it("includes disabled principals with stored rows in storedReadingPrincipals while keeping scope filters", async () => {
    const store = await openTempStore("plan-downgrade-principals");
    const now = new Date("2026-11-11T12:00:00.000Z");
    const resetsAt = new Date(now.getTime() + 3_600_000);
    try {
      store.insert(percentReading("live", 10, now, resetsAt));
      store.insert(percentReading("parked", 20, now, resetsAt));
      store.insert(percentReading("unlisted", 30, now, resetsAt));
      const accounts = [account("live", true), account("parked", false), account("parked-empty", false)];

      expect([...storedReadingPrincipals(store, { accounts, onlyConfigured: true })].sort()).toEqual(["live", "parked"]);
      expect([...storedReadingPrincipals(store, { accounts, onlyConfigured: true, principal: "parked" })]).toEqual(["parked"]);
      expect([...storedReadingPrincipals(store, { accounts, onlyConfigured: false })].sort()).toEqual(["live", "parked", "unlisted"]);
      expect([...storedReadingPrincipals(store, { accounts, onlyConfigured: false, principal: "parked" })]).toEqual(["parked"]);
    } finally { store.close(); }
  });
});
