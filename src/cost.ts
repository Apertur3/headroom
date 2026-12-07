import { creditsLapsed } from "./credits.js";
import type { Lease, Observation } from "./types.js";

/**
 * Learned cost per action class: pure statistics over a set of per-lease
 * spent-percent totals, plus the confidence and "how many more fit" figures
 * `can` and `fill` print alongside them. src/store.ts collects the samples
 * (resolved or bounded window measurements grouped by action_class); this
 * module turns them into a summary with no database access of its own.
 */
export interface LearnedCost {
  action_class: string;
  sample_count: number;
  median_percent: number;
  iqr_low: number;
  iqr_high: number;
  /** Additive; older daemon responses may omit the evidence summary. */
  basis?: "exact" | "upper_bound";
  bounded_sample_count?: number;
}

export function learnedCostText(cost: LearnedCost): string {
  const bound = cost.basis === "upper_bound";
  return `median ${bound ? "at most " : ""}${cost.median_percent.toFixed(2)}% (IQR ${cost.iqr_low.toFixed(2)}%-${cost.iqr_high.toFixed(2)}%, n=${cost.sample_count}${bound ? `, conservative; ${cost.bounded_sample_count ?? "unknown"} bounded` : ""})`;
}

/** Bound labels also protect human output from displaying unknown as zero. */
export function leaseSpendText(lease: Lease, digits = 1): string {
  if (!lease.spent_percent_bound) return "unknown";
  const value = `${lease.spent_percent.toFixed(digits)}%`;
  if (lease.spent_percent_bound === "exact") return value;
  return `${lease.spent_percent_bound === "upper" ? "at most" : "at least"} ${value} (${lease.spend_resolution})`;
}

/** Linear-interpolation percentile (the common "R-7" method), on an already
 * sorted array. 0 for an empty array. */
export function percentile(sorted: number[], fraction: number): number {
  if (!sorted.length) return 0;
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

/** Median and interquartile range of a set of per-lease spent-percent totals
 * for one action class. Returns undefined for an empty sample set. */
export function summarizeLearnedCost(actionClass: string, spentPercents: number[], boundedSampleCount = 0): LearnedCost | undefined {
  if (!spentPercents.length) return undefined;
  const sorted = [...spentPercents].sort((a, b) => a - b);
  return {
    action_class: actionClass,
    sample_count: sorted.length,
    median_percent: percentile(sorted, 0.5),
    iqr_low: percentile(sorted, 0.25),
    iqr_high: percentile(sorted, 0.75),
    basis: boundedSampleCount > 0 ? "upper_bound" : "exact",
    bounded_sample_count: boundedSampleCount,
  };
}

/** Sample-count-only confidence band. A tight or wide IQR is printed
 * alongside the number so a caller can judge spread for itself; this band is
 * deliberately just "how many times have we seen this class run" -- a small
 * n is a guess no matter how tight its IQR happens to look. */
export function costConfidence(sampleCount: number): "none" | "low" | "medium" | "high" {
  if (sampleCount <= 0) return "none";
  if (sampleCount < 3) return "low";
  if (sampleCount < 10) return "medium";
  return "high";
}

export interface CostEstimate {
  action_class: string;
  /** The percent used for "max more before reset": the caller's --expect
   * when given, otherwise the learned median. Null when neither exists. */
  expected_percent: number | null;
  source: "given" | "learned" | "unknown";
  confidence: "none" | "low" | "medium" | "high";
  sample_count: number;
  median_percent: number | null;
  iqr_low: number | null;
  iqr_high: number | null;
  /** floor(remaining_percent / expected_percent) on the deciding meter's
   * current window. Null when either figure is unknown. */
  max_more_before_reset: number | null;
  /** Evidence behind the learned statistics, absent when unknown. */
  basis?: LearnedCost["basis"];
  bounded_sample_count?: number;
}

export function maxMoreBeforeReset(remainingPercent: number, expectedCostPercent: number): number | null {
  if (!Number.isFinite(expectedCostPercent) || expectedCostPercent <= 0) return null;
  return Math.max(0, Math.floor(remainingPercent / expectedCostPercent));
}

export function buildCostEstimate(actionClass: string, expectOverride: number | null, learned: LearnedCost | undefined, remainingPercent: number | null): CostEstimate {
  if (learned && learned.sample_count <= 0) learned = undefined;
  const source: CostEstimate["source"] = expectOverride !== null ? "given" : learned ? "learned" : "unknown";
  const expected = expectOverride !== null ? expectOverride : learned ? learned.median_percent : null;
  const confidence = expectOverride !== null ? "high" : costConfidence(learned?.sample_count ?? 0);
  const maxMore = expected !== null && remainingPercent !== null ? maxMoreBeforeReset(remainingPercent, expected) : null;
  return {
    action_class: actionClass, expected_percent: expected, source, confidence,
    sample_count: learned?.sample_count ?? 0, median_percent: learned?.median_percent ?? null,
    iqr_low: learned?.iqr_low ?? null, iqr_high: learned?.iqr_high ?? null, max_more_before_reset: maxMore,
    ...(learned ? { basis: learned.basis ?? "exact", bounded_sample_count: learned.bounded_sample_count ?? 0 } : {}),
  };
}

/** One owner's share of a single metered delta, as stored in `spend_ledger`. */
export interface SpendShare {
  owner: string;
  share_percent: number;
  confidence: number;
}

/** The owner name a delta is booked under when no lease was active for it. */
export const UNATTRIBUTED_OWNER = "unattributed";

/**
 * Splits one meter delta across the owners holding an active lease on that
 * meter at the moment the delta was observed.
 *
 * The split is proportional to each owner's declared expectation, with an
 * owner who declared nothing weighted as 1. These owner shares are estimates;
 * lease learning separately requires complete, single-lease evidence.
 * When every weight is zero (every active owner declared an expectation of
 * exactly 0) the split falls back to equal shares rather than dividing by
 * zero and dropping the delta.
 *
 * Confidence says how much a single row may be trusted on its own: 1.0 when
 * exactly one owner held the meter (nothing to guess), 1/n across n
 * simultaneous owners, and 0.5 for the `unattributed` row written when no
 * lease was active at all -- the movement is real and its owner is simply
 * not knowable from leases.
 */
export function attributeSpend(deltaPercent: number, owners: Array<{ owner: string; expect: number | null }>): SpendShare[] {
  if (!Number.isFinite(deltaPercent) || deltaPercent <= 0) return [];
  if (!owners.length) return [{ owner: UNATTRIBUTED_OWNER, share_percent: deltaPercent, confidence: 0.5 }];
  const confidence = owners.length === 1 ? 1 : 1 / owners.length;
  const weights = owners.map((item) => (item.expect !== null && Number.isFinite(item.expect) && item.expect > 0 ? item.expect : item.expect === null ? 1 : 0));
  const total = weights.reduce((sum, value) => sum + value, 0);
  const shares = total > 0 ? weights.map((weight) => deltaPercent * weight / total) : owners.map(() => deltaPercent / owners.length);
  return owners.map((item, index) => ({ owner: item.owner, share_percent: shares[index], confidence }));
}

/** A money balance (the api-credit adapter) has its own unit, so nothing that
 * handles banked reset credits (events, `credits`, reminders) ever sees it. */
export function isMoneyCredit(observation: Pick<Observation, "quantity"> | undefined): boolean {
  return observation?.quantity?.unit === "usd";
}

/** "up to $189.49 credit left (expires Jan 1)", or "expired" once past. The balance is an
 * upper bound: spend that no log recorded is invisible. Fixed English UTC day, like the rest. */
export function moneyCreditText(observation: Pick<Observation, "quantity" | "resets_at" | "metadata">, now = new Date()): string {
  const left = `$${Math.max(0, observation.quantity?.remaining ?? 0).toFixed(2)}`;
  const date = observation.resets_at ? new Date(observation.resets_at) : undefined;
  const day = date && !Number.isNaN(date.getTime()) ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(date) : undefined;
  if (creditsLapsed(observation, now)) return `${left} credit expired${day ? ` ${day}` : ""}`;
  const split = (observation.metadata?.spend_split ?? []).map((item) => `${item.name} $${item.spent_usd.toFixed(2)}${item.share_usd === undefined ? "" : ` of $${+item.share_usd.toFixed(2)}`}`);
  return `up to ${left} credit left${day ? ` (expires ${day})` : ""}${split.length ? `; spent: ${split.join(", ")}` : ""}`;
}
