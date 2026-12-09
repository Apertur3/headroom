import { chmod, copyFile, link, mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loggedSpend, observeApiCredit } from "../src/adapters/api-credit.js";
import { buildAgentLine } from "../src/agent-line.js";
import { defaultPolicy } from "../src/policy.js";
import { formatMeters } from "../src/status-view.js";
import { readBoundedRegularFile } from "../src/security.js";
import { HeadroomStore } from "../src/store.js";
import type { ProviderAccount } from "../src/types.js";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

// Synthetic: a $200 grant read at 10:00 UTC, expiring 1 Jan 2027, with one dated row before the reading.
const LOG = ["time\tstep\tcost_usd", "2026-12-07 09:00:00\tbefore\t5.00", "2026-12-07 12:30:00\tone\t0.0019", "2026-12-07 12:45:00\ttwo\t10.50", ""].join("\n");

async function setup(grant: Record<string, unknown>, log?: string): Promise<{ account: ProviderAccount; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "api-credit-"));
  temporary.push(dir);
  if (log !== undefined) await writeFile(join(dir, "costs.tsv"), log);
  await writeFile(join(dir, "grant.json"), JSON.stringify({ balance_usd: 199.99, as_of: "2026-12-07T10:00:00Z", expires: "2027-01-01T18:36:00Z", grant_usd: 200, spend_logs: [{ name: "main", path: join(dir, "costs.tsv") }], ...grant }));
  return { account: { name: "anthropic-api", vendor: "anthropic-api", location: join(dir, "grant.json"), adapter: "native-ts" }, dir };
}

describe("api credit adapter", () => {
  it("is the reading minus logged spend after it, and ignores rows before the reading", async () => {
    // The log is local time, so only the row dates relative to the reading matter on any machine zone.
    const { account } = await setup({ as_of: new Date(Date.parse("2026-12-07T12:00:00") - 1).toISOString() }, LOG);
    const [row] = await observeApiCredit(account, new Date("2026-12-10T00:00:00Z"));
    expect(row).toMatchObject({ meter_id: "anthropic-api:usd", freshness: "fresh", resets_at: "2027-01-01T18:36:00.000Z", quantity: { limit: 200, remaining: 189.49, unit: "usd" } });
    expect(row!.quantity!.used).toBeCloseTo(10.51, 2);
  });

  it("with no log configured counts no spend, and never goes below zero", async () => {
    const { account } = await setup({ balance_usd: 1, spend_logs: undefined });
    expect((await observeApiCredit(account))[0]!.quantity!.remaining).toBe(1);
    const spent = await setup({ balance_usd: 1, as_of: "2000-01-01T00:00:00Z" }, LOG);
    expect((await observeApiCredit(spent.account))[0]!.quantity!.remaining).toBe(0);
  });

  it("fails closed, with a fixed reason, when the log is gone or a row cannot be read", async () => {
    const gone = await setup({}); // spend_log is set but the file was never written
    expect((await observeApiCredit(gone.account))[0]).toMatchObject({ freshness: "failed", quantity: null, reason: "spend log main not found" });
    const bad = await setup({ as_of: "2000-01-01T00:00:00Z" }, "time\tcost_usd\n2026-12-07 12:30:00\t75oops\n");
    expect((await observeApiCredit(bad.account))[0]).toMatchObject({ freshness: "failed", reason: "spend log row 2 has no readable time or cost_usd" });
    const noColumns = await setup({}, "a\tb\n1\t2\n");
    expect((await observeApiCredit(noColumns.account))[0]).toMatchObject({ freshness: "failed" });
    expect(() => loggedSpend("time\n", 0)).toThrow(/cost_usd/);
  });

  it("sums two logs against a shared grant and shows the split; an optional log that does not exist yet counts nothing", async () => {
    const { account, dir } = await setup({ as_of: "2000-01-01T00:00:00Z", spend_logs: undefined });
    await writeFile(join(dir, "a.tsv"), "time\tcost_usd\n2026-12-07 12:00:00\t10.50\n");
    await writeFile(join(dir, "b.tsv"), "time\tcost_usd\n2026-12-07 12:10:00\t4.25\n");
    const set = async (logs: unknown[]) => writeFile(account.location, JSON.stringify({ balance_usd: 200, as_of: "2000-01-01T00:00:00Z", expires: "2027-01-01T18:36:00Z", spend_logs: logs }));
    await set([{ name: "scribe", path: join(dir, "a.tsv"), share_usd: 100 }, { name: "modinus", path: join(dir, "b.tsv"), share_usd: 100 }]);
    const [row] = await observeApiCredit(account, new Date("2026-12-10T00:00:00Z"));
    expect(row!.quantity!.remaining).toBe(185.25);
    expect(formatMeters([row!], defaultPolicy, undefined, undefined, undefined, new Date("2026-12-10T00:00:00Z")).join("\n")).toContain("up to $185.25 credit left (expires Jan 1); spent: scribe $10.50 of $100, modinus $4.25 of $100");
    await set([{ name: "scribe", path: join(dir, "a.tsv"), share_usd: 100 }, { name: "modinus", path: join(dir, "missing.tsv"), share_usd: 100, optional: true }]);
    expect((await observeApiCredit(account))[0]!.quantity!.remaining).toBe(189.5);
    await set([{ name: "scribe", path: join(dir, "a.tsv") }, { name: "modinus", path: join(dir, "missing.tsv") }]);
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "spend log modinus not found" });
    await writeFile(join(dir, "b.tsv"), "time\tcost_usd\nnot a time\t1\n");
    await set([{ name: "scribe", path: join(dir, "a.tsv") }, { name: "modinus", path: join(dir, "b.tsv"), optional: true }]);
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "spend log row 2 has no readable time or cost_usd" });
  });

  it("rejects the old single spend_log, a repeated file and a repeated name; keeps a one-log breakdown and fractional shares", async () => {
    const { account, dir } = await setup({ spend_logs: undefined });
    const set = async (extra: Record<string, unknown>) => writeFile(account.location, JSON.stringify({ balance_usd: 200, as_of: "2000-01-01T00:00:00Z", expires: "2027-01-01T18:36:00Z", ...extra }));
    await writeFile(join(dir, "a.tsv"), "time\tcost_usd\n2026-12-07 12:00:00\t10.50\n");
    await set({ spend_log: join(dir, "a.tsv") });
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "spend_log was replaced by spend_logs: a list of {name, path}" });
    await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv") }, { name: "b", path: join(dir, "a.tsv") }] });
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "each spend log needs its own file" });
    await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv") }, { name: "b", path: `${dir}/./a.tsv` }] }); // the same file spelled another way
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "each spend log needs its own file" });
    if (process.platform !== "win32") { // Windows folds "missing/.." away before looking, so the path is not absent there
      // An optional log whose folder is absent (an unmounted drive) fails: it must not read as zero spend.
      await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv") }, { name: "b", path: `${dir}/missing/../a.tsv`, optional: true }] });
      expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "optional spend log b must be on the same drive as the balance file" });
    }
    await link(join(dir, "a.tsv"), join(dir, "hard.tsv")); // a hard link is the same file under another name
    await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv") }, { name: "b", path: join(dir, "hard.tsv") }] });
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "each spend log needs its own file" });
    if (process.platform !== "win32") { // an optional log on another drive could be an unmounted drive's empty mount point
      await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv") }, { name: "b", path: "/dev/costs.tsv", optional: true }] });
      expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "optional spend log b must be on the same drive as the balance file" });
    }
    if (process.platform === "darwin") { // the default macOS volume ignores case, so two spellings are one file
      await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv") }, { name: "b", path: join(dir, "A.TSV") }] });
      expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "each spend log needs its own file" });
    }
    await writeFile(join(dir, "b.tsv"), "time\tcost_usd\n2026-12-07 12:10:00\t4.25\n");
    await set({ spend_logs: [{ name: "API: Batch", path: join(dir, "a.tsv") }, { name: "API/ Batch", path: join(dir, "b.tsv") }] }); // names that clean to the same text are fine
    expect((await observeApiCredit(account))[0]!.quantity!.remaining).toBe(185.25);
    await set({ spend_logs: [{ name: "a", path: join(dir, "a.tsv"), share_usd: 99.5 }] });
    const [one] = await observeApiCredit(account, new Date("2026-12-10T00:00:00Z"));
    expect(one!.metadata!.spend_split).toEqual([{ name: "a", spent_usd: 10.5, share_usd: 99.5 }]);
    expect(formatMeters([one!], defaultPolicy, undefined, undefined, undefined, new Date("2026-12-10T00:00:00Z")).join("\n")).toContain("spent: a $10.50 of $99.5");
  });

  it.skipIf(process.platform === "win32")("reads a spend log from a group-writable folder (an external drive) only when the log says shared_folder; never a balance file from one", async () => {
    const { account, dir } = await setup({ spend_logs: undefined });
    const shared = join(dir, "shared");
    await mkdir(shared);
    await chmod(shared, 0o775);
    await writeFile(join(shared, "log.tsv"), "time\tcost_usd\n2026-12-07 12:00:00\t10.50\n");
    const set = async (log: Record<string, unknown>) => writeFile(account.location, JSON.stringify({ balance_usd: 200, as_of: "2000-01-01T00:00:00Z", expires: "2027-01-01T18:36:00Z", spend_logs: [{ name: "drive", path: join(shared, "log.tsv"), ...log }] }));
    await set({});
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: 'spend log drive is not a plain readable file in a safe folder (a log on an external drive needs "shared_folder": true)' });
    await set({ shared_folder: true });
    expect((await observeApiCredit(account))[0]!.quantity!.remaining).toBe(189.5);
    await copyFile(account.location, join(shared, "grant.json"));
    expect((await observeApiCredit({ ...account, location: join(shared, "grant.json") }))[0]).toMatchObject({ freshness: "failed", reason: "balance file is not a plain readable file in a safe folder" });
  });

  it("gives up after its deadline instead of holding up the poll", async () => {
    const { account } = await setup({});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let release: () => void = () => {};
      const stuck = () => new Promise<never[]>((resolve) => { release = () => resolve([]); }); // a read that never returns until released
      const first = observeApiCredit(account, new Date(), 5, stuck);
      await vi.advanceTimersByTimeAsync(5);
      expect((await first)[0]).toMatchObject({ freshness: "failed", reason: "API credit files took too long to read (is the drive mounted?)" });
      // The stuck read is still running, so no later poll stacks a second one behind it: it would hold another fs worker thread.
      let started = 0;
      const counting = () => { started += 1; return stuck(); };
      expect((await observeApiCredit(account, new Date(), 5, counting))[0]).toMatchObject({ freshness: "failed", reason: expect.stringContaining("still running") });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect((await observeApiCredit(account, new Date(), 5, counting))[0]).toMatchObject({ reason: expect.stringContaining("still running") });
      expect(started).toBe(0);
      // Stuck drives never hold more than two reads in total, even across accounts, so fs workers stay free.
      const other = (name: string) => ({ ...account, name });
      const releases: (() => void)[] = [];
      const hang = () => new Promise<never[]>((resolve) => { releases.push(() => resolve([])); });
      const second = observeApiCredit(other("two"), new Date(), 5, hang);
      const third = observeApiCredit(other("three"), new Date(), 5, hang);
      await vi.advanceTimersByTimeAsync(5);
      await second;
      expect((await third)[0]).toMatchObject({ reason: expect.stringContaining("still running") });
      expect(releases.length).toBe(1);
      releases.forEach((done) => done());
      release();
      await vi.advanceTimersByTimeAsync(0);
    } finally { vi.useRealTimers(); }
    expect((await observeApiCredit(account))[0]).toMatchObject({ freshness: "failed", reason: "spend log main not found" }); // reads normally again
  });

  it("reads a whole file even when the filesystem returns it in pieces", async () => {
    const { dir } = await setup({});
    const file = join(dir, "pieces.tsv");
    await writeFile(file, "time\tcost_usd\n2026-12-07 12:00:00\t10.50\n");
    const probe = await open(file);
    const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> };
    await probe.close();
    const real = proto.read;
    vi.spyOn(proto, "read").mockImplementation(function (this: unknown, buffer: unknown, offset: unknown, length: unknown, position: unknown) { return real.call(this, buffer, offset, Math.min(Number(length), 4), position); });
    expect(await readBoundedRegularFile(file, 4096)).toBe("time\tcost_usd\n2026-12-07 12:00:00\t10.50\n");
    vi.restoreAllMocks();
  });

  it("refuses a symlinked file, an impossible date and file text in the reason", async () => {
    const { account, dir } = await setup({}, LOG);
    await symlink(join(dir, "grant.json"), join(dir, "link.json"));
    expect((await observeApiCredit({ ...account, location: join(dir, "link.json") }))[0]).toMatchObject({ freshness: "failed", reason: "balance file is not a plain readable file in a safe folder" });
    expect((await observeApiCredit((await setup({ expires: "2027-02-30T00:00:00Z" }, LOG)).account))[0]!.reason).toBe("expires must be a real date: YYYY-MM-DD or an ISO instant");
    await writeFile(join(dir, "secret.json"), "sentinel_opaque_demo");
    const leaked = (await observeApiCredit({ ...account, location: join(dir, "secret.json") }))[0]!;
    expect(leaked.reason).toBe("balance file is not valid JSON");
  });

  it("refuses a log time it cannot read, instead of skipping its dollars", () => {
    const since = Date.parse("2026-12-07T00:00:00Z");
    expect(() => loggedSpend("time\tcost_usd\n0\t75\n", since)).toThrow(/row 2/);
    expect(() => loggedSpend("time\tcost_usd\n2026-02-30 12:00:00\t75\n", since)).toThrow(/row 2/);
    expect(() => loggedSpend("time\tcost_usd\n2026-12-07 12:00\t75\n", since)).toThrow(/row 2/);
  });

  it("counts a charge in the repeated hour of a clock change", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "Europe/Amsterdam";
    try {
      // 2026-10-25 02:15 happens twice; the second one is 01:15Z. The reading at 01:00Z precedes it.
      expect(loggedSpend("time\tcost_usd\n2026-10-25 02:15:00\t75\n", Date.parse("2026-10-25T01:00:00Z"))).toBe(75);
      expect(loggedSpend("time\tcost_usd\n2026-10-25 01:15:00\t75\n", Date.parse("2026-10-25T01:00:00Z"))).toBe(0);
      // A half-hour clock change (Lord Howe) repeats 01:30-02:00; the later 01:45 is 15:15Z.
      process.env.TZ = "Australia/Lord_Howe";
      expect(loggedSpend("time\tcost_usd\n2026-04-05 01:45:00\t75\n", Date.parse("2026-04-04T15:10:00Z"))).toBe(75);
      expect(loggedSpend("time\tcost_usd\n2026-04-05 01:45:00\t75\n", Date.parse("2026-04-04T15:20:00Z"))).toBe(0);
      expect(loggedSpend("time\tcost_usd\n2026-04-05 01:10:00\t75\n", Date.parse("2026-04-04T15:20:00Z"))).toBe(0);
    } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
  });

  it("shows an upper bound while valid and expired after the date, in the status table", async () => {
    const { account } = await setup({ spend_logs: undefined });
    const rows = await observeApiCredit(account, new Date("2026-12-10T00:00:00Z"));
    expect(formatMeters(rows, defaultPolicy, undefined, undefined, undefined, new Date("2026-12-10T00:00:00Z")).join("\n")).toContain("up to $199.99 credit left (expires Jan 1)");
    expect(formatMeters(rows, defaultPolicy, undefined, undefined, undefined, new Date("2027-01-02T00:00:00Z")).join("\n")).toContain("$199.99 credit expired Jan 1");
  });

  it("flags the hook line only within 5 days of expiry with more than $50 left, and keeps it when the line is full", async () => {
    const { account } = await setup({ spend_logs: undefined });
    const line = async (now: string, extra: Parameters<typeof buildAgentLine>[0] = []) => {
      const at = new Date(now);
      return buildAgentLine([...extra, ...await observeApiCredit(account, at)], defaultPolicy, [], at).line;
    };
    expect(await line("2026-12-10T00:00:00Z")).not.toContain("credit expires");
    expect(await line("2026-12-28T00:00:00Z")).toContain("anthropic-api up to $199 credit expires Jan 1 (in 5d)");
    expect(await line("2027-01-02T00:00:00Z")).not.toContain("credit expires");
    const crowded = Array.from({ length: 6 }, (_, index) => ({ principal_id: `crowded-${index}`, meter_id: `crowded-${index}:main`, window: { kind: "fixed" as const, minutes: 10_080, enforcement: "hard" as const }, quantity: { used: 95, limit: 100, remaining: 5, unit: "percent" as const }, resets_at: "2026-12-31T00:00:00Z", observed_at: "2026-12-28T00:00:00Z", fetched_at: "2026-12-28T00:00:00Z", source: "native:test", truth: "official" as const, freshness: "fresh" as const, confidence: 1, adapter_version: "t", upstream_schema_version: "t" }));
    expect(await line("2026-12-28T00:00:00Z", crowded)).toContain("anthropic-api up to $199 credit expires");
    const low = await setup({ balance_usd: 40 });
    expect(buildAgentLine(await observeApiCredit(low.account, new Date("2026-12-28T00:00:00Z")), defaultPolicy, [], new Date("2026-12-28T00:00:00Z")).line).not.toContain("credit expires");
  });

  it("names the grant that expires first when several would fill the line", async () => {
    const at = new Date("2026-12-28T00:00:00Z");
    const grant = async (expires: string, name: string) => (await observeApiCredit({ ...(await setup({ spend_logs: undefined, expires })).account, name }, at))[0]!;
    const rows = [await grant("2026-12-31T00:00:00Z", "grant-late"), await grant("2026-12-28T05:00:00Z", "grant-soon")];
    expect(buildAgentLine(rows, defaultPolicy, [], at).line.indexOf("grant-soon")).toBeLessThan(buildAgentLine(rows, defaultPolicy, [], at).line.indexOf("grant-late"));
  });

  it("is not overwritten by credits commands: its meter is not the banked-reset meter", async () => {
    const root = await mkdtemp(join(tmpdir(), "api-credit-clear-"));
    temporary.push(root);
    const store = await HeadroomStore.open(join(root, ".headroom"));
    try {
      const { account } = await setup({ spend_logs: undefined });
      store.insertPoll(await observeApiCredit(account, new Date("2026-12-07T20:00:00Z")));
      store.clearManualCredits("anthropic-api", new Date("2026-12-07T20:01:00Z"));
      expect(store.latestPerWindow("anthropic-api:usd")).toHaveLength(1);
    } finally { store.close(); }
  });

  it("never becomes a banked reset: no events, not in the credits list, and a later failure never serves the old balance", async () => {
    const root = await mkdtemp(join(tmpdir(), "api-credit-store-"));
    temporary.push(root);
    const store = await HeadroomStore.open(join(root, ".headroom"));
    try {
      const { account, dir } = await setup({ balance_usd: 190, as_of: "2000-01-01T00:00:00Z" }, "time\tcost_usd\n");
      store.insertPoll(await observeApiCredit(account, new Date("2026-12-07T20:00:00Z")));
      await writeFile(join(dir, "costs.tsv"), "time\tcost_usd\n2026-12-07 20:30:00\t10.50\n");
      store.insertPoll(await observeApiCredit(account, new Date("2026-12-07T21:00:00Z")));
      expect(store.events("2000-01-01T00:00:00Z").filter((event) => ["free_reset_used", "free_reset_granted", "credits_changed"].includes(event.kind))).toEqual([]);
      expect(store.credits()).toEqual([]);
      await writeFile(join(dir, "grant.json"), "{}");
      store.insertPoll(await observeApiCredit(account, new Date("2026-12-07T22:00:00Z")));
      // A broken file must never keep serving the last good balance as current. (The store hides a count meter
      // whose newest poll failed rather than showing a failed row; doctor and the daemon's source failures say why.)
      expect(store.latestPerWindow("anthropic-api:usd").filter((row) => row.freshness === "fresh")).toEqual([]);
    } finally { store.close(); }
  });
});
