import { formatResetsIn } from "./resets.js";
import type { HeadroomStore } from "./store.js";
import type { Lease, Observation, StoredObservation } from "./types.js";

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

/** Readings of one source in order of when the vendor measured them, cut where the window was
 * emptied: what was used between the last reading before a reset and the reset itself is unseen. */
function unbrokenRuns(rows: StoredObservation[]): StoredObservation[][] {
  const runs: StoredObservation[][] = [];
  for (const row of [...rows].sort((a, b) => a.observed_at.localeCompare(b.observed_at))) {
    const before = runs.at(-1)?.at(-1);
    const moved = before?.resets_at && !(Math.abs(Date.parse(row.resets_at ?? "") - Date.parse(before.resets_at)) <= 300_000);
    if (!before || moved || row.quantity!.used < before.quantity!.used) runs.push([row]);
    else runs.at(-1)!.push(row);
  }
  return runs;
}

/** How much of their bookings the jobs that finished in the last hour really used, 0 to 1, or 1
 * when that is not known well enough. Every rise of the shortest window while they ran counts,
 * other work's too, plus one point for rounding. A job counts as seen only between two readings
 * of one unbroken run; an unseen one counts at its full booking. Runs under two minutes are left
 * out: a failed start costs nothing. */
function usedShareOfBookings(store: HeadroomStore, meterId: string, now: Date): number {
  const minutes = store.latestPerWindow(meterId).flatMap((row) => row.quantity?.unit === "percent" && row.window?.minutes ? [row.window.minutes] : []).sort((a, b) => a - b)[0];
  const jobs = store.leases(meterId, false, now).filter((lease) => lease.ended_reason === "ended" && (lease.expected_percent ?? 0) > 0)
    .map((lease) => ({ start: Date.parse(lease.started_at), end: Date.parse(lease.ended_at!), booked: lease.expected_percent! }))
    .filter((job) => now.getTime() - job.end <= HOUR_MS && job.end - job.start >= 120_000);
  if (minutes === undefined || jobs.length < MIN_FINISHED_JOBS) return 1;
  const bySource = new Map<string, StoredObservation[]>();
  for (const row of store.history(meterId, new Date(Math.min(...jobs.map((job) => job.start)) - HOUR_MS).toISOString())) {
    if (row.window?.minutes !== minutes || row.freshness !== "fresh" || row.quantity?.unit !== "percent" || row.metadata?.exhausted) continue;
    bySource.set(row.source, [...(bySource.get(row.source) ?? []), row]);
  }
  const booked = (list: typeof jobs) => list.reduce((sum, job) => sum + job.booked, 0);
  const estimates = [...bySource.values()].map((rows) => {
    let used = 0;
    const seen = new Set<(typeof jobs)[number]>();
    for (const run of unbrokenRuns(rows)) {
      const inRun = jobs.filter((job) => job.start >= Date.parse(run[0]!.observed_at) && job.end <= Date.parse(run.at(-1)!.observed_at));
      if (!inRun.length) continue;
      const firstStart = Math.min(...inRun.map((job) => job.start));
      const from = run.filter((row) => Date.parse(row.observed_at) <= firstStart).at(-1)!;
      used += run.at(-1)!.quantity!.used - from.quantity!.used + 1;
      for (const job of inRun) seen.add(job);
    }
    return { seen: seen.size, share: (used + booked(jobs.filter((job) => !seen.has(job)))) / booked(jobs) };
  }).filter((estimate) => estimate.seen >= MIN_FINISHED_JOBS).sort((a, b) => b.seen - a.seen || b.share - a.share);
  return Math.min(1, estimates[0]?.share ?? 1);
}

/** Active leases on a meter in HARVEST MAX. A booking is a guess, often several times too high, and
 * on a week about to be lost a wrong guess holds work back for nothing. So a booking counts at twice
 * the share that finished jobs really used of theirs, never under one point and never above itself. */
export function leasedAtRealCost(store: HeadroomStore, leases: Lease[], meterId: string, now: Date): number {
  if (!leases.length) return 0;
  const share = 2 * usedShareOfBookings(store, meterId, now);
  return leases.reduce((sum, { expected_percent }) => sum + Math.min(expected_percent ?? 0, Math.max(1, (expected_percent ?? 0) * share)), 0);
}
