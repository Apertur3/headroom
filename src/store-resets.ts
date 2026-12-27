import { type BurnInfo, emptyInSeconds, leastSquaresBurnPerHour } from "./pace.js";
import { encodeResetSeen } from "./resets.js";
import { observationFromRow, parseJson, type StoreStatement } from "./store-rows.js";
import type { Observation } from "./types.js";

/** How long an unscheduled reset (issue #20) stays called out: the status
 * row's "(unscheduled)" note, the grouped view's own line, and gate/plan/
 * fill's `notices` all share this one window, so a human and an
 * orchestrator agree on how long "recent" means. */
export const UNSCHEDULED_RESET_HOURS = 24;

/** A drop of at least one percentage point to zero, below half the previous
 * usage, or by at least 20 points: a reset or raised limit rather than noise.
 * Shared by classifyUsageDrop and burnRateFor so event detection and the
 * burn-rate sample boundary agree on where usage dropped. */
export function isUsageReset(oldUsed: number, newUsed: number): boolean {
  return oldUsed > 0 && oldUsed - newUsed >= 1 && (newUsed === 0 || newUsed < oldUsed * 0.5 || oldUsed - newUsed >= 20);
}

/** What ResetStore needs from the store that owns the database connection. */
interface ResetStoreContext {
  prepared(sql: string): StoreStatement;
}

/** When each window last reset, and how fast it burns since. */
export class ResetStore {
  constructor(private readonly ctx: ResetStoreContext) {}

  /** The most recent reset_seen event for this meter+window within
   * [since, now], if any -- the vendor-confirmed sign a reset actually
   * happened, used by burnRateFor to cut a sample window off at the reset
   * instead of letting it span the drop. Mirrors eventEvidenceFor's own
   * julianday() comparison for the same reason: an event's created_at is an
   * observation's fetched_at verbatim, not guaranteed to carry milliseconds. */
  private lastResetEventAt(meterId: string, minutes: number, sinceIso: string, nowIso: string): number | null {
    const row = this.ctx.prepared(`SELECT e.created_at FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'reset_seen' AND e.meter_id = ?
        AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
        AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) <= julianday(?)
      ORDER BY e.created_at DESC LIMIT 1`).get(meterId, minutes, sinceIso, nowIso);
    const at = row?.created_at && typeof row.created_at === "string" ? Date.parse(row.created_at) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  }

  /**
   * Least-squares burn rate (percent per hour) and projected time to 100%
   * used, per meter+window, from that window's fresh percent samples fetched
   * within the last `lookbackMinutes` (60 by default -- `rate`'s own
   * shorter or longer window reuses this with a different value). At least
   * two samples are required; fewer returns nulls for that window. Keyed by
   * `${meter_id}:${minutes}`, matching pace.ts's withPaceInfo().
   *
   * A window's samples are cut off at its most recent reset within the
   * lookback -- otherwise a poll straddling a reset (weekly or free) pairs a
   * near-100% pre-reset sample with a near-0% post-reset one and reports a
   * wildly negative "burn", which is really just the reset itself. The
   * boundary is whichever is more recent of the store's own confirmed
   * reset_seen event, or -- for a reset that never made it into the event
   * log (e.g. resets_at was unparseable at the time) -- the same raw
   * usage-drop rule classifyUsageDrop uses to recognize one directly from
   * the samples. Fewer than two samples after that cut leaves burn null,
   * same as fewer than two samples overall. A straight-line fit should
   * never come out negative once reset-spanning samples are excluded --
   * used only climbs within one window -- so a small negative slope left
   * over (rounding noise on a whole-percent meter) is clamped to 0 rather
   * than reported as falling usage.
   */
  burnRateFor(observations: Array<Pick<Observation, "meter_id" | "window">>, now = new Date(), lookbackMinutes = 60): Map<string, BurnInfo> {
    const output = new Map<string, BurnInfo>();
    const seen = new Set<string>();
    const nowIso = now.toISOString();
    const since = new Date(now.getTime() - lookbackMinutes * 60_000).toISOString();
    for (const observation of observations) {
      const minutes = observation.window?.minutes;
      const kind = observation.window?.kind;
      if (!minutes || kind === "state" || kind === "count") continue;
      const key = `${observation.meter_id}:${minutes}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // julianday(), not a plain string range: fetched_at is not guaranteed to
      // carry milliseconds (see eventEvidenceFor's identical comment above),
      // and ISO timestamps only sort lexicographically when every value
      // shares the same precision.
      const rows = this.ctx.prepared("SELECT * FROM observations WHERE meter_id = ? AND freshness = 'fresh' AND julianday(fetched_at) >= julianday(?) AND julianday(fetched_at) <= julianday(?) ORDER BY fetched_at ASC, id ASC")
        .all(observation.meter_id, since, nowIso)
        .map(observationFromRow)
        .filter((row) => row.window?.minutes === minutes && row.quantity?.unit === "percent" && !row.metadata?.vendor_inconsistent && !row.metadata?.vendor_window_held);
      let samples = rows.map((row) => ({ at: Date.parse(row.fetched_at), used: (row.quantity as { used: number }).used, source: row.source })).filter((sample) => Number.isFinite(sample.at));

      const eventBoundary = this.lastResetEventAt(observation.meter_id, minutes, since, nowIso);
      let sampleBoundary: number | null = null;
      for (let i = 1; i < samples.length; i++) {
        if (isUsageReset(samples[i - 1].used, samples[i].used)) sampleBoundary = samples[i].at;
      }
      const boundary = Math.max(eventBoundary ?? -Infinity, sampleBoundary ?? -Infinity);
      samples = samples.filter((sample) => (!Number.isFinite(boundary) || sample.at >= boundary) && sample.source === samples.at(-1)?.source); // one source after the reset cut: statusline 99% beside /usage 60% is no burn

      let burn = leastSquaresBurnPerHour(samples);
      if (burn !== null && burn < 0) burn = 0;
      const currentUsed = samples.length ? samples[samples.length - 1].used : null;
      output.set(key, { burn_percent_per_hour: burn, empty_in_seconds: burn !== null && currentUsed !== null ? emptyInSeconds(currentUsed, burn) : null });
    }
    return output;
  }

  /**
   * Latest reset evidence for each current meter/window. An ordinary
   * scheduled reset stays limited to about one window's own duration, same
   * as always; an unscheduled one (issue #20 -- metadata.unscheduled, see
   * classifyUsageDrop) is visible for a flat UNSCHEDULED_RESET_HOURS
   * regardless of the window's own duration, since the whole point of an
   * unscheduled reset is that it broke the "roughly one window" assumption
   * a short window's own bound would otherwise hide it behind within hours.
   * The returned value is a plain ISO string for a scheduled reset, or that
   * string plus resets.ts's marker for an unscheduled one -- see
   * resets.ts's encodeResetSeen/decodeResetSeen for why the flag rides
   * inside the string instead of widening this method's own Map<string,
   * string> return type.
   */
  resetSeenFor(observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now = new Date()): Map<string, string> {
    const output = new Map<string, string>();
    for (const observation of observations) {
      const minutes = observation.window?.minutes;
      if (!minutes) continue;
      const found = this.latestApplicableResetSeen(observation.meter_id, minutes, observation.resets_at, now);
      if (found) output.set(`${observation.meter_id}:${minutes}`, encodeResetSeen(found.at, found.unscheduled));
    }
    return output;
  }

  /** The newest reset_seen event for this meter+window that is still within
   * ITS OWN applicable visibility window: a flat UNSCHEDULED_RESET_HOURS for
   * one flagged metadata.unscheduled, or the ordinary bound (about one
   * window's own duration back from resets_at) for a plain scheduled one.
   * Walks newest first so a scheduled event too old for its own short bound
   * does not hide an older-but-still-visible unscheduled one underneath it
   * -- the two rules have different lookback lengths, so "the single newest
   * row" and "the newest row that is actually still visible" are not always
   * the same row. */
  private latestApplicableResetSeen(meterId: string, minutes: number, resetsAt: string | null | undefined, now: Date): { at: string; unscheduled: boolean } | undefined {
    const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    const boundedStart = Number.isFinite(reset) ? reset - minutes * 60_000 : now.getTime() - minutes * 60_000;
    const flatStart = now.getTime() - UNSCHEDULED_RESET_HOURS * 3_600_000;
    const since = new Date(Math.min(boundedStart, flatStart)).toISOString();
    const rows = this.ctx.prepared(`SELECT e.created_at AS created_at, e.metadata_json AS metadata_json FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'reset_seen' AND e.meter_id = ?
        AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
        AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) <= julianday(?)
      ORDER BY e.created_at DESC LIMIT 50`).all(meterId, minutes, since, now.toISOString());
    for (const row of rows) {
      const at = String(row.created_at);
      const unscheduled = parseJson<{ unscheduled?: boolean }>(row.metadata_json, {}).unscheduled === true;
      const cutoff = unscheduled ? flatStart : boundedStart;
      if (Date.parse(at) >= cutoff) return { at, unscheduled };
    }
    return undefined;
  }

  /** Latest free-reset evidence for each current meter/window, limited to
   * that window -- unaffected by issue #20's unscheduled marker, which only
   * ever applies to reset_seen (see classifyUsageDrop's own doc comment). */
  freeResetUsedFor(observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now = new Date()): Map<string, string> {
    return this.eventEvidenceFor("free_reset_used", observations, now);
  }

  private eventEvidenceFor(kind: "reset_seen" | "free_reset_used", observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now: Date): Map<string, string> {
    const output = new Map<string, string>();
    for (const observation of observations) {
      const minutes = observation.window?.minutes;
      if (!minutes) continue;
      const reset = observation.resets_at ? Date.parse(observation.resets_at) : Number.NaN;
      const start = Number.isFinite(reset) ? reset - minutes * 60_000 : now.getTime() - minutes * 60_000;
      // julianday() rather than a plain string range: an event's created_at is
      // an observation's fetched_at verbatim, which is not guaranteed to carry
      // milliseconds, and ISO timestamps only sort lexicographically when every
      // value shares the same precision.
      const row = this.ctx.prepared(`SELECT e.created_at FROM events e
        JOIN json_each(e.evidence_observation_ids) evidence
        JOIN observations o ON o.id = evidence.value
        WHERE e.kind = ? AND e.meter_id = ?
          AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
          AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) <= julianday(?)
        ORDER BY e.created_at DESC LIMIT 1`).get(kind, observation.meter_id, minutes, new Date(start).toISOString(), now.toISOString());
      if (row?.created_at && typeof row.created_at === "string") output.set(`${observation.meter_id}:${minutes}`, row.created_at);
    }
    return output;
  }

  /**
   * The most recent unscheduled reset, or free reset whose window is still running
   * (metadata.unscheduled, issue #20), for each of the given meters within the last
   * UNSCHEDULED_RESET_HOURS -- what orchestrator-reads.ts's gate/plan/fill build their
   * own `notices` from. One row per meter: budgeting is per meter, so only the newest
   * is named. `windowMinutes` limits it to one window.
   */
  recentUnscheduledResets(meterIds: string[], now = new Date(), windowMinutes: number | null = null): Array<{ meter_id: string; created_at: string }> {
    if (!meterIds.length) return [];
    const since = new Date(now.getTime() - UNSCHEDULED_RESET_HOURS * 3_600_000).toISOString();
    const placeholders = meterIds.map(() => "?").join(",");
    const rows = this.ctx.prepared(`SELECT meter_id, MAX(created_at) AS created_at FROM events
      WHERE kind IN ('reset_seen', 'free_reset_used') AND meter_id IN (${placeholders})
        AND julianday(created_at) >= julianday(?)
        AND json_extract(metadata_json, '$.unscheduled') = 1 AND (kind = 'reset_seen' OR julianday(json_extract(metadata_json, '$.resets_at')) > julianday(?))
        AND json_extract(metadata_json, '$.window_minutes') IS COALESCE(?, json_extract(metadata_json, '$.window_minutes'))
      GROUP BY meter_id ORDER BY meter_id ASC`).all(...meterIds, since, now.toISOString(), windowMinutes);
    return rows.map((row) => ({ meter_id: String(row.meter_id), created_at: String(row.created_at) }));
  }
}
