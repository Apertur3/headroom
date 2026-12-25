import { formatResetsIn } from "./resets.js";
import type { HeadroomStore } from "./store.js";
import type { Lease, Observation } from "./types.js";

const MAX_HOURS = 24;
const MIN_SPARE_PERCENT = 25;

/** HARVEST MAX: a week with 25% or more to spare that resets within 24 hours. What is left
 * is lost at the reset, so even pacing has nothing to protect and only adds to the loss.
 * `withheldPercent` is what reserves and leases already claim; it never counts as spare. Anything
 * but a fresh, limited reading gives nothing. */
export function harvestMax(week: Observation | undefined, withheldPercent: number, now: Date): string | undefined {
  if (week?.freshness !== "fresh" || week.window?.minutes !== 10_080 || week.window.enforcement !== "hard" || week.quantity?.unit !== "percent" || week.quantity.limit === null || !week.resets_at || week.metadata?.exhausted) return undefined;
  const seconds = (Date.parse(week.resets_at) - now.getTime()) / 1000;
  const left = 100 - week.quantity.used;
  if (!(seconds > 0 && seconds <= MAX_HOURS * 3600) || !(left - withheldPercent >= MIN_SPARE_PERCENT)) return undefined;
  return `${Math.round(left)}% of the week unused, lost in ${formatResetsIn(seconds)}`;
}

const HOUR_MS = 3_600_000;
const MIN_FINISHED_JOBS = 5;

/** How much of their bookings the jobs that finished in the last hour really used, 0 to 1, or 1
 * when that is not known well enough. Every rise of the shortest window since the first of them
 * started counts, other work's too, so a reset, a pause or a second source can only make jobs look
 * dearer, never cheaper. Runs under two minutes are left out: a failed start costs nothing. */
function usedShareOfBookings(store: HeadroomStore, meterId: string, now: Date): number {
  const minutes = store.latestPerWindow(meterId).flatMap((row) => row.quantity?.unit === "percent" && row.window?.minutes ? [row.window.minutes] : []).sort((a, b) => a - b)[0];
  const jobs = store.leases(meterId, false, now).filter((lease) => lease.ended_reason === "ended" && (lease.expected_percent ?? 0) > 0)
    .map((lease) => ({ start: Date.parse(lease.started_at), end: Date.parse(lease.ended_at!), booked: lease.expected_percent! }))
    .filter((job) => now.getTime() - job.end <= HOUR_MS && job.end - job.start >= 120_000);
  if (minutes === undefined || jobs.length < MIN_FINISHED_JOBS) return 1;
  const bySource = new Map<string, { at: number; used: number }[]>();
  for (const row of store.history(meterId, new Date(Math.min(...jobs.map((job) => job.start)) - HOUR_MS).toISOString())) {
    if (row.window?.minutes !== minutes || row.freshness !== "fresh" || row.quantity?.unit !== "percent" || row.metadata?.exhausted) continue;
    bySource.set(row.source, [...(bySource.get(row.source) ?? []), { at: Date.parse(row.fetched_at), used: row.quantity.used }]);
  }
  const shares = [...bySource.values()].flatMap((rows) => {
    const seen = jobs.filter((job) => job.end <= rows.at(-1)!.at);
    const from = rows.filter((row) => row.at <= Math.min(...seen.map((job) => job.start))).length - 1;
    if (seen.length < MIN_FINISHED_JOBS || from < 0) return [];
    const used = rows.slice(from + 1).reduce((sum, row, index) => sum + Math.max(0, row.used - rows[from + index]!.used), 0);
    return [used / seen.reduce((sum, job) => sum + job.booked, 0)];
  });
  return shares.length ? Math.min(1, Math.max(...shares)) : 1;
}

/** Active leases on a meter in HARVEST MAX. A booking is a guess, often several times too high, and
 * on a week about to be lost a wrong guess holds work back for nothing. So a booking counts at twice
 * the share that finished jobs really used of theirs, and never at more than it booked. */
export function leasedAtRealCost(store: HeadroomStore, leases: Lease[], meterId: string, now: Date): number {
  const booked = leases.reduce((sum, lease) => sum + Math.max(0, lease.expected_percent ?? 0), 0);
  return booked ? booked * Math.min(1, 2 * usedShareOfBookings(store, meterId, now)) : 0;
}
