import type { DatabaseSync } from "node:sqlite";
import { isVisibilityOnly } from "./policy.js";
import type { StoredObservation } from "./types.js";

const MIN_DROP_PERCENT = 10;
const SAME_RESET_MS = 60_000;

interface Reading { observed_at: string; fetched_at: string; resets_at: string; used: number }

/** A window that empties early but keeps its reset time is recorded at once as `free_reset_used`,
 * without details, so it alerts nobody. Vendors sometimes report 0% for a single poll, so only the
 * next reading from one source confirms it: this then fills in the event's details, which also makes
 * the notifier pick it up. A reading is one `observed_at`: a cached one stored again is no second
 * opinion. Only that source's own vendor readings count: another source can still hold the old high
 * number, and an `exhausted` report is no reading. */
export function confirmFreeReset(prepare: (sql: string) => ReturnType<DatabaseSync["prepare"]>, current: StoredObservation): void {
  const minutes = current.window?.minutes;
  if (current.window?.kind === "state" || current.window?.kind === "count" || !minutes || current.quantity?.unit !== "percent" || current.metadata?.exhausted || isVisibilityOnly(current)) return;
  const previous = (row: Reading | undefined): Reading | undefined => {
    const found = row && prepare(`SELECT observed_at, fetched_at, resets_at, json_extract(quantity_json, '$.used') AS used FROM observations
      WHERE meter_id = ? AND json_extract(window_json, '$.minutes') = ? AND source = ? AND freshness = 'fresh'
        AND fetched_at <= ? AND observed_at < ? AND json_extract(metadata_json, '$.exhausted') IS NULL
      ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(current.meter_id, minutes, current.source, row.fetched_at, row.observed_at);
    return found ? { observed_at: String(found.observed_at), fetched_at: String(found.fetched_at), resets_at: String(found.resets_at), used: Number(found.used) } : undefined;
  };
  const now: Reading = { observed_at: current.observed_at, fetched_at: current.fetched_at, resets_at: String(current.resets_at), used: current.quantity.used };
  const after = previous(now);
  const before = after && after.used <= 5 ? previous(after) : undefined;
  if (!after || !before || before.used - after.used < MIN_DROP_PERCENT) return;
  // The confirming reading is still nearer the new number than the old one, in the same window.
  if (now.used - after.used >= before.used - now.used || Date.parse(now.fetched_at) >= Date.parse(now.resets_at)) return;
  if (![now, before].every((row) => Math.abs(Date.parse(row.resets_at) - Date.parse(after.resets_at)) <= SAME_RESET_MS)) return;
  // Another source may have recorded the drop first, or confirmed it already.
  const event = prepare(`SELECT e.id, json_extract(e.metadata_json, '$.unscheduled') AS confirmed FROM events e JOIN observations o ON o.id = json_extract(e.evidence_observation_ids, '$[1]')
    WHERE e.kind = 'free_reset_used' AND e.meter_id = ? AND json_extract(o.window_json, '$.minutes') = ? AND e.created_at > ?
    ORDER BY confirmed DESC, e.created_at DESC LIMIT 1`).get(current.meter_id, minutes, before.fetched_at);
  if (!event || event.confirmed) return;
  const gapHours = Math.floor((Date.parse(after.fetched_at) - Date.parse(before.fetched_at)) / 3_600_000);
  prepare("UPDATE events SET metadata_json = ? WHERE id = ?").run(JSON.stringify({
    unscheduled: true, window_minutes: minutes, resets_at: after.resets_at, used_percent: Math.round(after.used), previous_used_percent: Math.round(before.used),
    ...(gapHours >= 24 ? { baseline_hours: gapHours } : {}),
  }), String(event.id));
}
