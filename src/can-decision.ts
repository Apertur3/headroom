import { withPaceInfo } from "./pace.js";
import { canRouteWithLeases, type CanDecision, type Policy } from "./policy.js";
import type { HeadroomStore } from "./store.js";
import { isAccountEnabled, isLocalAccount, type Account } from "./types.js";

export interface CanRequest {
  meters: string[];
  localMeters: string[];
  localPreference: "fallback" | "prefer" | "never";
  policy: Policy;
  allowUnknown: boolean;
  owner: string;
  now: Date;
  /** Admission counts the owner's own open bookings too, so retries cannot stack leases past the actual capacity. */
  includeOwnerReservations?: boolean;
}

export function localCapacityMeters(accounts: Account[]): string[] {
  return accounts.filter(isLocalAccount).filter(isAccountEnabled).map((account) => `${account.name}:capacity`);
}

/** The one `can` decision: the CLI, MCP and the daemon all answer with it. It
 * stays synchronous because it also runs inside admitAndStartLeases' write
 * lock. On a read-only store it gives the same verdict and writes nothing. */
export function decideCan(store: HeadroomStore, request: CanRequest): CanDecision {
  const { meters, localMeters, localPreference, policy, allowUnknown, owner, now, includeOwnerReservations = false } = request;
  const blocked = meters.map((meter) => store.dispatchBlockForMeter(meter, now) ?? store.dispatchBlockForPrincipal(meter.split(":")[0])).find(Boolean);
  if (blocked) return { allowed: false, meter: meters[0], state: "FREEZE", reason: blocked, meters: [{ meter: meters[0], state: "FREEZE", reason: blocked }] };
  const rows = new Map([...new Set([...meters, ...localMeters])].map((meter) => [meter, store.latestPerWindow(meter)]));
  const burn = store.burnRateFor([...rows.values()].flat(), now);
  const enriched = new Map([...rows].map(([meter, list]) => [meter, withPaceInfo(list, burn, now)]));
  return canRouteWithLeases(meters, localMeters, enriched, localPreference, policy, allowUnknown, store.leases(undefined, true, now), owner, now, includeOwnerReservations);
}
