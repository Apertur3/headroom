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

/** Active leases on a meter at what such jobs really cost: a booking is a guess, often several times
 * too high, and on a week about to be lost a wrong guess holds work back for nothing. With under
 * five finished jobs to learn from, the booking stands. */
export function leasedAtRealCost(store: HeadroomStore, leases: Lease[], meterId: string, now: Date): number {
  const learned = leases.length ? store.learnedCostForMeter(meterId, now) : undefined;
  const most = learned && learned.sample_count >= 5 ? Math.max(1, learned.iqr_high) : Infinity;
  return leases.reduce((sum, lease) => sum + Math.min(most, Math.max(0, lease.expected_percent ?? 0)), 0);
}
