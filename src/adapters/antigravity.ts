import { redact } from "../security.js";
import type { Observation, ProviderAccount } from "../types.js";
import { antigravityLaneObservations, classifyAntigravityLanes } from "../antigravity-lanes.js";

const SOURCE = "remote:antigravity";

/** Every lane failed with one reason: the classifier's `error` state, so a
 * whole-meter failure reads the same from the remote and the local path. */
export function failedAntigravityObservations(account: ProviderAccount, reason: string, now: string, source = SOURCE): Observation[] {
  return antigravityLaneObservations(classifyAntigravityLanes({ kind: "error", error: redact(reason) }), account.name, { now, source });
}
