import { IDLE_WINDOW_REASON, idleContradictionReason } from "./engine/observation.js";
import { observationFromRow, type StoreStatement, windowSqlMatch } from "./store-rows.js";
import type { Observation, StoredObservation } from "./types.js";

/** A vendor window change is not trusted until the next poll agrees. The
 * marker deliberately lives in daemon_state rather than memory: a daemon
 * restart in the ordinary poll interval must not turn the second reading back
 * into a first reading. */
export interface VendorWindowSuspect {
  baseline_id: number;
  suspect_id: number;
  baseline_resets_at: string | null;
  suspect_resets_at: string | null;
}

export type VendorWindowTransition =
  | { kind: "normal" }
  | { kind: "idle" }
  | { kind: "repeat" }
  | { kind: "idle-confirmed"; suspect: VendorWindowSuspect }
  | { kind: "activation" }
  | { kind: "rollover"; baseline: StoredObservation }
  | { kind: "suspect"; baseline: StoredObservation }
  | { kind: "accepted"; suspect: VendorWindowSuspect }
  | { kind: "flip"; suspect: VendorWindowSuspect };

/** What WindowGuard needs from the store that owns the database connection. */
interface WindowGuardContext {
  daemonState(key: string): string | undefined;
  prepared(sql: string): StoreStatement;
  setDaemonState(key: string, value: string): void;
}

/** Whether a new reading belongs to the window the store already knows. A vendor that flips between two windows is held until it repeats itself. */
export class WindowGuard {
  constructor(private readonly ctx: WindowGuardContext) {}

  private vendorWindowStateKey(meterId: string, minutes: number): string { return `vendor_window_suspect:${meterId}:${minutes}`; }

  vendorWindowSuspect(observation: Observation): VendorWindowSuspect | undefined {
    const minutes = observation.window?.minutes;
    if (!minutes) return undefined;
    const raw = this.ctx.daemonState(this.vendorWindowStateKey(observation.meter_id, minutes));
    if (!raw) return undefined;
    try {
      const state = JSON.parse(raw) as Partial<VendorWindowSuspect>;
      return typeof state.baseline_id === "number" && typeof state.suspect_id === "number"
        ? { baseline_id: state.baseline_id, suspect_id: state.suspect_id,
          baseline_resets_at: typeof state.baseline_resets_at === "string" ? state.baseline_resets_at : null,
          suspect_resets_at: typeof state.suspect_resets_at === "string" ? state.suspect_resets_at : null }
        : undefined;
    } catch { return undefined; }
  }

  sameReset(left: string | null, right: string | null): boolean {
    if (left === right) return true;
    const leftTime = left ? Date.parse(left) : Number.NaN;
    const rightTime = right ? Date.parse(right) : Number.NaN;
    // Some vendors serialize the same scheduled instant with a little clock
    // jitter. Identity is the scheduled window, not sub-minute formatting.
    return Number.isFinite(leftTime) && Number.isFinite(rightTime) && Math.abs(leftTime - rightTime) <= 60_000;
  }

  /** The latest trustworthy identity, scoped by the visible meter duration
   * rather than the complete window JSON. A 5h fixed and 5h rolling reading
   * are still one vendor allowance for this decision. */
  acceptedWindowBaseline(observation: Observation): StoredObservation | undefined {
    const minutes = observation.window?.minutes;
    if (!minutes) return undefined;
    const row = this.ctx.prepared(`SELECT * FROM observations WHERE meter_id = ?
      AND freshness = 'fresh' AND CAST(json_extract(window_json, '$.minutes') AS INTEGER) IS ?
      AND COALESCE(json_extract(metadata_json, '$.vendor_inconsistent'), 0) = 0
      AND COALESCE(json_extract(metadata_json, '$.vendor_window_held'), 0) = 0
      ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(observation.meter_id, minutes);
    return row ? observationFromRow(row) : undefined;
  }

  /** Codex's live endpoint makes an idle zero-use window's reset equal its
   * fetch time plus the window duration. It advances on every poll, so it is
   * not a second, contradictory fixed-window identity. The adapter alone
   * supplies this provider-specific marker; similar shapes from other sources
   * retain the normal two-poll vendor-window guard. */
  private isCodexIdleWindow(observation: Observation): boolean {
    const fetchedAt = Date.parse(observation.fetched_at);
    const resetsAt = observation.resets_at ? Date.parse(observation.resets_at) : Number.NaN;
    const minutes = observation.window?.minutes;
    return observation.source === "native:codex" && observation.metadata?.codex_idle_window === true
      && observation.freshness === "fresh" && observation.quantity?.unit === "percent" && observation.quantity.used === 0
      && typeof minutes === "number" && Number.isFinite(minutes)
      && Number.isFinite(fetchedAt) && Number.isFinite(resetsAt)
      && Math.abs(resetsAt - (fetchedAt + minutes * 60_000)) <= 90_000;
  }

  private isCodexIdleActivation(observation: Observation, baseline: StoredObservation | undefined): boolean {
    if (!baseline || !this.isCodexIdleWindow(baseline) || observation.source !== "native:codex" || observation.freshness !== "fresh" || observation.quantity?.unit !== "percent" || !(observation.quantity.used > 0)) return false;
    const minutes = observation.window?.minutes;
    const start = observation.resets_at ? Date.parse(observation.resets_at) - (minutes ?? 0) * 60_000 : Number.NaN;
    const before = Date.parse(baseline.fetched_at);
    const now = Date.parse(observation.fetched_at);
    // A real use window starts when use first appears; accept only an anchor
    // between the prior idle poll and this one (with endpoint second rounding).
    return typeof minutes === "number" && Number.isFinite(start) && Number.isFinite(before) && Number.isFinite(now)
      && start >= before - 1_000 && start <= now + 1_000;
  }

  /** Only fixed timestamps can be a durable vendor window identity. Rolling
   * windows conventionally move their reset timestamp forward on every poll,
   * so treating that ordinary movement as a flip would hold them forever. */
  vendorWindowTransition(observation: Observation): VendorWindowTransition {
    if (observation.freshness !== "fresh" || observation.window?.kind !== "fixed" || !observation.window.minutes) return { kind: "normal" };
    const state = this.vendorWindowSuspect(observation);
    const baseline = state
      ? this.observationById(state.baseline_id) ?? this.acceptedWindowBaseline(observation)
      : this.acceptedWindowBaseline(observation);
    if (this.isCodexIdleActivation(observation, baseline)) return { kind: "activation" };
    if (this.isCodexIdleWindow(observation)) {
      // The first idle reading after a real scheduled boundary is still the
      // rollover evidence and must retain that scheduled-reset event. Later
      // moving idle timestamps are ordinary updates, not candidates for a
      // new vendor identity or duplicate reset event.
      if (baseline && !this.sameReset(observation.resets_at, baseline.resets_at) && this.windowHasEnded(baseline, observation)) return { kind: "rollover", baseline };
      // A zero use reading before a nonzero baseline's reset is still an
      // unexpected capacity increase. Keep the normal two-poll guard for it;
      // only an already accepted idle reading may make a moving idle reset
      // routine before that boundary.
      if (baseline && baseline.quantity?.used !== 0 && !this.isCodexIdleWindow(baseline)) {
        // A second independently moving idle response confirms an unexpected
        // reset. Its first timestamp is the reset evidence; equality would be
        // impossible because idle timestamps intentionally drift with fetch.
        const firstIdle = state ? this.observationById(state.suspect_id) : undefined;
        if (state && firstIdle && this.isCodexIdleWindow(firstIdle)) {
          // Confirmation means a later poll, never a retry of the same row or
          // an old observation replayed out of order. Do not fall through to
          // sameReset's generic accepted path: duplicate idle timestamps are
          // equal precisely because they are not independent evidence.
          const currentAt = Date.parse(observation.fetched_at);
          const firstAt = Date.parse(firstIdle.fetched_at);
          if (currentAt > firstAt) return { kind: "idle-confirmed", suspect: state };
          // A duplicate has the same poll timestamp but a new append-only id;
          // keep it as the selected held row. Older replays must not move the
          // state backward, because the newest held row would then surface.
          if (currentAt === firstAt) return baseline ? { kind: "suspect", baseline } : { kind: "repeat" };
          return { kind: "repeat" };
        }
        // Fall through into the standard fixed-window consistency path.
      } else {
        // An earlier non-idle suspect must not survive an idle window; its
        // moving timestamp cannot confirm either identity on a later poll.
        return { kind: "idle" };
      }
    }
    // A fixed window gets a new identity at its scheduled boundary. Permit a
    // small early clock skew so its first new-period poll stays immediately
    // usable rather than looking like issue #29's pre-boundary flip-flop.
    // A missing previous reset cannot prove the old window still had time.
    if (baseline && !this.sameReset(observation.resets_at, baseline.resets_at) && this.windowHasEnded(baseline, observation)) return { kind: "rollover", baseline };
    if (state) {
      if (this.sameReset(observation.resets_at, state.suspect_resets_at) || (!observation.resets_at && !state.suspect_resets_at)) return { kind: "accepted", suspect: state }; // two reset-less polls (idle pool) confirm too; engine rows omit the field, saved state reads back null
      if (this.sameReset(observation.resets_at, state.baseline_resets_at)) return { kind: "flip", suspect: state };
      return baseline ? { kind: "suspect", baseline } : { kind: "normal" };
    }
    if (!baseline || this.sameReset(observation.resets_at, baseline.resets_at)) return { kind: "normal" };
    return { kind: "suspect", baseline };
  }

  private windowHasEnded(baseline: StoredObservation, observation: Observation): boolean {
    if (!baseline.resets_at) return true;
    const resetAt = Date.parse(baseline.resets_at);
    const fetchedAt = Date.parse(observation.fetched_at);
    return Number.isFinite(resetAt) && Number.isFinite(fetchedAt) && fetchedAt >= resetAt - 2 * 60_000;
  }

  setVendorWindowSuspect(suspect: StoredObservation, baseline: StoredObservation): void {
    const minutes = suspect.window?.minutes;
    if (!minutes) return;
    this.ctx.setDaemonState(this.vendorWindowStateKey(suspect.meter_id, minutes), JSON.stringify({
      baseline_id: baseline.id, suspect_id: suspect.id,
      baseline_resets_at: baseline.resets_at, suspect_resets_at: suspect.resets_at,
    } satisfies VendorWindowSuspect));
  }

  clearVendorWindowSuspect(observation: Observation): void {
    const minutes = observation.window?.minutes;
    if (!minutes) return;
    this.ctx.setDaemonState(this.vendorWindowStateKey(observation.meter_id, minutes), "");
  }

  observationById(id: number): StoredObservation | undefined {
    const row = this.ctx.prepared("SELECT * FROM observations WHERE id = ?").get(id);
    return row ? observationFromRow(row) : undefined;
  }

  markVendorInconsistent(id: number): void { this.ctx.prepared("UPDATE observations SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.vendor_inconsistent', json('true')) WHERE id = ?").run(id); }

  clearVendorInconsistent(id: number): void { this.ctx.prepared("UPDATE observations SET metadata_json = json_remove(COALESCE(metadata_json, '{}'), '$.vendor_inconsistent') WHERE id = ?").run(id); }

  recentVendorInconsistent(meterId: string, fetchedAt: string): boolean {
    const since = new Date(Date.parse(fetchedAt) - 6 * 3_600_000).toISOString();
    return this.ctx.prepared("SELECT 1 FROM events WHERE kind = 'vendor_inconsistent' AND meter_id = ? AND julianday(created_at) >= julianday(?) LIMIT 1").get(meterId, since) !== undefined;
  }

  /** The most recent FRESH reading for this exact meter and window, fetched
   * within the last 2 hours of this new observation's own fetch time --
   * the contradiction evidence resolveIdleContradiction() checks a
   * detectPlaceholder-flagged idle reading against. */
  private recentFreshReading(observation: Observation): StoredObservation | undefined {
    const match = windowSqlMatch(observation.window);
    const since = new Date(Date.parse(observation.fetched_at) - 2 * 3_600_000).toISOString();
    const row = this.ctx.prepared(`SELECT * FROM observations WHERE meter_id = ? AND ${match.sql}
      AND freshness = 'fresh' AND fetched_at >= ? ORDER BY fetched_at DESC, id DESC LIMIT 1`)
      .get(observation.meter_id, ...match.params, since);
    return row ? observationFromRow(row) : undefined;
  }

  /**
   * observation.ts's normalizeObservations() flags a vendor-reported idle
   * window (IDLE_WINDOW_REASON) rather than failing it, since the owner's
   * decision is to show the vendor's own numbers and annotate doubt instead
   * of guessing. The one case that doubt becomes an outright failure: this
   * store's own history, within the last 2 hours, already showed real usage
   * on this exact meter and window whose reset has not happened yet -- a
   * vendor cannot legitimately go from spending to idle without a reset in
   * between, so a reading that claims otherwise contradicts evidence Headroom
   * already trusted, not just a heuristic shape.
   */
  resolveIdleContradiction(observation: Observation): Observation {
    if (observation.freshness !== "fresh" || observation.reason !== IDLE_WINDOW_REASON) return observation;
    const evidence = this.recentFreshReading(observation);
    if (!evidence || evidence.quantity?.unit !== "percent" || !(evidence.quantity.used > 0)) return observation;
    const resetDue = evidence.resets_at ? Date.parse(evidence.resets_at) : Number.NaN;
    const now = Date.parse(observation.fetched_at);
    if (!Number.isFinite(resetDue) || !Number.isFinite(now) || resetDue <= now) return observation;
    return { ...observation, freshness: "failed", confidence: 0, reason: idleContradictionReason(evidence.quantity.used) };
  }
}
