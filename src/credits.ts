/** Shared facts about reset credits. They are deliberately separate from
 * policy: credits are informational until `plan` turns a reported reset into
 * an advisory capacity calculation, and never open a normal `can` decision. */
import { freshnessGate } from "./policy.js";
import type { Observation } from "./types.js";

export type BankedCreditSource = "vendor" | "manual";

export function isCreditsObservation(observation: Pick<Observation, "window" | "quantity">): boolean {
  return observation.window?.kind === "count" && observation.quantity?.unit === "credits";
}

/** A money balance can have the same count/credits shape as a banked reset.
 * Only the reset-specific vendor field or an operator's manual entry makes
 * that count eligible for reset planning. */
export function isBankedResetObservation(observation: Pick<Observation, "window" | "quantity" | "source" | "metadata">): boolean {
  return isCreditsObservation(observation) && (observation.source === "manual" || observation.metadata?.manual === true || typeof observation.metadata?.free_resets_available === "number");
}

/** Manual entries remain an operator fact until they lapse, are cleared, or
 * are superseded. Vendor reset counts, by contrast, are capacity only while
 * a current, unheld vendor observation supports them. */
export function isCurrentBankedResetObservation(observation: Observation | undefined, staleMinutes: number, now = new Date()): observation is Observation {
  if (!observation || !isBankedResetObservation(observation)) return false;
  if (observation.source === "manual") return true;
  // Unlike a quota window, a `not_enforced` count does not attest to a
  // spendable reset balance. Vendor banked capacity must be an actual fresh
  // observation before the ordinary age gate can admit it.
  if (observation.freshness !== "fresh") return false;
  if (observation.metadata?.vendor_window_held || observation.metadata?.vendor_inconsistent) return false;
  return freshnessGate(observation, staleMinutes, now).ok;
}

export function creditSource(observation: Pick<Observation, "source">): BankedCreditSource {
  return observation.source === "manual" ? "manual" : "vendor";
}

/** An expiry is a fact recorded by the vendor or operator. It is never
 * rewritten after the fact; readers simply stop treating its count as usable. */
export function creditsLapsed(observation: Pick<Observation, "resets_at">, now = new Date()): boolean {
  const expires = observation.resets_at ? Date.parse(observation.resets_at) : Number.NaN;
  return Number.isFinite(expires) && now.getTime() >= expires;
}

export function usableCredits(observation: Pick<Observation, "quantity" | "resets_at"> | undefined, now = new Date()): number {
  if (!observation || creditsLapsed(observation, now)) return 0;
  return Math.max(0, observation.quantity?.unit === "credits" ? observation.quantity.remaining ?? 0 : 0);
}

/** True when year/month/day form a Gregorian calendar date that actually
 * exists -- handles both leap years and each month's real length. */
function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Date-only values are UTC calendar dates at midnight. Keeping them in UTC
 * makes the stored instant, expiry boundary, and status day agree everywhere. */
export function parseCreditExpiry(value: string): string {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value) return parsed.toISOString();
  }
  const instant = /^(\d{4})-(\d{2})-(\d{2})T.*(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
  // Date.parse silently NORMALIZES an impossible calendar date (e.g.
  // 2026-02-30T00:00:00Z becomes 2026-03-02T00:00:00.000Z) instead of
  // rejecting it, which would silently extend a manual banked-reset expiry
  // past what the operator actually typed. The calendar-date component is
  // validated explicitly before trusting the parse, the same way the
  // date-only branch above already does via its own round-trip check.
  if (instant && isValidCalendarDate(Number(instant[1]), Number(instant[2]), Number(instant[3])) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  throw new Error("--expires must be YYYY-MM-DD or an ISO instant");
}

/** Status JSON is enriched at read time, just like reset countdowns. The raw
 * observation remains the audit record and is not mutated when it lapses. */
export function withCreditsLapsed<T extends Observation>(observations: T[], now = new Date()): T[] {
  return observations.map((observation) => isCreditsObservation(observation) && creditsLapsed(observation, now)
    ? { ...observation, credits_lapsed: true }
    : observation);
}

/** A money balance (the api-credit adapter) has its own unit, so nothing that
 * handles banked reset credits (events, `credits`, reminders) ever sees it. */
export function isMoneyCredit(observation: Pick<Observation, "quantity"> | undefined): boolean {
  return observation?.quantity?.unit === "usd";
}

/** "up to $189.49 credit left (expires Jan 1)", or "expired" once past. The balance is an
 * upper bound: spend that no log recorded is invisible. Fixed English UTC day, like the rest. */
export function moneyCreditText(observation: Pick<Observation, "quantity" | "resets_at">, now = new Date()): string {
  const left = `$${Math.max(0, observation.quantity?.remaining ?? 0).toFixed(2)}`;
  const date = observation.resets_at ? new Date(observation.resets_at) : undefined;
  const day = date && !Number.isNaN(date.getTime()) ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(date) : undefined;
  if (creditsLapsed(observation, now)) return `${left} credit expired${day ? ` ${day}` : ""}`;
  return `up to ${left} credit left${day ? ` (expires ${day})` : ""}`;
}
