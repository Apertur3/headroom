import { openStoreForDecision } from "../access.js";
import { decideCan, localCapacityMeters } from "../can-decision.js";
import { readPolicy, readRouting } from "../config.js";
import { buildCostEstimate, type CostEstimate, type LearnedCost, learnedCostText } from "../cost.js";
import { observeLocal } from "../engine/local.js";
import { checkHostHealth, type HostHealth, readHostGuardPolicy } from "../host-health.js";
import { withContract } from "../json-contract.js";
import { admitCanCost, pickDecidingObservation, withSuspendedReserves } from "../orchestrator-reads.js";
import { type CanDecision, reserveOnCan, unknownMeterPrincipals } from "../policy.js";
import { readAccounts } from "../registry.js";
import { clean } from "../security.js";
import { HeadroomStore } from "../store.js";
import { disabledPrincipalForMeter, disabledPrincipalReason, isAccountEnabled, isLocalAccount, type Lease } from "../types.js";
import { SERVED_FROM_CACHE } from "./gate.js";
import { option } from "./options.js";
import { cacheReadNotice, directReadNotice, requestDaemon, requestDaemonReadThrough, requireConfiguredAccounts, ttl, unwrapRpc } from "./shared.js";

export async function can(argv: string[]): Promise<number> {
  const action = argv[0];
  if (!action) throw new Error("Usage: headroom can <action-class> --owner <name> [--allow-unknown] [--expect <percent>] [--lease] [--ttl 30m] [--json]");
  const ownerAt = argv.indexOf("--owner");
  const owner = ownerAt >= 0 ? argv[ownerAt + 1] : undefined;
  if (!owner) throw new Error(`--owner is required, e.g. headroom can ${action} --owner <your-agent-name>`);
  const expectValue = option(argv, "--expect");
  const expectOverride = expectValue === undefined ? null : Number(expectValue);
  if (expectOverride !== null && (!Number.isFinite(expectOverride) || expectOverride < 0 || expectOverride > 100)) throw new Error("--expect must be 0 through 100");
  const leaseFlag = argv.includes("--lease");
  await requireConfiguredAccounts(2);
  const routing = await readRouting();
  if (!routing.present) throw new Error("No routing.toml configured; create ~/.headroom/routing.toml with a [consumes] section");
  const meters = routing.consumes[action];
  if (!meters) throw new Error(`Unknown action class: ${action}`);
  const accounts = await readAccounts();
  const unknownMeters = unknownMeterPrincipals(meters, new Set(accounts.map((item) => item.name)));
  if (unknownMeters.length) throw new Error(`Routing action class ${action} names unknown meter(s): ${unknownMeters.join(", ")}`);
  const disabledMeter = meters.find((meter) => disabledPrincipalForMeter(accounts, meter) !== undefined);
  if (disabledMeter) {
    const reason = disabledPrincipalReason(disabledPrincipalForMeter(accounts, disabledMeter)!);
    // The deciding meter is the one actually disabled, not whichever meter
    // happens to be first in the action class, and every requested meter is
    // reported (not just one) so a caller can see which one blocked it.
    const decision: CanDecision = { allowed: false, meter: disabledMeter, state: "UNKNOWN", reason, meters: meters.map((meter) => ({ meter, state: "UNKNOWN", reason })) };
    const host = await checkHostHealth(await readHostGuardPolicy());
    printCan(decision, buildCostEstimate(action, expectOverride, undefined, null), undefined, host, argv.includes("--json"));
    return 2;
  }

  const daemonParams = { action_class: action, allow_unknown: argv.includes("--allow-unknown"), owner };
  const canPolicy = await readPolicy();
  const localMeters = localCapacityMeters(accounts);
  const canRequest = { meters, localMeters, localPreference: routing.local_preference, allowUnknown: argv.includes("--allow-unknown"), owner };
  const leaseMeters = (candidate: CanDecision): string[] => localMeters.includes(candidate.meter) ? [candidate.meter] : meters;
  // `--lease` is a dispatch path (it can reserve capacity) and must stay
  // fail-closed exactly as before: only a plain advisory `can` (no --lease)
  // is eligible for the read-only cached fallback below.
  let request: unknown;
  let decision!: CanDecision;
  let servedFromCache = false;
  if (leaseFlag) {
    request = await requestDaemon("can", daemonParams);
    if (request !== undefined) decision = unwrapRpc(request) as CanDecision;
  } else {
    const outcome = await requestDaemonReadThrough("can", daemonParams);
    if (outcome.kind === "available") { request = outcome.result; decision = unwrapRpc(outcome.result) as CanDecision; }
    else if (outcome.kind === "cache") {
      servedFromCache = true;
      cacheReadNotice();
      const readStore = await HeadroomStore.openReadOnly();
      try { decision = decideCan(readStore, { ...canRequest, policy: canPolicy, now: new Date() }); }
      finally { readStore.close(); }
    }
  }
  if (decision === undefined) {
    directReadNotice();
    const { store: directStore, writable } = await openStoreForDecision();
    try {
      // With no daemon, `can` is also a direct read: refresh local state rather
      // than deciding a routing preference from an old queue-depth sample.
      if (writable) directStore.insertAll(await Promise.all(accounts.filter(isLocalAccount).filter(isAccountEnabled).map(observeLocal)));
      decision = decideCan(directStore, { ...canRequest, policy: canPolicy, now: new Date() });
      directStore.audit("cli", "can", action, decision.allowed ? "yes" : "no");
    } finally { directStore.close(); }
  }

  // The learned-cost/max-more/optional-lease report is a direct read
  // regardless of the daemon: it is advisory bookkeeping over the same
  // on-disk store the daemon also writes to, not a vendor call, so it never
  // needs a daemon round trip of its own (see store.ts's WAL comment on
  // safe concurrent direct reads).
  const store = leaseFlag ? await HeadroomStore.open() : (await openStoreForDecision(servedFromCache)).store;
  let cost: CostEstimate;
  let leasedId: string | undefined;
  try {
    const learned = store.learnedCost(action)[0];
    const deciding = pickDecidingObservation(store.latestPerWindow(decision.meter));
    const remaining = deciding?.quantity?.unit === "percent" ? deciding.quantity.remaining ?? (deciding.quantity.limit !== null ? deciding.quantity.limit - deciding.quantity.used : null) : null;
    cost = buildCostEstimate(action, expectOverride, learned as LearnedCost | undefined, remaining);
    if (leaseFlag && cost.expected_percent !== null && request === undefined) {
      // No daemon is present, so make the direct decision and its leases one
      // SQLite transaction. The first advisory `can` above may be stale by
      // now; only this recomputation decides whether a lease is created.
      const admissionNow = new Date();
      const admitted = store.admitAndStartLeases(() => {
        const raw = decideCan(store, { ...canRequest, policy: canPolicy, now: admissionNow, includeOwnerReservations: true });
        return admitCanCost(store, raw, leaseMeters(raw), canPolicy, cost.expected_percent, admissionNow);
      }, owner, leaseMeters, cost.expected_percent, ttl(option(argv, "--ttl")), `can:${action}`, admissionNow, action);
      decision = admitted.decision;
      leasedId = admitted.leases[0]?.id;
      if (admitted.leases.length) store.audit("cli", "lease_start", `${owner}:${admitted.leases.map((lease) => lease.meter_id).join(",")}`, "ok");
    } else if (!leaseFlag) {
      // A plain advisory can does not write a lease, but its expected action
      // still must fit above the deciding meter's protected reserve. A
      // reserve currently suspended by its own `unless:
      // "banked_reset_available"` withholds nothing this call.
      const reserves = withSuspendedReserves(store, canPolicy.reserve, canPolicy.reserve_meta, [decision.meter], canPolicy.staleness_minutes, new Date());
      decision = reserveOnCan(decision, reserves, remaining, cost.expected_percent, canPolicy.reserve_meta, canPolicy.policy_mtime);
    }
  } finally { store.close(); }

  if (leaseFlag && cost.expected_percent !== null && request !== undefined) {
    // A daemon-backed can must reserve in the daemon's own connection. Do
    // not fall back to a second local write if it disappears: that would turn
    // a failed atomic admission into the old check-then-lease race.
    const admitted = await requestDaemon("can_lease", { action_class: action, allow_unknown: argv.includes("--allow-unknown"), owner, expected_percent: cost.expected_percent, ttl_ms: ttl(option(argv, "--ttl")) });
    if (admitted === undefined) throw new Error("Headroom daemon became unavailable while reserving capacity; retry can --lease");
    const payload = unwrapRpc(admitted) as { decision: CanDecision; leases: Lease[] };
    decision = payload.decision;
    leasedId = payload.leases[0]?.id;
  }

  const host = await checkHostHealth(await readHostGuardPolicy());
  printCan(decision, cost, leasedId, host, argv.includes("--json"), servedFromCache);
  return decision.allowed ? 0 : 2;
}

export async function cost(argv: string[]): Promise<number> {
  const actionClass = argv[0] && !argv[0].startsWith("--") ? argv[0] : undefined;
  const asJson = argv.includes("--json");
  const request = await requestDaemon("cost", { action_class: actionClass });
  let items: LearnedCost[];
  if (request !== undefined) { items = unwrapRpc(request) as LearnedCost[]; }
  else {
    directReadNotice();
    const store = await HeadroomStore.open();
    try { items = store.learnedCost(actionClass); store.audit("cli", "cost", actionClass ?? null, "ok"); }
    finally { store.close(); }
  }
  if (asJson) { console.log(JSON.stringify(items)); return 0; }
  if (!items.length) { console.log(actionClass ? `no learned cost for ${actionClass} yet` : "no learned cost yet"); return 0; }
  for (const item of items) console.log(`${item.action_class}  ${learnedCostText(item)}`);
  return 0;
}

/**
 * policy.ts's meterDecision() already builds its own reason as
 * "<window label> STATE (<detail>)" for a window whose state has no bare
 * percentage to show (UNKNOWN, most commonly) -- a self-contained line, good
 * on its own (e.g. in `--json`, or a routing decision read straight from
 * `can`'s meters array). printCan's own template below wraps that same
 * reason a second time as "STATE (<reason>)", so a windowless failure (no
 * window label at all, printed as "-") came out doubled: "UNKNOWN (-
 * UNKNOWN (Codex rejected the token (401); run: codex login))". Strip the
 * redundant "<label> STATE (" .. ")" shell down to its inner detail before
 * printCan wraps it again, so the state appears exactly once. A reason that
 * was never wrapped that way (e.g. "no readings for X") passes through
 * unchanged.
 */
function dedupeStateReason(state: string, reason: string): string {
  const match = new RegExp(`^\\S+\\s+${state}\\s*\\((.*)\\)$`).exec(reason);
  return match ? match[1] : reason;
}

function printCan(decision: CanDecision, cost: CostEstimate, leasedId: string | undefined, host: HostHealth, asJson: boolean, servedFromCache = false): void {
  if (asJson) {
    // Additive only: absent unless this decision came from the read-only
    // cached fallback (a live daemon that would not answer health even after
    // one retry), so an existing caller matching on this object's shape sees
    // no change at all on the ordinary path.
    const cacheFields = servedFromCache ? SERVED_FROM_CACHE : {};
    console.log(JSON.stringify(withContract({ ...decision, cost, leased_id: leasedId ?? null, host, ...cacheFields })));
    return;
  }
  console.log(clean(`${decision.allowed ? "YES" : "NO"} ${decision.meter} ${decision.state} (${dedupeStateReason(decision.state, decision.reason)})`));
  for (const meter of decision.meters) console.log(clean(`  ${meter.meter} ${meter.state} (${dedupeStateReason(meter.state, meter.reason)})`));
  if (cost.expected_percent !== null) {
    const iqr = cost.iqr_low !== null && cost.iqr_high !== null ? ` (IQR ${cost.iqr_low.toFixed(1)}-${cost.iqr_high.toFixed(1)}%, n=${cost.sample_count})` : "";
    const maxMore = cost.max_more_before_reset === null ? "" : `; max ${cost.max_more_before_reset} more before reset at the current sustainable pace`;
    const bound = cost.source === "learned" && cost.basis === "upper_bound" ? "at most " : "";
    console.log(`cost: ${cost.source} ${bound}${cost.expected_percent.toFixed(1)}%${bound ? " (conservative)" : ""}${iqr}, confidence ${cost.confidence}${maxMore}`);
  }
  if (leasedId) console.log(`leased ${leasedId}`);
}
