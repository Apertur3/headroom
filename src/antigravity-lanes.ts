/**
 * The one Antigravity lane-state classifier. The source (`agy usage`,
 * adapters/antigravity-cli.ts) only turns its own output into
 * `AntigravityPayload`; every decision about what a lane means is made here.
 *
 * agy does not always send four fresh lanes. The states it really sends:
 *
 * - `fresh`: the bucket carries a remaining fraction.
 * - `blocked_by_weekly`: the 5h bucket is disabled, carries no fraction, or is
 *   absent while the same group's weekly lane is exhausted. There is no usage
 *   to report and no capacity to spend until the weekly resets. Stored as
 *   `failed` (the contract's fail-closed value; `not_enforced` would tell 1.0
 *   consumers the lane is capless) with the reason "blocked: weekly exhausted
 *   until <reset>" and `metadata.lane_state`, never as an invented number.
 * - `loading`: the bucket is reported without usage and nothing explains it
 *   (the bucket is disabled, or carries no fraction).
 * - `missing`: the vendor sent no bucket for the lane. A 5h lane goes idle
 *   this way (issue #55) and reads as `not_enforced`; a missing weekly lane
 *   is a failed read.
 * - `error`: the whole meter failed; the source's own error text is kept.
 *
 * One lane in any other state never turns the other lanes' readings into a
 * failure.
 *
 * Pure: no I/O, no clock, no imports beyond types. Callers redact any vendor
 * text before it gets here.
 */
import type { Observation } from "./types.js";

export const ANTIGRAVITY_METERS = ["gemini", "claude-gpt"] as const;
export type AntigravityMeter = typeof ANTIGRAVITY_METERS[number];
export const ANTIGRAVITY_WINDOWS = [
  { name: "5h", minutes: 300, kind: "rolling" },
  { name: "weekly", minutes: 10_080, kind: "fixed" },
] as const;
export type AntigravityWindowMinutes = typeof ANTIGRAVITY_WINDOWS[number]["minutes"];

export type AntigravityLaneState = "fresh" | "blocked_by_weekly" | "loading" | "missing" | "error";

export interface AntigravityBucket {
  meter: AntigravityMeter;
  minutes: AntigravityWindowMinutes;
  /** Remaining fraction, 0..1, when the vendor sent one. */
  remaining: number | null;
  /** False when the bucket was sent without usable usage (disabled, or no fraction). */
  usageKnown: boolean;
  disabled: boolean | null;
  resetsAt: string | null;
}

export type AntigravityPayload =
  | { kind: "quota_summary"; buckets: AntigravityBucket[] }
  | { kind: "error"; error: string };

export interface AntigravityLane {
  meter: AntigravityMeter;
  minutes: AntigravityWindowMinutes;
  state: AntigravityLaneState;
  /** Remaining fraction, only on a fresh lane. */
  remaining: number | null;
  resetsAt: string | null;
  reason: string | null;
  /** The weekly reset that unblocks a blocked_by_weekly lane. */
  blockedUntil: string | null;
}

export interface AntigravityClassification {
  lanes: AntigravityLane[];
}

export const MISSING_FIVE_HOUR_REASON = "vendor sent no 5h bucket in this response";
export const MISSING_WEEKLY_REASON = "vendor returned no quota bucket for this window";
export function blockedByWeeklyReason(resetsAt: string | null): string {
  return `blocked: weekly exhausted until ${resetsAt ?? "its reset (time not reported)"}`;
}

function windowName(minutes: AntigravityWindowMinutes): string { return minutes === 300 ? "5h" : "weekly"; }

/** The most constrained bucket with usage wins, the same choice CodexBar's own
 * representative makes; a bucket without usage only counts when no bucket
 * for the lane carries any. */
function pick(buckets: AntigravityBucket[], meter: AntigravityMeter, minutes: AntigravityWindowMinutes): AntigravityBucket | undefined {
  const lane = buckets.filter((bucket) => bucket.meter === meter && bucket.minutes === minutes);
  const known = lane.filter((bucket) => bucket.usageKnown && bucket.remaining !== null)
    .sort((left, right) => (left.remaining as number) - (right.remaining as number));
  return known[0] ?? lane[0];
}

function lane(meter: AntigravityMeter, minutes: AntigravityWindowMinutes, state: AntigravityLaneState, reason: string | null, extra: Partial<AntigravityLane> = {}): AntigravityLane {
  return { meter, minutes, state, remaining: null, resetsAt: null, reason, blockedUntil: null, ...extra };
}

function classifySummaryLane(buckets: AntigravityBucket[], meter: AntigravityMeter, minutes: AntigravityWindowMinutes): AntigravityLane {
  const bucket = pick(buckets, meter, minutes);
  if (bucket?.usageKnown && bucket.remaining !== null) {
    return lane(meter, minutes, "fresh", null, { remaining: Math.max(0, Math.min(1, bucket.remaining)), resetsAt: bucket.resetsAt });
  }
  if (minutes === 300) {
    const weekly = pick(buckets, meter, 10_080);
    const weeklyExhausted = weekly?.usageKnown === true && weekly.remaining !== null && weekly.remaining <= 0;
    // Disabled, fraction-less or absent: with the weekly spent, the 5h lane
    // has nothing to report and nothing to spend until the weekly resets.
    if (weeklyExhausted) return lane(meter, minutes, "blocked_by_weekly", blockedByWeeklyReason(weekly.resetsAt), { blockedUntil: weekly.resetsAt });
  }
  if (!bucket) return minutes === 300 ? lane(meter, minutes, "missing", MISSING_FIVE_HOUR_REASON) : lane(meter, minutes, "missing", MISSING_WEEKLY_REASON);
  const why = bucket.disabled ? "bucket disabled" : "no remaining fraction";
  return lane(meter, minutes, "loading", `vendor sent the ${windowName(minutes)} bucket without usage (${why})`);
}

export function classifyAntigravityLanes(payload: AntigravityPayload): AntigravityClassification {
  const lanes = ANTIGRAVITY_METERS.flatMap((meter) => ANTIGRAVITY_WINDOWS.map(({ minutes }) => payload.kind === "error"
    ? lane(meter, minutes, "error", payload.error)
    : classifySummaryLane(payload.buckets, meter, minutes)));
  return { lanes };
}

export interface LaneObservationOptions {
  now: string;
  source: string;
  adapterVersion?: string;
  upstreamSchemaVersion?: string;
}

/** One observation per expected lane, in ANTIGRAVITY_METERS x ANTIGRAVITY_WINDOWS order. */
export function antigravityLaneObservations(classification: AntigravityClassification, principal: string, options: LaneObservationOptions): Observation[] {
  return classification.lanes.map((item) => {
    const window = ANTIGRAVITY_WINDOWS.find((candidate) => candidate.minutes === item.minutes)!;
    const base = {
      principal_id: principal, meter_id: `${principal}:${item.meter}`, window: { kind: window.kind, minutes: window.minutes, enforcement: "hard" as const },
      observed_at: options.now, fetched_at: options.now, source: options.source,
      adapter_version: options.adapterVersion ?? "native-ts", upstream_schema_version: options.upstreamSchemaVersion ?? "v0.56.4",
    };
    if (item.state === "fresh") {
      const used = Math.round(Math.max(0, Math.min(100, (1 - (item.remaining as number)) * 100)) * 1_000_000) / 1_000_000;
      return { ...base, quantity: { used, limit: 100, remaining: 100 - used, unit: "percent" as const }, resets_at: item.resetsAt, truth: "official" as const, freshness: "fresh" as const, confidence: 1 };
    }
    // A blocked lane is `failed`, the contract's fail-closed value: 1.0
    // consumers read `not_enforced` as capless and would dispatch. The
    // additive metadata lets Headroom's own readers name the state.
    if (item.state === "blocked_by_weekly") {
      return { ...base, quantity: null, resets_at: null, truth: "official" as const, freshness: "failed" as const, confidence: 1, reason: item.reason, metadata: { lane_state: "blocked_by_weekly" as const, blocked_until: item.blockedUntil } };
    }
    if (item.state === "missing" && item.minutes === 300) {
      return { ...base, quantity: null, resets_at: null, truth: "official" as const, freshness: "not_enforced" as const, confidence: 1, reason: item.reason };
    }
    return { ...base, quantity: null, resets_at: null, truth: "estimated" as const, freshness: "failed" as const, confidence: 0, reason: item.reason };
  });
}
