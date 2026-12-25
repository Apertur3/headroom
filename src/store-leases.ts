import { randomUUID } from "node:crypto";
import { attributeSpend, summarizeLearnedCost, type LearnedCost } from "./cost.js";
import { LEASE_WINDOW_SPEND_SCHEMA_VERSION } from "./migrations.js";
import type { EventKind, Lease, LeaseSpendWindow, SpendRow, StoredObservation } from "./types.js";

/** How long an attributed spend row is kept before it is pruned on the next
 * write. Long enough to cover a weekly window several times over, short
 * enough that the table stays a working set rather than an archive. */
export const SPEND_LEDGER_RETENTION_DAYS = 30;

type Row = Record<string, unknown>;

export interface LeaseStoreStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Row | undefined;
  all(...params: unknown[]): Row[];
}

export interface LeaseStoreContext {
  readOnly(): boolean;
  exec(sql: string): void;
  prepared(sql: string): LeaseStoreStatement;
  schemaVersion(): number;
  freshBaseline(current: StoredObservation): StoredObservation | undefined;
  sameReset(left: string | null, right: string | null): boolean;
}

export interface SpendLedgerRow {
  id: number;
  meter_id: string;
  window_minutes: number | null;
  from_at: string;
  to_at: string;
  delta_percent: number;
  owner: string;
  share_percent: number;
  confidence: number;
}

function number(value: unknown): number | null { return typeof value === "number" ? value : value === null ? null : Number(value); }
function string(value: unknown): string | null { return typeof value === "string" ? value : null; }

function leaseFromRow(row: Row): Lease {
  return { id: String(row.id), owner: String(row.owner), meter_id: String(row.meter_id), expected_percent: number(row.expected_percent), note: displayLeaseNote(string(row.note)), action_class: string(row.action_class), started_at: String(row.started_at), expires_at: String(row.expires_at), ended_at: string(row.ended_at), ended_reason: string(row.ended_reason), spent_percent: Number(row.spent_percent ?? 0) };
}

const ATOMIC_LEASE_GROUP_PREFIX = "headroom:atomic:";

/** An atomic multi-meter admission remains compatible with the original
 * single `leased_id`: every member stores the same opaque marker in note, so
 * ending the primary id ends its siblings too. The marker stays internal to
 * the SQLite row; normal CLI/MCP Lease objects expose only the caller note. */
function atomicLeaseGroupNote(groupId: string, note: string | null): string {
  return `${ATOMIC_LEASE_GROUP_PREFIX}${groupId}|${note ?? ""}`;
}

function atomicLeaseGroup(note: string | null): string | undefined {
  if (!note?.startsWith(ATOMIC_LEASE_GROUP_PREFIX)) return undefined;
  const separator = note.indexOf("|", ATOMIC_LEASE_GROUP_PREFIX.length);
  const id = separator < 0 ? "" : note.slice(ATOMIC_LEASE_GROUP_PREFIX.length, separator);
  return /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
}

function displayLeaseNote(note: string | null): string | null {
  return atomicLeaseGroup(note) ? (note?.slice(note.indexOf("|") + 1) || null) : note;
}

export class LeaseStore {
  constructor(private readonly ctx: LeaseStoreContext) {}

  /** Complete, single-lease measurements train costs, using the whole interval's
   * upper bound when movement straddles a lease boundary. Each meter uses
   * its shortest recorded hard percent window, including zero movement when
   * fresh readings cover the whole lease. Legacy scalar totals never train. */
  learnedCost(actionClass?: string, now = new Date()): LearnedCost[] {
    const byClass = new Map<string, { spent: number[]; bounded: number }>();
    for (const lease of this.leases(undefined, false, now)) {
      if (!lease.ended_at || (lease.spend_resolution !== "resolved" && lease.spend_resolution !== "bounded") || !lease.action_class || (actionClass && lease.action_class !== actionClass)) continue;
      const samples = byClass.get(lease.action_class) ?? { spent: [], bounded: 0 };
      samples.spent.push(lease.spent_percent);
      if (lease.spend_resolution === "bounded") samples.bounded += 1;
      byClass.set(lease.action_class, samples);
    }
    return [...byClass.entries()].map(([key, samples]) => summarizeLearnedCost(key, samples.spent, samples.bounded)).filter((item): item is LearnedCost => item !== undefined).sort((a, b) => a.action_class.localeCompare(b.action_class));
  }

  /** Same evidence and window selection as learnedCost, across all classes. */
  learnedCostForMeter(meterId: string, now = new Date()): LearnedCost | undefined {
    const samples = this.leases(meterId, false, now)
      .filter((lease) => lease.ended_at && (lease.spend_resolution === "resolved" || lease.spend_resolution === "bounded"));
    return summarizeLearnedCost(meterId, samples.map((lease) => lease.spent_percent), samples.filter((lease) => lease.spend_resolution === "bounded").length);
  }

  private expireLeases(now = new Date()): void {
    if (this.ctx.readOnly()) return; // Every reader already ignores a lease past its expiry.
    const at = now.toISOString();
    const expired = this.ctx.prepared("SELECT l.* FROM leases l WHERE l.ended_at IS NULL AND l.expires_at <= ?").all(at).map(leaseFromRow);
    for (const lease of expired) {
      this.ctx.prepared("UPDATE leases SET ended_at = ?, ended_reason = 'expired' WHERE id = ? AND ended_at IS NULL").run(at, lease.id);
      this.addLeaseEvent("lease_ended", { ...lease, ended_at: at, ended_reason: "expired" });
    }
  }

  private addLeaseEvent(kind: Extract<EventKind, "lease_started" | "lease_ended">, lease: Lease): void {
    const at = lease.ended_at ?? lease.started_at;
    this.ctx.prepared("INSERT OR IGNORE INTO events (id,kind,origin,confidence,evidence_observation_ids,created_at,corrected_by,meter_id,principal_id,reason) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(`${kind}:${lease.id}:${at}`, kind, "vendor_reported", 1, "[]", at, null, lease.meter_id, null, lease.ended_reason ?? displayLeaseNote(lease.note));
  }

  /** actionClass is appended last (not inserted before `now`) so every
   * existing positional caller -- direct or through a test's fixed clock --
   * keeps working unchanged and simply gets a null action_class. */
  startLease(owner: string, meterId: string, expectedPercent: number | null, ttlMs: number, note: string | null, now = new Date(), actionClass: string | null = null): Lease {
    if (!owner.trim() || !meterId.trim()) throw new Error("owner and meter are required");
    if (expectedPercent !== null && (!Number.isFinite(expectedPercent) || expectedPercent < 0 || expectedPercent > 100)) throw new Error("expected percent must be 0 through 100");
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("ttl must be positive");
    this.expireLeases(now);
    const lease: Lease = { id: randomUUID(), owner: owner.trim(), meter_id: meterId.trim(), expected_percent: expectedPercent, note, action_class: actionClass && actionClass.trim() ? actionClass.trim() : null, started_at: now.toISOString(), expires_at: new Date(now.getTime() + ttlMs).toISOString(), ended_at: null, ended_reason: null, spent_percent: 0 };
    this.ctx.prepared("INSERT INTO leases (id,owner,meter_id,expected_percent,note,action_class,started_at,expires_at,ended_at,ended_reason,spend_version) VALUES (?,?,?,?,?,?,?,?,?,?,1)").run(lease.id, lease.owner, lease.meter_id, lease.expected_percent, lease.note, lease.action_class, lease.started_at, lease.expires_at, null, null);
    this.addLeaseEvent("lease_started", lease);
    return this.withLeaseSpend(lease, 1);
  }

  /**
   * Re-evaluate an admission decision and create every resulting meter lease
   * under one SQLite write lock. `can`/`gate` are useful advice by themselves,
   * but a separate check followed by `startLease` lets two processes both see
   * the same capacity and both reserve it. Callers must keep `evaluate`
   * synchronous and read only this store, so the whole decision observes one
   * lease set while BEGIN IMMEDIATE excludes a competing admission.
   *
   * A denied decision rolls back rather than committing incidental expiry
   * cleanup. Expired rows are still ignored by every read through their
   * expires_at predicate, and the next successful write records their normal
   * lease-ended event.
   */
  admitAndStartLeases<T extends { allowed: boolean }>(
    evaluate: () => T,
    owner: string,
    meterIds: string[] | ((decision: T) => string[]),
    expectedPercent: number | null,
    ttlMs: number,
    note: string | null,
    now = new Date(),
    actionClass: string | null = null,
  ): { decision: T; leases: Lease[] } {
    this.ctx.exec("BEGIN IMMEDIATE");
    try {
      const decision = evaluate();
      if (decision.allowed !== true) {
        this.ctx.exec("ROLLBACK");
        return { decision, leases: [] };
      }
      const selectedMeters = typeof meterIds === "function" ? meterIds(decision) : meterIds;
      const uniqueMeters = [...new Set(selectedMeters.map((meter) => meter.trim()).filter(Boolean))];
      if (!uniqueMeters.length) throw new Error("at least one meter is required");
      const groupedNote = atomicLeaseGroupNote(randomUUID(), note);
      const leases = uniqueMeters.map((meterId) => this.startLease(owner, meterId, expectedPercent, ttlMs, groupedNote, now, actionClass));
      this.ctx.exec("COMMIT");
      return { decision, leases: leases.map((lease) => ({ ...lease, note: displayLeaseNote(lease.note) })) };
    } catch (error) {
      try { this.ctx.exec("ROLLBACK"); } catch { /* The failed BEGIN/COMMIT already closed it. */ }
      throw error;
    }
  }

  endLease(id: string, owner: string, force = false, now = new Date()): Lease {
    if (!owner.trim()) throw new Error("owner is required");
    this.ctx.exec("BEGIN IMMEDIATE");
    try {
      this.expireLeases(now);
      const row = this.ctx.prepared("SELECT l.* FROM leases l WHERE l.id = ?").get(id);
      if (!row) throw new Error("lease not found");
      const lease = this.withLeaseSpend(leaseFromRow(row), Number(row.spend_version ?? 0));
      if (lease.ended_at) {
        this.ctx.exec("COMMIT");
        return { ...lease, already_ended: true };
      }
      if (owner !== lease.owner && !force) throw new Error("refusing another owner's lease; pass --force");
      const rawNote = string(row.note);
      const group = atomicLeaseGroup(rawNote);
      const members = group
        ? this.ctx.prepared("SELECT l.* FROM leases l WHERE l.note = ? AND l.owner = ? AND l.ended_at IS NULL").all(rawNote, lease.owner).map(leaseFromRow)
        : [lease];
      const at = now.toISOString();
      let returned: Lease | undefined;
      for (const member of members) {
        const ended = { ...member, ended_at: at, ended_reason: "ended" };
        this.ctx.prepared("UPDATE leases SET ended_at = ?, ended_reason = ? WHERE id = ? AND ended_at IS NULL").run(ended.ended_at, ended.ended_reason, member.id);
        this.addLeaseEvent("lease_ended", ended);
        if (member.id === id) returned = this.withLeaseSpend(ended, Number(row.spend_version ?? 0));
      }
      this.ctx.exec("COMMIT");
      return returned ?? { ...lease, ended_at: at, ended_reason: "ended" };
    } catch (error) {
      try { this.ctx.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  leases(meterId?: string, activeOnly = false, now = new Date()): Lease[] {
    this.expireLeases(now);
    return this.selectLeases(meterId, activeOnly, now);
  }

  /**
   * The same lease view as `leases()`, without its `expireLeases()` write.
   * For a read-only connection (the cached-fallback path in cli.ts/mcp.ts,
   * opened with `openReadOnly()`) that must never write: a lease past its
   * expiry but not yet marked ended is simply excluded by the same
   * `activeOnly` filter `leases()` applies right after expiring it, so the
   * two agree on which leases are usable for a decision -- only the
   * `ended_at`/`lease_ended` bookkeeping itself is deferred to the next
   * writable open, exactly like any other write a read-only caller defers.
   */
  leasesReadOnly(meterId?: string, activeOnly = false, now = new Date()): Lease[] {
    return this.selectLeases(meterId, activeOnly, now);
  }

  private selectLeases(meterId: string | undefined, activeOnly: boolean, now: Date): Lease[] {
    const filter = [meterId ? "l.meter_id = ?" : "", activeOnly ? "l.ended_at IS NULL AND l.expires_at > ?" : ""].filter(Boolean).join(" AND ");
    const params = [...(meterId ? [meterId] : []), ...(activeOnly ? [now.toISOString()] : [])];
    const windowsByMeter = new Map<string, Row[]>();
    return this.ctx.prepared(`SELECT l.* FROM leases l ${filter ? `WHERE ${filter}` : ""} ORDER BY l.started_at DESC`).all(...params)
      .map((row) => this.withLeaseSpend(leaseFromRow(row), Number(row.spend_version ?? 0), windowsByMeter));
  }

  /** Use one consistent hard window per meter, never a sum of window units.
   * Read-only connections to older schemas expose legacy uncertainty too. */
  private withLeaseSpend(lease: Lease, version: number, windowsByMeter = new Map<string, Row[]>()): Lease {
    const windows = windowsByMeter.get(lease.meter_id) ?? this.ctx.prepared(`SELECT json_extract(window_json, '$.minutes') AS minutes, MIN(json_extract(window_json, '$.kind')) AS kind FROM observations
      WHERE meter_id = ? AND json_extract(window_json, '$.enforcement') = 'hard'
      AND json_extract(window_json, '$.kind') IN ('fixed', 'rolling')
      AND json_extract(quantity_json, '$.unit') = 'percent'
      AND json_extract(window_json, '$.minutes') > 0 GROUP BY minutes ORDER BY minutes`).all(lease.meter_id);
    windowsByMeter.set(lease.meter_id, windows);
    const hasSchema = this.ctx.schemaVersion() >= LEASE_WINDOW_SPEND_SCHEMA_VERSION;
    const evidence = hasSchema ? this.ctx.prepared("SELECT s.*, json_extract(o.window_json, '$.kind') AS window_kind FROM lease_window_spend s JOIN observations o ON o.id = s.observation_id WHERE lease_id = ? ORDER BY julianday(from_at), observation_id").all(lease.id) : [];
    const start = Date.parse(lease.started_at);
    const end = Math.min(Date.parse(lease.expires_at), lease.ended_at ? Date.parse(lease.ended_at) : Infinity);
    const spendWindows: LeaseSpendWindow[] = windows.map((window) => {
      const minutes = Number(window.minutes);
      const rows = evidence.filter((row) => {
        if (Number(row.window_minutes) !== minutes || row.window_kind !== window.kind) return false;
        const from = Date.parse(String(row.from_at)), to = Date.parse(String(row.to_at));
        return row.delta_percent === null && from === to ? to >= start && from <= end : to > start && from < end;
      });
      let coveredTo = start;
      let complete = lease.ended_at !== null;
      let lower = 0;
      let upper = 0;
      let overlaps: number | null = null;
      for (const row of rows) {
        const from = Date.parse(String(row.from_at)), to = Date.parse(String(row.to_at));
        const overlappingEvidence = from < coveredTo && coveredTo > start;
        if (from > coveredTo || overlappingEvidence || row.delta_percent === null) complete = false;
        coveredTo = Math.max(coveredTo, to);
        if (row.delta_percent !== null) overlaps = Math.max(overlaps ?? 1, Number(row.overlapping_leases));
        const delta = Number(row.delta_percent ?? 0);
        upper += delta;
        if (!overlappingEvidence && from >= start && to <= end && Number(row.overlapping_leases) === 1) lower += delta;
      }
      complete &&= coveredTo >= end && rows.length > 0;
      const resolution: LeaseSpendWindow["resolution"] = version === 0 ? "legacy"
        : overlaps !== null && overlaps > 1 ? "unattributable" : !complete ? "unresolved" : lower === upper ? "resolved" : "bounded";
      return { meter_id: lease.meter_id, window_minutes: minutes, resolution,
        lower_percent: version === 0 ? 0 : lower, upper_percent: complete && version !== 0 ? upper : null, overlapping_leases: version === 0 ? null : overlaps };
    });
    const chosen = spendWindows[0];
    const exact = chosen?.resolution === "resolved";
    return { ...lease, spent_percent: chosen?.upper_percent ?? chosen?.lower_percent ?? 0,
      spend_resolution: chosen?.resolution ?? (version === 0 ? "legacy" : "unresolved"),
      spent_percent_bound: exact ? "exact" : chosen?.upper_percent !== null && chosen?.upper_percent !== undefined ? "upper" : "lower",
      spend_window_minutes: chosen?.window_minutes ?? null, spend_windows: spendWindows };
  }

  attributeLeaseSpend(current: StoredObservation): void {
    const window = current.window;
    if (!window?.minutes || window.enforcement !== "hard" || !["fixed", "rolling"].includes(window.kind) || current.quantity?.unit !== "percent") return;
    const previous = this.ctx.freshBaseline(current);
    if (!previous || previous.quantity?.unit !== "percent") return;
    const from = Date.parse(previous.observed_at), to = Date.parse(current.observed_at);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    const delta = current.quantity.used - previous.quantity.used;
    if (to === from && delta === 0 && this.ctx.sameReset(previous.resets_at, current.resets_at)) return;
    // Reset crossings, held readings and decreases do not bound consumption.
    const invalid = [previous, current].some((o) => o.metadata?.vendor_inconsistent || o.metadata?.vendor_window_held)
      || !this.ctx.sameReset(previous.resets_at, current.resets_at)
      || (previous.resets_at !== null && Date.parse(previous.resets_at) <= to)
      || !Number.isFinite(delta) || delta < 0 || to <= from;
    const fromAt = new Date(Math.min(from, to)).toISOString();
    const toAt = new Date(Math.max(from, to)).toISOString();
    const leases = this.ctx.prepared(`SELECT * FROM leases WHERE meter_id = ?
      AND julianday(started_at) <= julianday(?)
      AND julianday(MIN(expires_at, COALESCE(ended_at, expires_at))) >= julianday(?)`).all(current.meter_id, toAt, fromAt)
      .filter((lease) => from === to || (Date.parse(String(lease.started_at)) < Math.max(from, to) && Math.min(Date.parse(String(lease.expires_at)), Date.parse(String(lease.ended_at ?? lease.expires_at))) > Math.min(from, to)));
    for (const lease of leases) this.ctx.prepared(`INSERT OR IGNORE INTO lease_window_spend
      (lease_id,meter_id,window_minutes,observation_id,from_at,to_at,delta_percent,overlapping_leases) VALUES (?,?,?,?,?,?,?,?)`)
      .run(lease.id, current.meter_id, window.minutes, current.id, fromAt, toAt, invalid ? null : delta, leases.length);
  }

  /**
   * Books one poll's movement on a hard percent window into `spend_ledger`,
   * attributed to whoever held a lease on that meter while it happened.
   *
   * The delta is measured against the previous FRESH reading of the same
   * meter and window (freshBaseline), not the immediately previous row, so a
   * failed or stale poll in between does not silently drop a window's real
   * movement. A drop is never negative spend: a window whose used percent
   * falls has reset (or had a free reset applied), and the movement across
   * that boundary is not attributable to anyone, so nothing is written at
   * all until the next pair of readings both sit on the same side of it.
   *
   * Unlike lease_spend -- which exists to learn what an action class costs,
   * and so only ever records against a lease -- this ledger is a complete
   * account of the meter itself: a delta nobody had leased still lands, under
   * the `unattributed` owner, so the per-owner shares and the meter's own
   * total can be compared instead of quietly disagreeing.
   */
  recordSpendLedger(current: StoredObservation): void {
    const window = current.window;
    if (!window || !window.minutes || window.enforcement !== "hard" || window.kind === "state" || window.kind === "count") return;
    if (current.quantity?.unit !== "percent") return;
    const baseline = this.ctx.freshBaseline(current);
    if (!baseline || baseline.quantity?.unit !== "percent") return;
    const delta = current.quantity.used - baseline.quantity.used;
    if (!Number.isFinite(delta) || delta <= 0) return;
    const at = new Date(current.fetched_at);
    const owners = this.leases(current.meter_id, true, at)
      .filter((lease) => lease.started_at <= current.fetched_at && lease.expires_at > baseline.fetched_at)
      .map((lease) => ({ owner: lease.owner, expect: lease.expected_percent }));
    for (const share of attributeSpend(delta, owners)) {
      this.ctx.prepared("INSERT INTO spend_ledger (meter_id,window_minutes,from_at,to_at,delta_percent,owner,share_percent,confidence) VALUES (?,?,?,?,?,?,?,?)")
        .run(current.meter_id, window.minutes, baseline.fetched_at, current.fetched_at, delta, share.owner, share.share_percent, share.confidence);
    }
    this.pruneSpendLedger(at);
  }

  /** Bounded history: the ledger answers "who spent what recently", never
   * "who spent what ever", so a row older than the retention is dropped on
   * every write rather than accumulating for the life of the database.
   * julianday() rather than a string range, since fetched_at is not
   * guaranteed to carry milliseconds (see eventEvidenceFor). */
  private pruneSpendLedger(now: Date): void {
    const cutoff = new Date(now.getTime() - SPEND_LEDGER_RETENTION_DAYS * 86_400_000).toISOString();
    this.ctx.prepared("DELETE FROM spend_ledger WHERE julianday(to_at) < julianday(?)").run(cutoff);
  }

  /**
   * Per-owner attributed spend, grouped by meter and window, newest activity
   * first. `confidence` is the share-weighted mean of the underlying rows'
   * own confidence, so a total dominated by well-attributed deltas is not
   * dragged down by one tiny ambiguous one.
   */
  spendByOwner(options: { meter?: string; owner?: string; since?: string } = {}): SpendRow[] {
    const filters = ["1 = 1"];
    const params: unknown[] = [];
    if (options.meter) { filters.push("meter_id = ?"); params.push(options.meter); }
    if (options.owner) { filters.push("owner = ?"); params.push(options.owner); }
    if (options.since) { filters.push("julianday(to_at) >= julianday(?)"); params.push(options.since); }
    const rows = this.ctx.prepared(`SELECT meter_id, window_minutes, owner,
      SUM(share_percent) AS attributed_percent, SUM(share_percent * confidence) AS weighted_confidence,
      COUNT(*) AS samples, MIN(from_at) AS from_at, MAX(to_at) AS to_at
      FROM spend_ledger WHERE ${filters.join(" AND ")}
      GROUP BY meter_id, window_minutes, owner
      ORDER BY MAX(to_at) DESC, meter_id ASC, window_minutes ASC, SUM(share_percent) DESC`).all(...params);
    return rows.map((row) => {
      const attributed = Number(row.attributed_percent ?? 0);
      return {
        meter_id: String(row.meter_id), window_minutes: number(row.window_minutes), owner: String(row.owner),
        attributed_percent: attributed,
        confidence: attributed > 0 ? Number(row.weighted_confidence ?? 0) / attributed : 0,
        samples: Number(row.samples ?? 0), from_at: String(row.from_at), to_at: String(row.to_at),
      };
    });
  }

  /**
   * Raw spend_ledger rows for `headroom export`'s spend kind: one row per
   * booked movement, not grouped by owner the way spendByOwner() is, so
   * export can hand back every movement's own from_at/to_at/delta_percent
   * instead of a pre-aggregated total. since/until are compared against
   * to_at (the timestamp each row's movement completed at), matching
   * spendByOwner's own convention; spend_ledger has no principal_id column,
   * so export applies no principal filter here.
   */
  spendLedgerRows(options: { since?: string; until?: string; meter?: string } = {}): SpendLedgerRow[] {
    const filters = ["1 = 1"];
    const params: unknown[] = [];
    if (options.meter) { filters.push("meter_id = ?"); params.push(options.meter); }
    if (options.since) { filters.push("julianday(to_at) >= julianday(?)"); params.push(options.since); }
    if (options.until) { filters.push("julianday(to_at) <= julianday(?)"); params.push(options.until); }
    return this.ctx.prepared(`SELECT id, meter_id, window_minutes, from_at, to_at, delta_percent, owner, share_percent, confidence
      FROM spend_ledger WHERE ${filters.join(" AND ")} ORDER BY to_at ASC, id ASC`).all(...params)
      .map((row) => ({
        id: Number(row.id), meter_id: String(row.meter_id), window_minutes: number(row.window_minutes),
        from_at: String(row.from_at), to_at: String(row.to_at), delta_percent: Number(row.delta_percent),
        owner: String(row.owner), share_percent: Number(row.share_percent), confidence: Number(row.confidence),
      }));
  }
}
