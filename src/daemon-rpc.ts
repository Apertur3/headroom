import { readPolicy, readRouting } from "./config.js";
import { selectCurrentReadings } from "./current-readings.js";
import { readDashboardStore } from "./dashboard-data.js";
import type { PollResult } from "./collector.js";
import { canRouteWithLeases, unknownMeterPrincipals, type CanDecision, type Policy } from "./policy.js";
import { parseCreditExpiry } from "./credits.js";
import { withPaceInfo } from "./pace.js";
import { admitCanCost, fillFor, gateFor, planFor, rateLines, type GateOutcome, type RateLine } from "./orchestrator-reads.js";
import { windowNeedMinutes, type GateNeed } from "./pacing.js";
import { disabledPrincipalForMeter, disabledPrincipalReason, isAccountEnabled, isLocalAccount, type Account, type Observation } from "./types.js";
import type { HeadroomStore } from "./store.js";

export type RpcParams = Record<string, unknown>;

export interface DaemonRpcContext {
  readonly store: HeadroomStore;
  readonly accounts: Account[];
  currentAccounts(): Promise<Account[]>;
  poll(principal: string | undefined, forced: boolean): Promise<PollResult | { rate_limited: true }>;
  servedStatus(policy: Policy, now: Date): Observation[];
  auditQuietly(caller: string, method: string, subject: string | null, outcome: string): void;
  health(): Record<string, unknown> | Promise<Record<string, unknown>>;
}

export type RpcDispatchOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: number; message: string; subject: string | null };

export type RpcDispatchResult = RpcDispatchOutcome | Promise<RpcDispatchOutcome>;

function ok(result: unknown): RpcDispatchOutcome { return { ok: true, result }; }
function reject(code: number, message: string, subject: string | null = null): RpcDispatchOutcome { return { ok: false, code, message, subject }; }

function parseResetWindows(value: unknown): Array<Pick<Observation, "meter_id" | "window" | "resets_at">> {
  const candidates = Array.isArray(value) ? value : [];
  return candidates.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as { meter_id?: unknown; minutes?: unknown; resets_at?: unknown };
    if (typeof candidate.meter_id !== "string" || (typeof candidate.minutes !== "number" && candidate.minutes !== null)) return [];
    return [{ meter_id: candidate.meter_id, window: candidate.minutes === null ? null : { kind: "rolling" as const, minutes: candidate.minutes, enforcement: "hard" as const }, resets_at: typeof candidate.resets_at === "string" ? candidate.resets_at : null }];
  });
}

/** Build a capacity decision from the current SQLite snapshot. The caller
 * may invoke this inside HeadroomStore.admitAndStartLeases, where its lease
 * reads and the following reservation are protected by one write lock. */
function canDecision(store: HeadroomStore, meters: string[], accounts: Account[], localPreference: "fallback" | "prefer" | "never", policy: Policy, allowUnknown: boolean, owner: string, now: Date, includeOwnerReservations = false): CanDecision {
  const blocked = meters.map((meter) => store.dispatchBlockForMeter(meter, now) ?? store.dispatchBlockForPrincipal(meter.split(":")[0])).find(Boolean);
  if (blocked) return { allowed: false, meter: meters[0], state: "FREEZE", reason: blocked, meters: [{ meter: meters[0], state: "FREEZE", reason: blocked }] };
  const localMeters = accounts.filter(isLocalAccount).filter(isAccountEnabled).map((account) => `${account.name}:capacity`);
  const allMeters = [...new Set([...meters, ...localMeters])];
  const rows = new Map(allMeters.map((meter) => [meter, store.latestPerWindow(meter)]));
  const burn = store.burnRateFor([...rows.values()].flat(), now);
  const enriched = new Map([...rows].map(([meter, list]) => [meter, withPaceInfo(list, burn, now)]));
  return canRouteWithLeases(meters, localMeters, enriched, localPreference, policy, allowUnknown, store.leases(undefined, true, now), owner, now, includeOwnerReservations);
}

/** For a lease call the audit row also names the owner and meter, since
 * `caller` alone (the peer pid/argv[1] the client reports at every
 * request, see callerFrom) does not identify which lease was touched. */
export function auditSubjectFor(method: string, params: RpcParams): string | null {
  return method === "lease_start" ? `${typeof params.owner === "string" ? params.owner : "?"}:${typeof params.meter_id === "string" ? params.meter_id : "?"}`
    : method === "lease_end" ? `${typeof params.owner === "string" ? params.owner : "?"}:${typeof params.id === "string" ? params.id : "?"}`
    : method === "heartbeat_beat" || method === "heartbeat_stop" ? (typeof params.owner === "string" ? params.owner : "?")
    : method === "timer_set" || method === "timer_clear" ? `${typeof params.owner === "string" ? params.owner : "?"}:${typeof params.name === "string" ? params.name : "?"}`
    : typeof params.principal === "string" ? params.principal : typeof params.meter === "string" ? params.meter : null;
}

function handleCan(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const action = typeof params.action_class === "string" ? params.action_class : "";
  if (typeof params.owner !== "string" || !params.owner.trim()) return reject(-32602, "owner is required");
  const owner = params.owner;
  return (async (): Promise<RpcDispatchOutcome> => {
    const routing = await readRouting();
    if (!routing.present) return reject(-32602, "No routing.toml configured; create ~/.headroom/routing.toml with a [consumes] section");
    const meters = routing.consumes[action];
    if (!meters) return reject(-32602, `Unknown action class: ${action || "(missing)"}`, action || null);
    const accounts = await ctx.currentAccounts();
    const unknownMeters = unknownMeterPrincipals(meters, new Set(accounts.map((item) => item.name)));
    if (unknownMeters.length) return reject(-32602, `Routing action class ${action} names unknown meter(s): ${unknownMeters.join(", ")}`, action);
    const disabledMeter = meters.find((meter) => disabledPrincipalForMeter(accounts, meter) !== undefined);
    if (disabledMeter) {
      const reason = disabledPrincipalReason(disabledPrincipalForMeter(accounts, disabledMeter)!);
      return ok({ allowed: false, meter: disabledMeter, state: "UNKNOWN", reason, meters: meters.map((meter) => ({ meter, state: "UNKNOWN", reason })) } satisfies CanDecision);
    }
    await ctx.poll(undefined, false);
    const policy = await readPolicy();
    const now = new Date();
    return ok(canDecision(ctx.store, meters, accounts, routing.local_preference, policy, params.allow_unknown === true, owner, now));
  })();
}

function handleCanLease(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const action = typeof params.action_class === "string" ? params.action_class : "";
  const owner = typeof params.owner === "string" ? params.owner.trim() : "";
  const expected = typeof params.expected_percent === "number" ? params.expected_percent : null;
  const ttl = typeof params.ttl_ms === "number" ? params.ttl_ms : 30 * 60_000;
  if (!owner) return reject(-32602, "owner is required");
  if (expected === null || !Number.isFinite(expected) || expected < 0 || expected > 100) return reject(-32602, "expected_percent must be 0 through 100");
  return (async (): Promise<RpcDispatchOutcome> => {
    const routing = await readRouting();
    if (!routing.present) return reject(-32602, "No routing.toml configured; create ~/.headroom/routing.toml with a [consumes] section");
    const meters = routing.consumes[action];
    if (!meters) return reject(-32602, `Unknown action class: ${action || "(missing)"}`, action || null);
    const accounts = await ctx.currentAccounts();
    const unknownMeters = unknownMeterPrincipals(meters, new Set(accounts.map((item) => item.name)));
    if (unknownMeters.length) return reject(-32602, `Routing action class ${action} names unknown meter(s): ${unknownMeters.join(", ")}`, action);
    const disabledMeter = meters.find((meter) => disabledPrincipalForMeter(accounts, meter) !== undefined);
    if (disabledMeter) {
      const reason = disabledPrincipalReason(disabledPrincipalForMeter(accounts, disabledMeter)!);
      return ok({ decision: { allowed: false, meter: disabledMeter, state: "UNKNOWN", reason, meters: meters.map((meter) => ({ meter, state: "UNKNOWN", reason })) }, leases: [] });
    }
    // Refreshes may happen before the transaction; the transaction is
    // deliberately only the local decision plus lease write, never a
    // credential-backed network request.
    await ctx.poll(undefined, false);
    const policy = await readPolicy();
    const now = new Date();
    const admitted = ctx.store.admitAndStartLeases(() => {
      const raw = canDecision(ctx.store, meters, accounts, routing.local_preference, policy, params.allow_unknown === true, owner, now, true);
      const localMeters = accounts.filter(isLocalAccount).filter(isAccountEnabled).map((account) => `${account.name}:capacity`);
      return admitCanCost(ctx.store, raw, localMeters.includes(raw.meter) ? [raw.meter] : meters, policy, expected, now);
    }, owner, (admittedDecision) => {
      const localMeters = accounts.filter(isLocalAccount).filter(isAccountEnabled).map((account) => `${account.name}:capacity`);
      return localMeters.includes(admittedDecision.meter) ? [admittedDecision.meter] : meters;
    }, expected, ttl, `can:${action}`, now, action);
    return ok({ decision: admitted.decision, leases: admitted.leases });
  })();
}

async function handleLeaseStart(params: RpcParams, ctx: DaemonRpcContext): Promise<RpcDispatchOutcome> {
  const owner = typeof params.owner === "string" ? params.owner : "";
  const meter = typeof params.meter_id === "string" ? params.meter_id : "";
  const expected = typeof params.expected_percent === "number" ? params.expected_percent : null;
  const ttl = typeof params.ttl_ms === "number" ? params.ttl_ms : 30 * 60_000;
  const actionClass = typeof params.action_class === "string" && params.action_class.trim() ? params.action_class.trim() : null;
  const disabled = disabledPrincipalForMeter(await ctx.currentAccounts(), meter);
  if (disabled) return reject(-32000, disabledPrincipalReason(disabled), meter);
  return ok(ctx.store.startLease(owner, meter, expected, ttl, typeof params.note === "string" ? params.note : null, new Date(), actionClass));
}

function handleLeaseEnd(params: RpcParams, caller: string, ctx: DaemonRpcContext): RpcDispatchOutcome {
  if (typeof params.id !== "string") return reject(-32602, "lease id is required");
  if (typeof params.owner !== "string" || !params.owner.trim()) return reject(-32602, "owner is required");
  const result = ctx.store.endLease(params.id, params.owner, params.force === true);
  if (params.force === true && (result as { owner: string }).owner !== params.owner) {
    const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim().slice(0, 200) : "(no reason given)";
    ctx.auditQuietly(caller, "lease_force_end", `${params.owner}->${(result as { owner: string }).owner}:${params.id} reason=${reason}`, "ok");
  }
  return ok(result);
}

function handleHeartbeatBeat(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchOutcome {
  const owner = typeof params.owner === "string" ? params.owner : "";
  const intervalMs = typeof params.interval_ms === "number" ? params.interval_ms : Number.NaN;
  if (!owner.trim()) return reject(-32602, "owner is required");
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return reject(-32602, "interval_ms must be positive", owner);
  const resumeSentence = params.resume_sentence === null ? null : typeof params.resume_sentence === "string" ? params.resume_sentence : undefined;
  return ok(ctx.store.heartbeatBeat(owner, intervalMs, resumeSentence, new Date()));
}

function handleTimerSet(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchOutcome {
  const owner = typeof params.owner === "string" ? params.owner : "";
  const timerName = typeof params.name === "string" ? params.name : "";
  const at = typeof params.at === "string" ? params.at : "";
  const action = typeof params.action === "string" ? params.action : "";
  const ifMissed = params.if_missed === "drop" ? "drop" : "notify";
  if (!owner.trim() || !timerName.trim()) return reject(-32602, "owner and name are required");
  if (!action.trim()) return reject(-32602, "action is required", `${owner}:${timerName}`);
  if (!Number.isFinite(Date.parse(at))) return reject(-32602, "at must be a valid ISO instant", `${owner}:${timerName}`);
  return ok(ctx.store.setTimer(owner, timerName, at, action, ifMissed, new Date()));
}

async function handleRate(params: RpcParams, ctx: DaemonRpcContext): Promise<RpcDispatchOutcome> {
  const meter = typeof params.meter === "string" ? params.meter : undefined;
  const minutes = typeof params.minutes === "number" && params.minutes > 0 ? params.minutes : 30;
  const owner = typeof params.owner === "string" && params.owner.trim() ? params.owner.trim() : undefined;
  const accounts = await ctx.currentAccounts();
  const disabled = meter ? disabledPrincipalForMeter(accounts, meter) : undefined;
  if (disabled) {
    // Same documented bare RateLine[] array `rate` always returns
    // (docs/json-contract.md) -- a synthetic UNKNOWN line, not a
    // JSON-RPC error -- so the daemon, CLI, and direct paths agree.
    return ok([{ meter: meter!, window_minutes: null, used_percent: null, burn_percent_per_hour: null, empty_in_seconds: null, resets_at: null, reason: disabledPrincipalReason(disabled) }] satisfies RateLine[]);
  }
  return ok(rateLines(ctx.store, meter, minutes, new Date(), owner, typeof params.need === "string" ? params.need : undefined, {
    enabledPrincipalIds: meter ? undefined : new Set(accounts.filter(isAccountEnabled).map((account) => account.name)),
  }));
}

function handleCreditsSet(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const principal = typeof params.principal === "string" ? params.principal.trim() : "";
  const available = params.available;
  if (!principal) return reject(-32602, "principal is required");
  if (!Number.isFinite(available) || typeof available !== "number" || available < 0 || !Number.isInteger(available)) return reject(-32602, "available must be a non-negative whole number", principal);
  if (typeof params.expires !== "string") return reject(-32602, "expires is required", principal);
  const rawExpires = params.expires;
  return (async (): Promise<RpcDispatchOutcome> => {
    const account = (await ctx.currentAccounts()).find((item) => item.name === principal);
    if (!account) return reject(-32602, `unknown principal: ${principal}`, principal);
    if (!isAccountEnabled(account)) return reject(-32602, disabledPrincipalReason(account.name), principal);
    let expires: string;
    try { expires = parseCreditExpiry(rawExpires); }
    catch (error) { return reject(-32602, error instanceof Error ? error.message : "invalid expiry", principal); }
    ctx.store.recordManualCredits(principal, available, expires);
    // Audited once, by the common `ok` audit after the switch (it
    // already reads params.principal for the subject) -- a case-local
    // audit here would double the row for this RPC only.
    return ok(ctx.store.credits().find((item) => item.meter === `${principal}:credits`)!);
  })();
}

function handleCreditsClear(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const principal = typeof params.principal === "string" ? params.principal.trim() : "";
  if (!principal) return reject(-32602, "principal is required");
  return (async (): Promise<RpcDispatchOutcome> => {
    const account = (await ctx.currentAccounts()).find((item) => item.name === principal);
    if (!account) return reject(-32602, `unknown principal: ${principal}`, principal);
    if (!isAccountEnabled(account)) return reject(-32602, disabledPrincipalReason(account.name), principal);
    ctx.store.clearManualCredits(principal);
    // See credits_set above: the common `ok` audit below covers this too.
    return ok(ctx.store.credits().find((item) => item.meter === `${principal}:credits`)!);
  })();
}

function handlePlan(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const meter = typeof params.meter === "string" ? params.meter : "";
  if (!meter) return reject(-32602, "meter is required");
  if (params.target_points !== undefined && (typeof params.target_points !== "number" || !Number.isFinite(params.target_points) || params.target_points < 0)) return reject(-32602, "target_points must be a non-negative number", meter);
  return (async (): Promise<RpcDispatchOutcome> => {
    const disabled = disabledPrincipalForMeter(await ctx.currentAccounts(), meter);
    if (disabled) {
      // Same documented { meter, error, notices } failure shape `plan`
      // always returns (docs/json-contract.md), not a JSON-RPC error,
      // so the daemon, CLI, and direct paths agree.
      return ok({ meter, error: disabledPrincipalReason(disabled), notices: [] });
    }
    const policy = await readPolicy();
    const reserve = typeof params.reserve_percent === "number" ? params.reserve_percent : policy.freeze_reserve_pct;
    return ok(planFor(ctx.store, meter, reserve, new Date(), policy.staleness_minutes, policy.reserve, typeof params.need === "string" ? params.need : undefined, typeof params.target_points === "number" ? params.target_points : undefined, policy.reserve_meta, policy.policy_mtime));
  })();
}

function handleGate(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const meter: string | string[] | undefined = typeof params.meter === "string" ? params.meter
    : Array.isArray(params.meter) ? params.meter.filter((item): item is string => typeof item === "string")
    : undefined;
  const rawNeeds = Array.isArray(params.needs) ? params.needs : [];
  const needs: GateNeed[] = rawNeeds.flatMap((item) => {
    const candidate = item as { window?: unknown; points?: unknown };
    return typeof candidate.window === "string" && windowNeedMinutes(candidate.window) !== undefined && typeof candidate.points === "number" ? [{ window: candidate.window, points: candidate.points }] : [];
  });
  if (!needs.length) return reject(-32602, "needs is required");
  if (params.allowance !== undefined && params.allowance !== "pro_rata" && params.allowance !== "fill") return reject(-32602, "allowance must be pro_rata or fill");
  const allowance = params.allowance;
  if (params.cap_percent !== undefined && (typeof params.cap_percent !== "number" || !Number.isFinite(params.cap_percent) || params.cap_percent < 0 || params.cap_percent > 100)) return reject(-32602, "cap_percent must be 0 through 100");
  if (params.duration_minutes !== undefined && (typeof params.duration_minutes !== "number" || !Number.isFinite(params.duration_minutes) || params.duration_minutes <= 0)) return reject(-32602, "duration_minutes must be greater than 0");
  return (async (): Promise<RpcDispatchOutcome> => {
    const targetMeters = meter === undefined ? [] : Array.isArray(meter) ? meter : [meter];
    const accounts = await ctx.currentAccounts();
    const disabled = targetMeters.map((item) => disabledPrincipalForMeter(accounts, item)).find((item): item is string => item !== undefined);
    if (disabled) {
      // Same documented refused GateOutcome shape `gate` always
      // returns (docs/json-contract.md: allowed, reason,
      // meters_checked, unknown, notices), not a JSON-RPC error, so
      // the daemon, CLI, and direct paths agree.
      return ok({ allowed: false, reason: disabledPrincipalReason(disabled), unknown: true, meters_checked: targetMeters, notices: [] } satisfies GateOutcome);
    }
    await ctx.poll(undefined, false);
    const policy = await readPolicy();
    const reserve = Math.max(policy.freeze_reserve_pct, typeof params.reserve_percent === "number" ? params.reserve_percent : policy.freeze_reserve_pct);
    const owner = typeof params.owner === "string" ? params.owner : undefined;
    const planShare = typeof params.plan_share_percent === "number" ? params.plan_share_percent : undefined;
    const actionClass = typeof params.action_class === "string" ? params.action_class : undefined;
    const routing = actionClass ? await readRouting() : undefined;
    return ok(gateFor(ctx.store, needs, meter, reserve, params.plan === true, new Date(), { owner, planSharePercent: planShare, actionClass, pacing: policy.pacing, allowance: allowance ?? policy.allowance, capPercent: typeof params.cap_percent === "number" ? params.cap_percent : undefined, durationMinutes: typeof params.duration_minutes === "number" ? params.duration_minutes : routing?.costs[actionClass ?? ""]?.duration_minutes, staleness_minutes: policy.staleness_minutes, reserves: policy.reserve, reserveMeta: policy.reserve_meta, policyMtime: policy.policy_mtime, enabledPrincipalIds: new Set(accounts.filter(isAccountEnabled).map((account) => account.name)) }));
  })();
}

function handleFill(params: RpcParams, ctx: DaemonRpcContext): RpcDispatchResult {
  const meter = typeof params.meter === "string" ? params.meter : "";
  if (!meter) return reject(-32602, "meter is required");
  if (params.allowance !== undefined && params.allowance !== "pro_rata" && params.allowance !== "fill") return reject(-32602, "allowance must be pro_rata or fill");
  const allowance = params.allowance;
  if (params.duration_minutes !== undefined && (typeof params.duration_minutes !== "number" || !Number.isFinite(params.duration_minutes) || params.duration_minutes <= 0)) return reject(-32602, "duration_minutes must be greater than 0");
  return (async (): Promise<RpcDispatchOutcome> => {
    const disabled = disabledPrincipalForMeter(await ctx.currentAccounts(), meter);
    if (disabled) {
      // Same documented { meter, error, notices } failure shape `fill`
      // always returns (docs/json-contract.md), not a JSON-RPC error,
      // so the daemon, CLI, and direct paths agree.
      return ok({ meter, error: disabledPrincipalReason(disabled), notices: [] });
    }
    const laneCost = typeof params.lane_cost_percent === "number" ? params.lane_cost_percent : undefined;
    const policy = await readPolicy();
    const weeklyReserve = typeof params.weekly_reserve_percent === "number" ? params.weekly_reserve_percent : policy.freeze_reserve_pct;
    const owner = typeof params.owner === "string" ? params.owner : undefined;
    const planShare = typeof params.plan_share_percent === "number" ? params.plan_share_percent : undefined;
    const actionClass = typeof params.action_class === "string" ? params.action_class : undefined;
    const routing = actionClass ? await readRouting() : undefined;
    return ok(await fillFor(ctx.store, meter, laneCost, weeklyReserve, new Date(), { owner, planSharePercent: planShare, actionClass, durationMinutes: typeof params.duration_minutes === "number" ? params.duration_minutes : routing?.costs[actionClass ?? ""]?.duration_minutes, pacing: policy.pacing, allowance: allowance ?? policy.allowance, staleness_minutes: policy.staleness_minutes, reserves: policy.reserve, reserveMeta: policy.reserve_meta, policyMtime: policy.policy_mtime, needWindow: typeof params.need === "string" ? params.need : undefined }));
  })();
}

export function dispatchDaemonRpc(method: string, params: RpcParams, caller: string, ctx: DaemonRpcContext): RpcDispatchResult {
  switch (method) {
    case "dashboard": return (async () => {
      const policy = await readPolicy();
      const now = new Date();
      const rows = selectCurrentReadings(ctx.store, { accounts: ctx.accounts, onlyConfigured: true });
      return ok(readDashboardStore(ctx.store, now, rows, policy));
    })();
    case "status": return (async () => {
      await ctx.poll(undefined, false);
      // The daemon's "status" RPC result stays the plain Observation[]
      // array it has always been -- the 1.x JSON contract forbids ever
      // turning it into an object -- so `disabled_principals` is derived
      // by the CLI/MCP layers from the registry instead of returned here.
      return ok(ctx.servedStatus(await readPolicy(), new Date()));
    })();
    case "plan_downgrades": return ok(ctx.store.planDowngrades(ctx.accounts.map((account) => account.name)));
    case "history": {
      const meter = typeof params.meter === "string" ? params.meter : "";
      const since = typeof params.since === "string" ? params.since : new Date(Date.now() - 86_400_000).toISOString();
      if (!meter) return reject(-32602, "meter is required");
      // Unlike can/gate/plan/fill/lease_start/rate, history cannot create
      // capacity for a disabled principal -- it only reads what was
      // already stored -- so it stays readable regardless of enabled.
      return ok(ctx.store.history(meter, since));
    }
    case "events": return ok(ctx.store.events(typeof params.since === "string" ? params.since : new Date(Date.now() - 86_400_000).toISOString()));
    case "models": return ok(ctx.store.knownModels(typeof params.principal === "string" ? params.principal : undefined));
    case "can": return handleCan(params, ctx);
    case "can_lease": return handleCanLease(params, ctx);
    case "lease_start": return handleLeaseStart(params, ctx);
    case "lease_end": return handleLeaseEnd(params, caller, ctx);
    case "leases": return ok(ctx.store.leases(undefined, true));
    case "heartbeat_beat": return handleHeartbeatBeat(params, ctx);
    case "heartbeat_stop": {
      const owner = typeof params.owner === "string" ? params.owner : "";
      if (!owner.trim()) return reject(-32602, "owner is required");
      return ok({ stopped: ctx.store.heartbeatStop(owner) });
    }
    case "heartbeats": return ok(ctx.store.heartbeats());
    case "timer_set": return handleTimerSet(params, ctx);
    case "timer_list": return ok(ctx.store.timers(typeof params.owner === "string" && params.owner.trim() ? params.owner.trim() : undefined));
    case "timer_clear": {
      const owner = typeof params.owner === "string" ? params.owner : "";
      const timerName = typeof params.name === "string" ? params.name : "";
      if (!owner.trim() || !timerName.trim()) return reject(-32602, "owner and name are required");
      return ok({ cleared: ctx.store.clearTimer(owner, timerName) });
    }
    case "refresh": return ctx.poll(typeof params.principal === "string" ? params.principal : undefined, true).then(ok);
    case "reset_seen": return ok(Object.fromEntries(ctx.store.resetSeenFor(parseResetWindows(params.windows))));
    case "free_reset_used": return ok(Object.fromEntries(ctx.store.freeResetUsedFor(parseResetWindows(params.windows))));
    case "cost": return ok(ctx.store.learnedCost(typeof params.action_class === "string" && params.action_class.trim() ? params.action_class.trim() : undefined));
    case "rate": return handleRate(params, ctx);
    case "spend": {
      const meter = typeof params.meter === "string" && params.meter.trim() ? params.meter.trim() : undefined;
      const owner = typeof params.owner === "string" && params.owner.trim() ? params.owner.trim() : undefined;
      const sinceValue = typeof params.since === "string" && params.since.trim() ? params.since.trim() : new Date(Date.now() - 86_400_000).toISOString();
      return ok(ctx.store.spendByOwner({ meter, owner, since: sinceValue }));
    }
    case "credits": return (async () => {
      const enabledPrincipalIds = new Set((await ctx.currentAccounts()).filter(isAccountEnabled).map((account) => account.name));
      return ok(ctx.store.credits(new Date()).filter((item) => enabledPrincipalIds.has(item.meter.split(":", 1)[0])));
    })();
    case "credits_set": return handleCreditsSet(params, ctx);
    case "credits_clear": return handleCreditsClear(params, ctx);
    case "plan": return handlePlan(params, ctx);
    case "gate": return handleGate(params, ctx);
    case "fill": return handleFill(params, ctx);
    case "health": {
      const health = ctx.health();
      return health instanceof Promise ? health.then(ok) : ok(health);
    }
    default: return reject(-32601, "Method not found");
  }
}
