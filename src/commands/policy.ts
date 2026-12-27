import { join } from "node:path";
import { readPolicy } from "../config.js";
import { withContract } from "../json-contract.js";
import { reserveSuspendedFor } from "../orchestrator-reads.js";
import { assertSafeAncestry, headroomHome } from "../paths.js";
import { clearReserveEntry, parseUntil, setFreezeReservePct, upsertReserveEntry } from "../policy-configure.js";
import { parsePolicy, type ReserveEntry, reserveEntryExpired, reserveFor } from "../policy.js";
import { readBoundedRegularFile, safeOutputDirectory, withPolicyLock, writeExclusiveFile, writeFileAtomic } from "../security.js";
import { HeadroomStore } from "../store.js";
import { option } from "./options.js";

export const POLICY_USAGE = [
  "Usage: headroom policy show [--json]",
  '  headroom policy set reserve <meter> <percent> --reason "<text>" [--until <ISO|+7d>] [--unless banked_reset_available|reset_seen] [--json]',
  "  headroom policy clear reserve <meter> [--json]",
  '  headroom policy set freeze_reserve_pct <percent> [--reason "<text>"] [--until <ISO|+7d>] [--json]',
].join("\n");

function describeReserveEntry(entry: ReserveEntry | undefined): string {
  if (!entry) return "unset";
  const bits = [`${entry.percent}%`];
  if (entry.reason) bits.push(entry.reason);
  if (entry.set_at) bits.push(`set ${entry.set_at.slice(0, 10)}`);
  if (entry.until) bits.push(`until ${entry.until.slice(0, 10)}`);
  if (entry.unless) bits.push(`unless ${entry.unless}`);
  return bits.join(", ");
}

async function readPolicyTextOrEmpty(path: string): Promise<string> {
  try { return await readBoundedRegularFile(path); }
  catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

/** Writes a timestamped `.bak-<iso>` copy of the CURRENT on-disk policy.toml
 * before any `policy set/clear` write -- skipped only when the file did not
 * exist yet (nothing to back up). Mirrors notify-configure.ts's own
 * atomic-write/0600 pattern, plus the backup this editor additionally makes.
 * The name is only a starting point: two backups whose ISO stamp collides at
 * millisecond resolution (two `policy set` calls landing in the same
 * millisecond) each still get their own file -- writeExclusiveFile appends a
 * counter suffix on a collision instead of one silently replacing the
 * other's backup. */
async function backupPolicyFile(home: string, original: string): Promise<void> {
  if (!original) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await writeExclusiveFile(join(home, `policy.toml.bak-${stamp}`), original, 0o600);
}

// withPolicyLock (used by every policy.toml writer below, and by
// notify-configure.ts's own reread-compare-write) lives in security.js --
// it is shared, not owned by this file.

interface PolicyReserveRow {
  meter: string; percent: number; effective_percent: number; reason: string | null;
  set_at: string | null; until: string | null; unless: string | null; expired: boolean; suspended: boolean;
}

async function policyShow(argv: string[]): Promise<number> {
  if (argv.some((arg) => arg !== "--json")) throw new Error(POLICY_USAGE);
  const asJson = argv.includes("--json");
  const policy = await readPolicy();
  const now = new Date();
  const store = await HeadroomStore.open();
  let rows: PolicyReserveRow[];
  try {
    const keys = [...new Set([...Object.keys(policy.reserve), ...Object.keys(policy.reserve_meta)])].filter((key) => key !== "freeze_reserve_pct").sort();
    rows = keys.map((meter) => {
      const own = policy.reserve_meta[meter];
      const percent = own?.percent ?? reserveFor(policy.reserve, meter);
      const expired = reserveEntryExpired(own, now);
      const suspended = own?.unless !== undefined && reserveSuspendedFor(store, policy.reserve_meta, meter, policy.staleness_minutes, now);
      const effective = expired || suspended ? 0 : reserveFor(policy.reserve, meter);
      return { meter, percent, effective_percent: effective, reason: own?.reason ?? null, set_at: own?.set_at ?? null, until: own?.until ?? null, unless: own?.unless ?? null, expired, suspended };
    });
  } finally { store.close(); }
  const freezeMeta = policy.reserve_meta.freeze_reserve_pct;
  if (asJson) {
    console.log(JSON.stringify(withContract({
      freeze_reserve_pct: policy.freeze_reserve_pct,
      freeze_reserve_meta: freezeMeta ? { reason: freezeMeta.reason ?? null, set_at: freezeMeta.set_at ?? null, until: freezeMeta.until ?? null } : null,
      reserves: rows,
    })));
    return 0;
  }
  console.log(`freeze_reserve_pct = ${policy.freeze_reserve_pct}${freezeMeta ? ` (${[freezeMeta.reason, freezeMeta.set_at ? `set ${freezeMeta.set_at.slice(0, 10)}` : undefined, freezeMeta.until ? `until ${freezeMeta.until.slice(0, 10)}` : undefined].filter(Boolean).join(", ")})` : ""}`);
  if (!rows.length) { console.log("no [reserve] entries"); return 0; }
  for (const row of rows) {
    const bits: string[] = [];
    if (row.reason) bits.push(row.reason);
    if (row.set_at) bits.push(`set ${row.set_at.slice(0, 10)}`);
    if (row.until) bits.push(row.expired ? `expired ${row.until.slice(0, 10)}` : `until ${row.until.slice(0, 10)}`);
    if (row.unless) bits.push(row.suspended ? "suspended: banked reset available" : `unless ${row.unless}`);
    const status = row.expired || row.suspended ? " (not applying)" : "";
    console.log(`${row.meter} = ${row.percent}${status}${bits.length ? ` (${bits.join(", ")})` : ""}`);
  }
  return 0;
}

async function policySetReserve(argv: string[]): Promise<number> {
  const meter = argv[0];
  const percentRaw = argv[1];
  const asJson = argv.includes("--json");
  if (!meter || meter.startsWith("--") || percentRaw === undefined || percentRaw.startsWith("--")) throw new Error(POLICY_USAGE);
  const percent = Number(percentRaw);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new Error("percent must be 0 through 100");
  const reason = option(argv, "--reason");
  if (!reason) throw new Error('--reason is required (e.g. --reason "stop new Codex builds at 70% used")');
  const unlessRaw = option(argv, "--unless");
  if (unlessRaw !== undefined && unlessRaw !== "banked_reset_available" && unlessRaw !== "reset_seen") throw new Error('--unless must be "banked_reset_available" or "reset_seen"');
  const now = new Date();
  const untilRaw = option(argv, "--until");
  const until = untilRaw === undefined ? undefined : parseUntil(untilRaw, now);
  const entry: ReserveEntry = { percent, reason, set_at: now.toISOString(), ...(until !== undefined ? { until } : {}), ...(unlessRaw !== undefined ? { unless: unlessRaw as ReserveEntry["unless"] } : {}) };

  const home = headroomHome();
  const path = join(home, "policy.toml");
  await assertSafeAncestry(home);
  await safeOutputDirectory(home);
  const { before, after } = await withPolicyLock(home, async () => {
    const original = await readPolicyTextOrEmpty(path);
    const beforePolicy = parsePolicy(original);
    const beforeLine = describeReserveEntry(beforePolicy.reserve_meta[meter] ?? (meter in beforePolicy.reserve ? { percent: beforePolicy.reserve[meter] } : undefined));
    const updated = upsertReserveEntry(original, meter, entry);
    parsePolicy(updated); // validate before ever writing it

    await backupPolicyFile(home, original);
    await writeFileAtomic(path, updated, 0o600);
    return { before: beforeLine, after: describeReserveEntry(entry) };
  });
  if (asJson) console.log(JSON.stringify(withContract({ meter, before, after })));
  else console.log(`${meter}: ${before} -> ${after}`);
  return 0;
}

async function policyClearReserve(argv: string[]): Promise<number> {
  const meter = argv[0];
  const asJson = argv.includes("--json");
  if (!meter || meter.startsWith("--")) throw new Error(POLICY_USAGE);
  const home = headroomHome();
  const path = join(home, "policy.toml");
  await assertSafeAncestry(home);
  await safeOutputDirectory(home);
  const before = await withPolicyLock(home, async () => {
    const original = await readPolicyTextOrEmpty(path);
    const beforePolicy = parsePolicy(original);
    const beforeLine = describeReserveEntry(beforePolicy.reserve_meta[meter] ?? (meter in beforePolicy.reserve ? { percent: beforePolicy.reserve[meter] } : undefined));
    const updated = clearReserveEntry(original, meter);
    parsePolicy(updated);

    await backupPolicyFile(home, original);
    await writeFileAtomic(path, updated, 0o600);
    return beforeLine;
  });
  if (asJson) console.log(JSON.stringify(withContract({ meter, before, after: "cleared" })));
  else console.log(`${meter}: ${before} -> cleared`);
  return 0;
}

async function policySetFreeze(argv: string[]): Promise<number> {
  const percentRaw = argv[0];
  const asJson = argv.includes("--json");
  if (percentRaw === undefined || percentRaw.startsWith("--")) throw new Error(POLICY_USAGE);
  const percent = Number(percentRaw);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new Error("percent must be 0 through 100");
  const reason = option(argv, "--reason");
  const untilRaw = option(argv, "--until");
  const now = new Date();
  const until = untilRaw === undefined ? undefined : parseUntil(untilRaw, now);
  const meta = reason !== undefined || until !== undefined ? { ...(reason !== undefined ? { reason } : {}), set_at: now.toISOString(), ...(until !== undefined ? { until } : {}) } : undefined;

  const home = headroomHome();
  const path = join(home, "policy.toml");
  await assertSafeAncestry(home);
  await safeOutputDirectory(home);
  const { before, after } = await withPolicyLock(home, async () => {
    const original = await readPolicyTextOrEmpty(path);
    const beforePolicy = parsePolicy(original);
    const beforeLine = describeReserveEntry(beforePolicy.reserve_meta.freeze_reserve_pct ?? { percent: beforePolicy.freeze_reserve_pct });
    const updated = setFreezeReservePct(original, percent, meta);
    const afterPolicy = parsePolicy(updated);

    await backupPolicyFile(home, original);
    await writeFileAtomic(path, updated, 0o600);
    return { before: beforeLine, after: describeReserveEntry(afterPolicy.reserve_meta.freeze_reserve_pct ?? { percent: afterPolicy.freeze_reserve_pct }) };
  });
  if (asJson) console.log(JSON.stringify(withContract({ key: "freeze_reserve_pct", before, after })));
  else console.log(`freeze_reserve_pct: ${before} -> ${after}`);
  return 0;
}

export async function policyCommand(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub === "show") return policyShow(argv.slice(1));
  if (sub === "set" && argv[1] === "reserve") return policySetReserve(argv.slice(2));
  if (sub === "set" && argv[1] === "freeze_reserve_pct") return policySetFreeze(argv.slice(2));
  if (sub === "clear" && argv[1] === "reserve") return policyClearReserve(argv.slice(2));
  throw new Error(POLICY_USAGE);
}
