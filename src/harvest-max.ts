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

/** Active leases on a meter at what jobs really cost there: a booking is a guess, often several
 * times too high, and on a week about to be lost a wrong guess holds work back for nothing. The real
 * cost is what the shortest window used in the last hour, shared over the jobs that finished in it.
 * With under five of those, or no measured burn, the booking stands. */
export function leasedAtRealCost(store: HeadroomStore, leases: Lease[], meterId: string, now: Date): number {
  const window = leases.length ? store.latestPerWindow(meterId).filter((row) => row.quantity?.unit === "percent" && row.window?.minutes).sort((a, b) => a.window!.minutes! - b.window!.minutes!)[0] : undefined;
  const burn = window && store.burnRateFor([window], now, 60).get(`${meterId}:${window.window!.minutes}`)?.burn_percent_per_hour;
  const finished = typeof burn === "number" ? store.leases(meterId, false, now).filter((lease) => lease.ended_reason === "ended" && now.getTime() - Date.parse(lease.ended_at!) <= 3_600_000).length : 0;
  const most = finished >= 5 ? Math.max(1, burn! / finished) : Infinity;
  return leases.reduce((sum, lease) => sum + Math.min(most, Math.max(0, lease.expected_percent ?? 0)), 0);
}
