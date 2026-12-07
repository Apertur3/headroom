import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loggedSpend, observeApiCredit } from "../src/adapters/api-credit.js";
import { buildAgentLine } from "../src/agent-line.js";
import { defaultPolicy } from "../src/policy.js";
import { formatMeters } from "../src/status-view.js";
import type { ProviderAccount } from "../src/types.js";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

// Synthetic: a $200 grant read at 10:00 UTC, expiring 1 Jan 2027, with one dated row before the reading.
const LOG = ["time\tstep\tcost_usd", "2026-12-07 09:00:00\tbefore\t5.00", "2026-12-07 12:30:00\tone\t0.0019", "2026-12-07 12:45:00\ttwo\t10.50", "garbage\tx\tnope", ""].join("\n");

async function setup(grant: Record<string, unknown>, log?: string): Promise<ProviderAccount> {
  const dir = await mkdtemp(join(tmpdir(), "api-credit-"));
  temporary.push(dir);
  if (log !== undefined) await writeFile(join(dir, "costs.tsv"), log);
  await writeFile(join(dir, "grant.json"), JSON.stringify({ balance_usd: 199.99, as_of: "2026-12-07T10:00:00Z", expires: "2027-01-01T18:36:00Z", grant_usd: 200, spend_log: join(dir, "costs.tsv"), ...grant }));
  return { name: "anthropic-api", vendor: "anthropic-api", location: join(dir, "grant.json"), adapter: "native-ts" };
}

describe("api credit adapter", () => {
  it("is the reading minus logged spend after it, and ignores rows before the reading and bad rows", async () => {
    // The log is local time, so only the row dates relative to the reading matter on any machine zone.
    const account = await setup({ as_of: new Date(Date.parse("2026-12-07T12:00:00") - 1).toISOString() }, LOG);
    const [row] = await observeApiCredit(account, new Date("2026-12-10T00:00:00Z"));
    expect(row).toMatchObject({ meter_id: "anthropic-api:credits", freshness: "fresh", resets_at: "2027-01-01T18:36:00.000Z", metadata: { currency: "USD" }, quantity: { limit: 200, remaining: 189.49, unit: "credits" } });
    expect(row!.quantity!.used).toBeCloseTo(10.51, 2);
  });

  it("counts no spend when the log is missing, and never goes below zero", async () => {
    const account = await setup({ balance_usd: 1 });
    expect((await observeApiCredit(account))[0]!.quantity!.remaining).toBe(1);
    const spent = await setup({ balance_usd: 1, as_of: "2000-01-01T00:00:00Z" }, LOG);
    expect((await observeApiCredit(spent))[0]!.quantity!.remaining).toBe(0);
  });

  it("fails closed on a bad file or log instead of reporting a balance", async () => {
    const bad = await setup({ expires: "not a date" });
    expect((await observeApiCredit(bad))[0]).toMatchObject({ freshness: "failed", quantity: null });
    const noColumns = await setup({}, "a\tb\n1\t2\n");
    expect((await observeApiCredit(noColumns))[0]).toMatchObject({ freshness: "failed" });
    expect(() => loggedSpend("time\n", 0)).toThrow(/cost_usd/);
  });

  it("shows an upper bound while valid and expired after the date", async () => {
    const account = await setup({});
    const rows = await observeApiCredit(account, new Date("2026-12-10T00:00:00Z"));
    expect(formatMeters(rows, defaultPolicy, undefined, undefined, undefined, new Date("2026-12-10T00:00:00Z")).join("\n")).toContain("up to $199.99 credit left (expires Jan 1)");
    expect(formatMeters(rows, defaultPolicy, undefined, undefined, undefined, new Date("2027-01-02T00:00:00Z")).join("\n")).toContain("$199.99 credit expired Jan 1");
  });

  it("flags the hook line only within 5 days of expiry with more than $50 left", async () => {
    const account = await setup({});
    const line = async (now: string) => {
      const at = new Date(now);
      return buildAgentLine(await observeApiCredit(account, at), defaultPolicy, [], at).line;
    };
    expect(await line("2026-12-10T00:00:00Z")).not.toContain("credit expires");
    expect(await line("2026-12-28T00:00:00Z")).toContain("anthropic-api up to $199 credit expires Jan 1 (in 5d)");
    expect(await line("2027-01-02T00:00:00Z")).not.toContain("credit expires");
    const low = await setup({ balance_usd: 40 });
    expect(buildAgentLine(await observeApiCredit(low, new Date("2026-12-28T00:00:00Z")), defaultPolicy, [], new Date("2026-12-28T00:00:00Z")).line).not.toContain("credit expires");
  });
});
