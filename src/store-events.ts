import { isInferredFailureReason } from "./engine/observation.js";
import type { BurnInfo } from "./pace.js";
import { defaultPolicy, paceDecision } from "./policy.js";
import type { PlanDowngrade } from "./store-limits.js";
import { isUsageReset } from "./store-resets.js";
import { observationFromRow, type Row, type StoreStatement, windowSqlMatch } from "./store-rows.js";
import type { EventKind, HeadroomEvent, Observation, StoredObservation } from "./types.js";

/** What EventDetector needs from the store that owns the database connection. */
interface EventDetectorContext {
  addEvent(kind: EventKind, origin: HeadroomEvent["origin"], confidence: number, evidence: number[], current: StoredObservation, reason?: string | null, lastSeenAt?: string | null, createdAt?: string, metadata?: HeadroomEvent["metadata"]): void;
  burnRateFor(observations: Array<Pick<Observation, "meter_id" | "window">>, now?: Date, lookbackMinutes?: number): Map<string, BurnInfo>;
  latestPerWindow(meterId?: string): StoredObservation[];
  planDowngrade(principal: string): PlanDowngrade | undefined;
  planDropState(principal: string): { from?: string; to?: string; at?: string; acknowledged?: boolean; active?: boolean; restored_at?: string } | undefined;
  prepared(sql: string): StoreStatement;
  setDaemonState(key: string, value: string): void;
}

/** Turns the difference between two readings into events: resets, free resets, failures, plan changes and projected stalls. */
export class EventDetector {
  constructor(private readonly ctx: EventDetectorContext) {}

  previous(observation: Observation): StoredObservation | undefined {
    const match = windowSqlMatch(observation.window);
    const row = this.ctx.prepared(`SELECT * FROM observations WHERE meter_id = ? AND ${match.sql} ORDER BY id DESC LIMIT 1`)
      .get(observation.meter_id, ...match.params);
    return row ? observationFromRow(row) : undefined;
  }

  private addSourceFailedEvent(evidence: number[], current: StoredObservation): void {
    const inferred = isInferredFailureReason(current.reason);
    this.ctx.addEvent("source_failed", inferred ? "inferred" : "vendor_reported", inferred ? 0.8 : 1, evidence, current, inferred ? current.reason : null, current.fetched_at);
  }

  /** The still-open source_failed event for this meter and window, or
   * undefined if the last event for that (meter, window) pair was a recovery
   * (or there has never been a failure). Scoped by the evidence observations'
   * own window rather than the events table (which has no window column) so
   * a failed 5h window and a failed weekly window never collapse into, or
   * silently close, each other's event. */
  private openFailureForWindow(meterId: string, window: Observation["window"]): Row | undefined {
    const match = windowSqlMatch(window, "o.window_json");
    const row = this.ctx.prepared(`SELECT e.* FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.meter_id = ? AND e.kind IN ('source_failed', 'source_recovered')
        AND ${match.sql}
      ORDER BY e.created_at DESC, e.id DESC LIMIT 1`).get(meterId, ...match.params);
    return row && row.kind === "source_failed" ? row : undefined;
  }

  /** The still-open windowless source_failed event for this meter (a
   * transport/auth failure with no vendor window, representing the whole
   * meter), independent of window equality: it is open exactly when no
   * source_recovered event of ANY window has fired since it, since a
   * windowless failure is only ever closed by whatever reading recovers
   * next, which may carry a real window (a real window's own recordFailure /
   * recovery bookkeeping is otherwise scoped to matching windows only). */
  private openWindowlessFailure(meterId: string): Row | undefined {
    const lastFailure = this.ctx.prepared(`SELECT e.* FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.meter_id = ? AND e.kind = 'source_failed' AND (o.window_json IS NULL OR o.window_json = 'null')
      ORDER BY e.created_at DESC, e.id DESC LIMIT 1`).get(meterId);
    if (!lastFailure) return undefined;
    const closed = this.ctx.prepared("SELECT 1 FROM events WHERE meter_id = ? AND kind = 'source_recovered' AND created_at > ? LIMIT 1")
      .get(meterId, String(lastFailure.created_at));
    return closed ? undefined : lastFailure;
  }

  /** Emit source_failed only on the transition into failure (or when nothing
   * is open yet, scoped to this observation's own window); while a principal
   * stays failed, advance last_seen_at on the still-open event instead of
   * inserting a new one every poll. */
  recordFailure(evidence: number[], current: StoredObservation): void {
    const open = current.window ? this.openFailureForWindow(current.meter_id, current.window) : this.openWindowlessFailure(current.meter_id);
    if (open) {
      this.ctx.prepared("UPDATE events SET last_seen_at = ? WHERE id = ?").run(current.fetched_at, String(open.id));
    } else {
      this.addSourceFailedEvent(evidence, current);
    }
    this.recordGrantLapsed(evidence, current);
  }

  /**
   * A Claude Keychain ACL lapse (claude.ts's claudeKeychainLapseReason, see
   * issue #9) carries a distinct reason wording from a plain "grant needed"
   * denial, and only ever appears on the one poll that first detects it:
   * once collector.ts marks the grant gate, every later failed observation
   * for this principal reuses the shorter, generic "Keychain grant needed;"
   * wording instead (claudeGrantNeededReason), never this prefix again until
   * the next lapse. That makes the reason text itself the transition signal
   * -- this fires once per lapse with no extra open/close bookkeeping, on
   * just the account-wide `:all` meter so one lapse produces one
   * notification rather than one per meter (all/fable/routines all carry
   * the identical reason on the same poll).
   */
  private recordGrantLapsed(evidence: number[], current: StoredObservation): void {
    if (!current.meter_id.endsWith(":all") || !current.reason?.startsWith("Keychain grant lapsed;")) return;
    this.ctx.addEvent("grant_lapsed", "vendor_reported", 1, evidence, current, current.reason);
  }

  /** A windowless (whole-meter transport/auth) failure is not directly
   * comparable to a subsequent windowed reading via previous()'s exact
   * window match, so it would otherwise never be recovered: a real-window
   * fresh reading after it must still close it, or a second outage separated
   * by that recovery would silently extend the first failure's event instead
   * of opening a new one. Called for every fresh observation regardless of
   * its own window. */
  recoverWindowlessFailure(current: StoredObservation): void {
    if (current.freshness !== "fresh") return;
    if (!this.openWindowlessFailure(current.meter_id)) return;
    this.ctx.addEvent("source_recovered", "vendor_reported", 1, [current.id], current);
  }

  /** The comparison baseline for a fresh observation is the most recent FRESH
   * observation of the same meter and window within 7 days, skipping any
   * failed or not_enforced rows in between (a principal parked mid-outage
   * must still be compared against its last real reading once it recovers).
   * Also accepts the legacy `<principal>:<principal>:<meter>` meter id an
   * earlier engine emitted, so older history still counts as a baseline. */
  freshBaseline(current: StoredObservation): StoredObservation | undefined {
    const match = windowSqlMatch(current.window);
    const since = new Date(Date.parse(current.fetched_at) - 7 * 86_400_000).toISOString();
    const lookup = (meterId: string): Row | undefined => this.ctx.prepared(`SELECT * FROM observations
      WHERE meter_id = ? AND ${match.sql}
        AND freshness = 'fresh' AND id < ? AND fetched_at BETWEEN ? AND ?
      ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(meterId, ...match.params, current.id, since, current.fetched_at);
    const row = lookup(current.meter_id) ?? lookup(`${current.principal_id}:${current.meter_id}`);
    return row ? observationFromRow(row) : undefined;
  }

  /**
   * The bucket name of a meter this principal has never reported before, or
   * undefined. A vendor names its model-scoped allowances itself (Claude's
   * `limits[]` display names become `claude-main:<slug>` meters), so a meter
   * id appearing for the first time on an account Headroom has already been
   * reading is a new named allowance: a model release, or a bucket the
   * vendor just split out. The principal must already have history, so a
   * first-ever poll of a new account reports every one of its meters as
   * normal readings instead of a burst of model_new. Count and local-pool
   * state windows are excluded: those are credits and pool health, not
   * named allowances.
   */
  newBucketName(observation: Observation): string | undefined {
    const kind = observation.window?.kind;
    if (!kind || kind === "count" || kind === "state") return undefined;
    if (this.ctx.prepared("SELECT 1 FROM observations WHERE meter_id = ? LIMIT 1").get(observation.meter_id)) return undefined;
    if (!this.ctx.prepared("SELECT 1 FROM observations WHERE principal_id = ? LIMIT 1").get(observation.principal_id)) return undefined;
    const prefix = `${observation.principal_id}:`;
    return observation.meter_id.startsWith(prefix) ? observation.meter_id.slice(prefix.length) : observation.meter_id;
  }

  /** Whether at least one failed reading for this exact meter and window sits
   * strictly between baseline and current -- a "gap of failed readings" (the
   * UNKNOWN rows of issue #10) hiding whether the vendor's scheduled reset
   * actually fell inside it. A plain two-in-a-row fresh comparison (no gap)
   * keeps using the direct resets_at-delta read below; a gapped one cannot
   * trust that delta, since a jump far bigger than the elapsed time is
   * expected the moment a gap is long enough to span a scheduled reset,
   * whether or not the reset happened inside THIS gap specifically. */
  private failedGapBetween(meterId: string, window: Observation["window"], afterId: number, beforeId: number): boolean {
    const match = windowSqlMatch(window);
    const row = this.ctx.prepared(`SELECT 1 FROM observations WHERE meter_id = ? AND ${match.sql}
      AND freshness = 'failed' AND id > ? AND id < ? LIMIT 1`).get(meterId, ...match.params, afterId, beforeId);
    return row !== undefined;
  }

  /** Whether a reset_seen event already exists for this meter and window at
   * exactly this scheduled moment -- the dedupe a gap-classified reset needs
   * that addEvent's own id (keyed off the observation that happened to close
   * the gap) does not provide, since two different closing observations can
   * in principle name the same scheduled reset. */
  private resetSeenAtScheduledTime(meterId: string, window: Observation["window"], scheduledAt: string): boolean {
    const match = windowSqlMatch(window, "o.window_json");
    const row = this.ctx.prepared(`SELECT 1 FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'reset_seen' AND e.meter_id = ?
        AND ${match.sql}
        AND e.created_at = ? LIMIT 1`).get(meterId, ...match.params, scheduledAt);
    return row !== undefined;
  }

  /** Classify a significant usage drop against its fresh baseline using
   * isUsageReset. Local pools (window kind `state`) and credit counts (kind
   * `count`, handled by the vendor-reported credits path below) never carry
   * reset evidence. A window's reset timestamp normally moves forward by
   * about as much real time as passed between the two readings (a rolling
   * window recomputes it as fetch time plus duration on every poll); a jump
   * bigger than that elapsed time is a real reset, while a timestamp that
   * held still indicates an early free reset (usage back at 5% or less), or a
   * partial reset or raised limit otherwise. A baseline older than 24h lowers confidence: the
   * gap could hide more than one reset.
   *
   * When the baseline and current are separated by a gap of failed readings
   * (failedGapBetween), the resets_at-delta jump above is not trustworthy
   * evidence of WHEN a reset happened -- only of whether one plausibly could
   * have. Issue #10: a day of failed `claude-main:fable` readings around an
   * already-recorded account-wide weekly reset produced a second reset_seen
   * for fable stamped at the moment the gap happened to close (23:45), hours
   * after the reset itself (14:16). Across a gap, a reset is recorded only
   * when the baseline's own scheduled reset time falls inside the gap, and
   * at that scheduled moment, not the observation that ended the gap;
   * confidence is fixed at 0.8 -- an inferred instant, not two readings taken
   * close together, so below a same-poll detection's 0.9 but above a stale
   * one's 0.6. No scheduled reset inside the gap means this rule stays
   * silent and defers entirely to the ordinary beforeScheduledReset check
   * below (a vendor correction or a free reset fired ahead of schedule). */
  classifyUsageDrop(baseline: StoredObservation, current: StoredObservation, createdAt?: string, scheduledRolloverAt?: string): void {
    if (current.window?.kind === "state" || current.window?.kind === "count") return;
    if (baseline.quantity?.unit !== "percent" || current.quantity?.unit !== "percent") return;
    const oldUsed = baseline.quantity.used;
    const newUsed = current.quantity.used;
    if (!isUsageReset(oldUsed, newUsed)) return;
    const previousReset = baseline.resets_at ? Date.parse(baseline.resets_at) : Number.NaN;
    const currentReset = current.resets_at ? Date.parse(current.resets_at) : Number.NaN;
    if (!Number.isFinite(previousReset) || !Number.isFinite(currentReset)) return;
    const evidence = [baseline.id, current.id];
    const elapsedMs = Date.parse(current.fetched_at) - Date.parse(baseline.fetched_at);
    const resetDeltaMs = currentReset - previousReset;
    const toleranceMs = 60_000;
    const resetsUnchanged = Math.abs(resetDeltaMs) <= toleranceMs;
    const beforeScheduledReset = resetsUnchanged && Date.parse(current.fetched_at) < previousReset;
    const stale = elapsedMs > 24 * 3_600_000;
    const staleHours = Math.floor(elapsedMs / 3_600_000);
    const suffix = (base: string | null): string | null => stale ? `${base ? `${base}; ` : ""}baseline ${staleHours}h old` : base;
    const freeReset = (): void => { if (newUsed > 5 && baseline.source !== current.source) return; /* stale statusline 99% then /usage 60%: not a drop */ this.ctx.addEvent(newUsed <= 5 ? "free_reset_used" : "usage_dropped", "inferred", stale ? 0.5 : 0.8, evidence, current, suffix(`usage dropped from ${Math.round(oldUsed)}% to ${Math.round(newUsed)}% before the scheduled reset`), null, createdAt,
      newUsed > 5 ? { used_percent: Math.round(newUsed), previous_used_percent: Math.round(oldUsed) } : undefined); };
    const windowMinutes = current.window?.minutes ?? null;
    if (this.failedGapBetween(current.meter_id, current.window, baseline.id, current.id)) {
      if (previousReset > Date.parse(baseline.fetched_at) && previousReset <= Date.parse(current.fetched_at)) {
        const scheduledAt = new Date(previousReset).toISOString();
        if (!this.resetSeenAtScheduledTime(current.meter_id, current.window, scheduledAt)) this.ctx.addEvent("reset_seen", "inferred", 0.8, evidence, current, suffix(null), null, scheduledAt, { window_minutes: windowMinutes });
        return;
      }
      if (beforeScheduledReset) freeReset();
      return;
    }
    const resetsAdvanced = resetDeltaMs > elapsedMs + toleranceMs;
    if (!resetsAdvanced && !beforeScheduledReset) return;
    if (resetsAdvanced) {
      // Issue #20: a reset whose observation lands before the baseline's own
      // scheduled instant fired ahead of schedule -- capacity appeared that
      // the vendor's own timeline did not promise yet (the live Codex case:
      // a weekly meter dropping 88% to 0% five days early). One at or after
      // that instant is the ordinary scheduled reset, even though resets_at
      // itself has already moved forward onto the next cycle by the time
      // this poll saw it. No reset credit is consumed either way -- that
      // mechanism is the vendor-reported `count`-window path below, entirely
      // separate from this percent-window classification. window_minutes is
      // carried on both branches (not just the unscheduled one) so the
      // notifier can name the window on an ordinary scheduled reset too, and
      // hold back a scheduled short-window one by default without a second
      // lookup.
      const unscheduled = Date.parse(current.fetched_at) < previousReset;
      const eventAt = unscheduled ? createdAt : scheduledRolloverAt;
      this.ctx.addEvent("reset_seen", "inferred", stale ? 0.6 : 0.9, evidence, current, suffix(null), null, eventAt, {
        window_minutes: windowMinutes,
        ...(unscheduled ? { unscheduled: true, used_percent: Math.round(newUsed), previous_used_percent: Math.round(oldUsed) } : {}),
      });
    } else freeReset();
  }

  /** The still-open pace_projection_conserve event for this meter+window
   * within the last hour, so a window that stays in the same projected-stall
   * CONSERVE across several polls gets one event per hour, not one per poll. */
  private recentPaceProjectionEvent(meterId: string, minutes: number, before: string): boolean {
    const since = new Date(Date.parse(before) - 3_600_000).toISOString();
    const row = this.ctx.prepared(`SELECT e.id FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'pace_projection_conserve' AND e.meter_id = ?
        AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
        AND e.created_at >= ? AND e.created_at < ?
      LIMIT 1`).get(meterId, minutes, since, before);
    return Boolean(row);
  }

  /** Fires pace_projection_conserve the moment a fresh observation's own
   * burn rate projects it running dry before its window resets -- the same
   * rule paceDecision() uses to flip the window's live pace state, applied
   * here with the default policy so this event fires independent of whatever
   * custom policy.toml the caller has (still a fair signal: it says the
   * straight-line rule alone would not yet have caught this). */
  detectPaceProjection(current: StoredObservation): void {
    if (current.quantity?.unit !== "percent") return;
    const minutes = current.window?.minutes;
    const kind = current.window?.kind;
    if (!minutes || kind === "state" || kind === "count") return;
    const burn = this.ctx.burnRateFor([current], new Date(current.fetched_at)).get(`${current.meter_id}:${minutes}`);
    if (!burn || burn.burn_percent_per_hour === null || burn.empty_in_seconds === null) return;
    const enriched: StoredObservation = { ...current, burn_percent_per_hour: burn.burn_percent_per_hour, empty_in_seconds: burn.empty_in_seconds };
    const decision = paceDecision(enriched, defaultPolicy, new Date(current.fetched_at));
    if (decision.state !== "CONSERVE" || !decision.reason.startsWith("burning ")) return;
    if (this.recentPaceProjectionEvent(current.meter_id, minutes, current.fetched_at)) return;
    this.ctx.addEvent("pace_projection_conserve", "inferred", 0.7, [current.id], current, decision.reason, null, undefined, {
      window_minutes: minutes, resets_at: current.resets_at ?? undefined,
      burn_percent_per_hour: burn.burn_percent_per_hour, empty_in_seconds: burn.empty_in_seconds,
    });
  }

  detectEvents(previous: StoredObservation, current: StoredObservation, scheduledRolloverAt?: string): void {
    const evidence = [previous.id, current.id];
    if (current.freshness === "failed") {
      this.recordFailure(evidence, current);
      return;
    }
    if (previous.freshness === "failed") {
      if (current.freshness !== "fresh") return; // recovered into an unenforced/stale read, not a real recovery
      const inferred = isInferredFailureReason(previous.reason);
      this.ctx.addEvent("source_recovered", inferred ? "inferred" : "vendor_reported", inferred ? 0.8 : 1, evidence, current);
      const baseline = this.freshBaseline(current);
      if (baseline) this.classifyUsageDrop(baseline, current, undefined, scheduledRolloverAt);
      return;
    }
    if (current.freshness === "fresh") {
      const baseline = this.freshBaseline(current);
      if (baseline) this.classifyUsageDrop(baseline, current, undefined, scheduledRolloverAt);
    }
    const previousCredits = previous.quantity?.unit === "credits" ? previous.quantity.remaining : null;
    const currentCredits = current.quantity?.unit === "credits" ? current.quantity.remaining : null;
    if (previous.window?.kind === "count" && current.window?.kind === "count" && previousCredits !== null && currentCredits !== null) {
      const manual = current.source === "manual";
      const origin = manual ? "inferred" : "vendor_reported";
      const confidence = manual ? 0.9 : 1;
      const reason = manual ? current.metadata?.manual_cleared ? "manual credits cleared" : "manual credits entry" : null;
      if (currentCredits > previousCredits) this.ctx.addEvent("free_reset_granted", origin, confidence, evidence, current, reason);
      if (currentCredits < previousCredits) this.ctx.addEvent("free_reset_used", origin, confidence, evidence, current, reason, null, undefined, current.metadata?.plan === "free" ? { credit_spent_on_free_plan: true } : undefined);
      if (currentCredits !== previousCredits) this.ctx.addEvent("credits_changed", origin, confidence, evidence, current, reason);
    }
    if (previous.metadata?.plan && current.metadata?.plan && previous.metadata.plan !== current.metadata.plan) this.recordPlanChange(previous, current, evidence);
  }

  private recordPlanChange(previous: StoredObservation, current: StoredObservation, evidence: number[]): void {
    const from = previous.metadata!.plan!;
    const to = current.metadata!.plan!;
    const downgrade = to === "free" && from !== "free";
    const main = current.meter_id.endsWith(":main") ? current : this.ctx.latestPerWindow(`${current.principal_id}:main`)[0] ?? current;
    const state = this.ctx.planDropState(current.principal_id);
    const prior = this.ctx.planDowngrade(current.principal_id);
    if (downgrade) {
      if (prior?.to === to) return;
      this.ctx.addEvent("plan_changed", "vendor_reported", 1, evidence.includes(main.id) ? evidence : [...evidence, main.id], main, null, null, undefined, { from_plan: from, to_plan: to, downgrade: true });
      this.ctx.setDaemonState(`plan_drop:${current.principal_id}`, JSON.stringify({ from, to, acknowledged: false, at: current.fetched_at, active: true }));
      return;
    }
    if (prior) {
      this.ctx.addEvent("plan_changed", "vendor_reported", 1, evidence.includes(main.id) ? evidence : [...evidence, main.id], main, null, null, undefined, { from_plan: prior.to, to_plan: to, restored: true });
      this.ctx.setDaemonState(`plan_drop:${current.principal_id}`, JSON.stringify({ from: prior.from, to: prior.to, acknowledged: prior.acknowledged, at: prior.since, active: false, restored_at: current.fetched_at }));
      return;
    }
    if (state?.active === false && state.restored_at === current.fetched_at) return;
    this.ctx.addEvent("plan_changed", "vendor_reported", 1, evidence.includes(main.id) ? evidence : [...evidence, main.id], main, null, null, undefined, { from_plan: from, to_plan: to, downgrade: false });
  }
}
