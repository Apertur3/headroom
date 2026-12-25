import type { DatabaseSync } from "node:sqlite";
import { isVisibilityOnly } from "./policy.js";
import type { StoredObservation } from "./types.js";

const MIN_DROP_PERCENT = 10;
const SAME_RESET_MS = 60_000;

/** A window that empties early but keeps its reset time is recorded at once as `free_reset_used`,
 * without details, so it alerts nobody. Vendors sometimes report 0% for a single poll, so only the
 * next reading from the same source confirms it: this then fills in the event's details, which also
 * makes the notifier pick it up. Only that source's own readings count: a second source can still
 * hold the old high number, and a cleared `exhausted` report is no reading at all. */
export function confirmFreeReset(prepare: (sql: string) => ReturnType<DatabaseSync["prepare"]>, current: StoredObservation): void {
  if (current.window?.kind === "state" || current.window?.kind === "count" || !current.window?.minutes || current.quantity?.unit !== "percent" || isVisibilityOnly(current)) return;
  const rows = prepare(`SELECT id, fetched_at, resets_at, json_extract(quantity_json, '$.used') AS used FROM observations
    WHERE meter_id = ? AND json_extract(window_json, '$.minutes') = ? AND source = ? AND freshness = 'fresh'
      AND fetched_at <= ? AND COALESCE(json_extract(metadata_json, '$.exhausted_ignored'), 0) = 0
    ORDER BY fetched_at DESC, id DESC LIMIT 3`).all(current.meter_id, current.window.minutes, current.source, current.fetched_at);
  const [now, after, before] = rows.map((row) => ({ id: Number(row.id), at: Date.parse(String(row.fetched_at)), reset: Date.parse(String(row.resets_at)), used: Number(row.used) }));
  if (!now || !after || !before || now.id !== current.id) return;
  const sameReset = [now, before].every((row) => Math.abs(row.reset - after.reset) <= SAME_RESET_MS);
  const dropped = after.used <= 5 && [now, after].every((row) => before.used - row.used >= MIN_DROP_PERCENT);
  if (!sameReset || !dropped || now.at >= now.reset) return;
  const gapHours = Math.floor((after.at - before.at) / 3_600_000);
  prepare("UPDATE events SET metadata_json = ? WHERE id = ? AND json_extract(metadata_json, '$.unscheduled') IS NULL").run(JSON.stringify({
    unscheduled: true, window_minutes: current.window.minutes, resets_at: String(rows[1]!.resets_at), used_percent: Math.round(after.used), previous_used_percent: Math.round(before.used),
    ...(gapHours >= 24 ? { baseline_hours: gapHours } : {}),
  }), `free_reset_used:${after.id}`);
}
