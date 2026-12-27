import { randomUUID } from "node:crypto";
import { parseJson, type StoreStatement } from "./store-rows.js";
import type { EventKind, HeadroomEvent, Observation, StoredObservation } from "./types.js";

export interface PlanDowngrade {
  principal: string;
  from: string;
  to: string;
  since: string;
  acknowledged: boolean;
}

/** What LimitStore needs from the store that owns the database connection. */
interface LimitStoreContext {
  addEvent(kind: EventKind, origin: HeadroomEvent["origin"], confidence: number, evidence: number[], current: StoredObservation, reason?: string | null, lastSeenAt?: string | null, createdAt?: string, metadata?: HeadroomEvent["metadata"]): void;
  daemonState(key: string): string | undefined;
  insert(observation: Observation): StoredObservation;
  latestPerWindow(meterId?: string): StoredObservation[];
  prepared(sql: string): StoreStatement;
  readOnly(): boolean;
  setDaemonState(key: string, value: string): void;
}

/** What blocks a dispatch regardless of the numbers: a reported limit, or an unacknowledged plan downgrade. */
export class LimitStore {
  constructor(private readonly ctx: LimitStoreContext) {}

  /** Upgrade old `{ until: null }` exhausted markers in place. The original
   * report implementation treated those as permanent, so do this at open
   * time as well as for newly created reports: status immediately shows the
   * expiry, even before any caller happens to run a dispatch check. */
  normalizeExhaustedReportExpiry(now = new Date()): void {
    const rows = this.ctx.prepared("SELECT key, value FROM daemon_state WHERE key LIKE 'exhausted:%'").all();
    for (const row of rows) {
      const meterId = String(row.key).slice("exhausted:".length);
      let state: { active?: boolean; until?: string | null; note?: string | null; report_id?: string; binding_window_minutes?: number };
      try { state = JSON.parse(String(row.value)) as typeof state; } catch { continue; }
      if (state.active === false || (state.until && Number.isFinite(Date.parse(state.until)))) continue;
      const binding = this.ctx.latestPerWindow(meterId)
        .filter((item) => item.window?.minutes && item.quantity?.unit === "percent")
        .sort((left, right) => left.window!.minutes! - right.window!.minutes!)[0];
      const expiresAt = binding?.resets_at && Number.isFinite(Date.parse(binding.resets_at))
        ? new Date(binding.resets_at).toISOString()
        : new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
      this.ctx.prepared("UPDATE observations SET resets_at = ? WHERE meter_id = ? AND json_extract(metadata_json, '$.exhausted') = 1 AND COALESCE(json_extract(metadata_json, '$.exhausted_ignored'), 0) = 0")
        .run(expiresAt, meterId);
      this.ctx.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ ...state, active: true, until: expiresAt, binding_window_minutes: state.binding_window_minutes ?? binding?.window?.minutes }));
    }
  }

  reportExhausted(meterId: string, until: string | null, note: string | null, now = new Date()): void {
    const rows = this.ctx.latestPerWindow(meterId).filter((row) => row.window?.minutes && row.quantity?.unit === "percent");
    if (!rows.length) throw new Error(`no reported percent window for ${meterId}`);
    const requestedReset = until && Number.isFinite(Date.parse(until)) ? new Date(until).toISOString() : null;
    // A report is bound to the vendor window which owns its reset. When the
    // vendor message did not include one, bind to the shortest real window:
    // that is the first allowance a dispatch can actually exhaust.
    const ordered = [...rows].sort((a, b) => a.window!.minutes! - b.window!.minutes!);
    const binding = requestedReset
      ? ordered.find((row) => row.resets_at && new Date(row.resets_at).toISOString() === requestedReset) ?? ordered[0]!
      : ordered[0]!;
    const bindingReset = binding.resets_at && Number.isFinite(Date.parse(binding.resets_at)) ? new Date(binding.resets_at).toISOString() : null;
    // A missing reset must not turn a mistaken report into a permanent
    // refusal. Preserve the vendor's binding reset when we have it; otherwise
    // make the report explicitly expire in 24 hours.
    const expiresAt = requestedReset ?? bindingReset ?? new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
    const reportId = randomUUID();
    for (const row of rows) {
      const { id: _id, ...observation } = row;
      const current = this.ctx.insert({ ...observation, quantity: { ...row.quantity!, used: 100, remaining: 0 }, resets_at: expiresAt, observed_at: now.toISOString(), fetched_at: now.toISOString(), freshness: "fresh", confidence: 0.9, reason: "vendor reports the limit reached", metadata: { ...row.metadata, exhausted: true, exhausted_report_id: reportId } });
      this.ctx.addEvent("exhausted_reported", "inferred", 0.9, [current.id], current, note ?? "vendor reports the limit reached", null, undefined, { resets_at: current.resets_at ?? undefined });
    }
    this.ctx.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ active: true, until: expiresAt, note, report_id: reportId, binding_window_minutes: binding.window!.minutes }));
  }

  /** Explicitly clear an exhausted report. Its synthetic observations remain
   * auditable, but are excluded from all current reads so a manual recovery
   * genuinely reopens dispatch rather than leaving a false 100% window. */
  recoverExhausted(meterId: string, note: string | null, now = new Date()): boolean {
    const state = this.exhaustedState(meterId);
    if (!state || state.active === false) return false;
    const current = this.ctx.latestPerWindow(meterId).find((row) => row.metadata?.exhausted && !row.metadata.exhausted_ignored);
    this.ignoreExhaustedRows(meterId, state.report_id);
    this.ctx.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ ...state, active: false, cleared_at: now.toISOString(), cleared_note: note }));
    if (current) this.ctx.addEvent("exhausted_cleared", "inferred", 1, [current.id], current, note ?? "exhausted report cleared by operator", null, now.toISOString());
    return true;
  }

  private exhaustedState(meterId: string): { active?: boolean; until?: string | null; note?: string | null; report_id?: string; binding_window_minutes?: number } | undefined {
    const raw = this.ctx.daemonState(`exhausted:${meterId}`);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as { active?: boolean; until?: string | null; note?: string | null; report_id?: string; binding_window_minutes?: number }; }
    catch { return undefined; }
  }

  private ignoreExhaustedRows(meterId: string, reportId?: string): void {
    const rows = this.ctx.prepared("SELECT id, metadata_json FROM observations WHERE meter_id = ? AND json_extract(metadata_json, '$.exhausted') = 1").all(meterId);
    for (const row of rows) {
      const metadata = parseJson<Observation["metadata"]>(row.metadata_json, undefined);
      // Legacy reports had no id. They are safe to clear as a group because a
      // meter can only have one active exhausted marker at a time.
      if (reportId && metadata?.exhausted_report_id && metadata.exhausted_report_id !== reportId) continue;
      this.ctx.prepared("UPDATE observations SET metadata_json = ? WHERE id = ?").run(JSON.stringify({ ...metadata, exhausted_ignored: true }), row.id);
    }
  }

  clearExhaustedFromVendor(current: StoredObservation): void {
    const state = this.exhaustedState(current.meter_id);
    if (!state || state.active === false || current.freshness !== "fresh" || current.quantity?.unit !== "percent" || !(current.quantity.used < 100)) return;
    if (state.binding_window_minutes !== current.window?.minutes || !state.until || !current.resets_at) return;
    const reportedReset = Date.parse(state.until);
    const vendorReset = Date.parse(current.resets_at);
    if (!Number.isFinite(reportedReset) || !Number.isFinite(vendorReset) || reportedReset === vendorReset) return;
    this.ignoreExhaustedRows(current.meter_id, state.report_id);
    this.ctx.setDaemonState(`exhausted:${current.meter_id}`, JSON.stringify({ ...state, active: false, cleared_at: current.fetched_at, cleared_by: "vendor" }));
    this.ctx.addEvent("exhausted_cleared", "vendor_reported", 1, [current.id], current, "fresh vendor reading superseded exhausted report", null, current.fetched_at);
  }

  dispatchBlockForMeter(meterId: string, now = new Date()): string | undefined {
    const state = this.exhaustedState(meterId);
    if (!state) return this.ctx.daemonState(`exhausted:${meterId}`) ? "vendor reports the limit reached" : undefined;
    if (state.active === false) return undefined;
    const until = state.until ? Date.parse(state.until) : Number.NaN;
    if (Number.isFinite(until) && until <= now.getTime()) {
      if (this.ctx.readOnly()) return undefined; // Clearing the marker waits for the next writable open.
      this.ignoreExhaustedRows(meterId, state.report_id);
      this.ctx.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ ...state, active: false, expired_at: now.toISOString() }));
      return undefined;
    }
    return `vendor reports the limit reached${state.until ? `; resets ${state.until}` : ""}`;
  }

  dispatchBlockForPrincipal(principal: string): string | undefined {
    const downgrade = this.planDowngrade(principal);
    if (!downgrade) return undefined;
    return downgrade.acknowledged ? undefined : `plan downgraded to ${downgrade.to}; dispatches are refused until you run: headroom ack plan ${principal}`;
  }

  acknowledgePlan(principal: string): void {
    const raw = this.ctx.daemonState(`plan_drop:${principal}`);
    if (!raw) return;
    try {
      const state = JSON.parse(raw) as Record<string, unknown>;
      this.ctx.setDaemonState(`plan_drop:${principal}`, JSON.stringify({ ...state, acknowledged: true }));
    } catch { /* A malformed legacy marker remains safely blocking. */ }
  }

  planDowngrade(principal: string): PlanDowngrade | undefined {
    const state = this.planDropState(principal);
    if (!state || state.active === false || typeof state.from !== "string" || typeof state.to !== "string" || typeof state.at !== "string") return undefined;
    return { principal, from: state.from, to: state.to, since: state.at, acknowledged: state.acknowledged === true };
  }

  planDropState(principal: string): { from?: string; to?: string; at?: string; acknowledged?: boolean; active?: boolean; restored_at?: string } | undefined {
    const raw = this.ctx.daemonState(`plan_drop:${principal}`);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as { from?: string; to?: string; at?: string; acknowledged?: boolean; active?: boolean; restored_at?: string }; }
    catch { return undefined; }
  }

  planDowngrades(principals?: Iterable<string>): PlanDowngrade[] {
    const allowed = principals ? new Set(principals) : undefined;
    return this.ctx.prepared("SELECT key FROM daemon_state WHERE key LIKE 'plan_drop:%'").all().flatMap((row) => {
      const principal = String(row.key).slice("plan_drop:".length);
      const downgrade = this.planDowngrade(principal);
      return downgrade && (!allowed || allowed.has(principal)) ? [downgrade] : [];
    }).sort((a, b) => a.principal.localeCompare(b.principal));
  }
}
