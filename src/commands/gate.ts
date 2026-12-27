import { openStoreForDecision } from "../access.js";
import { budgetPlanLeases, parseBudgetPlan } from "../budget-plan.js";
import { readPolicy, readRouting } from "../config.js";
import { checkHostHealth, readHostGuardPolicy } from "../host-health.js";
import { withContract } from "../json-contract.js";
import { disabledMeterReason } from "../mcp.js";
import { fillFor, gateFor, planFor, routeFor, type RouteResult } from "../orchestrator-reads.js";
import { type FillClassFit, type GateNeed, parseGateNeed, waitForReset } from "../pacing.js";
import { unknownMeterPrincipals } from "../policy.js";
import { readAccounts } from "../registry.js";
import { formatResetsIn } from "../resets.js";
import { clean, readBoundedRegularFile } from "../security.js";
import { HeadroomStore } from "../store.js";
import { isLocalAccount, type Observation, type ProviderAccount } from "../types.js";
import { option } from "./options.js";
import { allowanceOption, boundedNumberOption, cacheReadNotice, directReadNotice, disabledMeterInList, requestDaemon, requestDaemonReadThrough, requireConfiguredAccounts, statusObservations, ttl, unwrapRpc } from "./shared.js";

export const SERVED_FROM_CACHE = { served_from: "cache", daemon: "unresponsive" } as const;

export const PLAN_IMPORT_HELP = "Usage: headroom plan import <file>";

/** `headroom plan import <file>`: turns a budget plan's declared shares into
 * ordinary advisory leases, so `gate --owner`, `route` and `spend` see the
 * agreed division without a second reservation mechanism of their own. */
async function planImport(argv: string[]): Promise<number> {
  const file = argv[0];
  if (!file || file.startsWith("--")) throw new Error(PLAN_IMPORT_HELP);
  const plan = parseBudgetPlan(await readBoundedRegularFile(file));
  const now = new Date();
  const planned = budgetPlanLeases(plan, now);
  if (!planned.length) { console.log(`no window in ${file} is still open; nothing imported`); return 0; }
  const store = await HeadroomStore.open();
  try {
    for (const lease of planned) {
      const created = store.startLease(lease.owner, lease.meter_id, lease.expect_percent, lease.ttl_ms, lease.note, now);
      console.log(`${created.id}  ${created.owner}  ${created.meter_id}  expect ${lease.expect_percent}%  expires ${created.expires_at}`);
    }
    store.audit("cli", "plan_import", file, `${planned.length} lease${planned.length === 1 ? "" : "s"}`);
  } finally { store.close(); }
  console.log(`imported ${planned.length} advisory lease${planned.length === 1 ? "" : "s"} from ${plan.windows.length} window${plan.windows.length === 1 ? "" : "s"}`);
  return 0;
}

export async function plan(argv: string[]): Promise<number> {
  if (argv[0] === "import") return planImport(argv.slice(1));
  const meter = option(argv, "--meter");
  if (!meter) throw new Error("Usage: headroom plan --meter <meter_id> --until reset [--reserve <percent>] [--target <points>] [--json]");
  const until = option(argv, "--until");
  if (until !== "reset") throw new Error("--until must be 'reset' (the only supported value)");
  const reserveValue = option(argv, "--reserve");
  if (reserveValue !== undefined && (!Number.isFinite(Number(reserveValue)) || Number(reserveValue) < 0 || Number(reserveValue) > 100)) throw new Error("--reserve must be 0 through 100");
  const targetValue = option(argv, "--target");
  const targetPoints = targetValue === undefined ? undefined : Number(targetValue);
  if (targetPoints !== undefined && (!Number.isFinite(targetPoints) || targetPoints < 0)) throw new Error("--target must be a non-negative number");
  const asJson = argv.includes("--json");
  const disabled = await disabledMeterReason(meter);
  const need = option(argv, "--need");
  if (need) parseGateNeed(`${need}:0`);
  let result: Awaited<ReturnType<typeof planFor>>;
  if (disabled) {
    // plan's own documented failure shape (docs/json-contract.md): `{ meter,
    // error, notices }`, always exit 0 -- the same data state a meter with
    // no weekly window at all already reports, not a one-off object/exit 2.
    result = { meter, error: disabled, notices: [] };
  } else {
    const request = await requestDaemonReadThrough("plan", { meter, reserve_percent: reserveValue === undefined ? undefined : Number(reserveValue), need, target_points: targetPoints });
    if (request.kind === "available") { result = unwrapRpc(request.result) as typeof result; }
    else {
      if (request.kind === "cache") cacheReadNotice(); else directReadNotice();
      const policy = await readPolicy();
      const reserve = reserveValue === undefined ? policy.freeze_reserve_pct : Number(reserveValue);
      const { store } = await openStoreForDecision(request.kind === "cache");
      try { result = planFor(store, meter, reserve, new Date(), policy.staleness_minutes, policy.reserve, need, targetPoints, policy.reserve_meta, policy.policy_mtime); store.audit("cli", "plan", meter, "ok"); } finally { store.close(); }
      if (request.kind === "cache") result = { ...result, ...SERVED_FROM_CACHE };
    }
  }
  if (asJson) { console.log(JSON.stringify(withContract(result))); return 0; }
  // planFor's only error path is an unreadable/never-seen meter (no weekly
  // window at all) -- that is a data state to report, not a CLI failure, so
  // it renders like status's own UNKNOWN line and exits 0 rather than 1.
  if ("error" in result) { console.log(`${result.meter}  UNKNOWN (${result.error})`); return 0; }
  const banked = result.banked;
  const bankedText = banked.lapsed
    ? `banked ${banked.available} expired${banked.expires_at ? ` ${banked.expires_at}` : ""} (${banked.source ?? "vendor"})`
    : `banked ${banked.available} available${banked.expires_at ? ` (expires ${banked.expires_at})` : ""}${banked.source ? ` (${banked.source})` : ""}`;
  const targetText = result.target ? `  target ${result.target.points}: ${result.target.fits_now ? "fits now" : result.target.resets_needed === null ? "cannot fit: each banked reset is fully reserved" : result.target.fits_with_banked ? `needs ${result.target.resets_needed} banked reset${result.target.resets_needed === 1 ? "" : "s"}` : `needs ${result.target.resets_needed} resets`}` : "";
  console.log(`${result.meter}  ${result.points_per_5h_window.toFixed(2)} pts/5h-window over ${result.remaining_5h_windows} window${result.remaining_5h_windows === 1 ? "" : "s"} (weekly remaining ${result.weekly_remaining_percent.toFixed(1)}%, reserve ${result.reserve_percent}%)  plan line ${result.plan_line_percent_per_hour.toFixed(2)}%/h  ${bankedText}${targetText}  ${result.advice.reason}${(result.notices ?? []).map((notice) => `\n${clean(notice)}`).join("")}`);
  return 0;
}

export async function gate(argv: string[]): Promise<number> {
  const ownerAt = argv.indexOf("--owner");
  const owner = ownerAt >= 0 ? argv[ownerAt + 1] : undefined;
  const usage = "Usage: headroom gate --need 5h:N [--need wk:N] (--meter <meter_id> | --class <action-class> | --model <slug>) --owner <name> [--plan] [--plan-share N] [--reserve N] [--cap N] [--duration <minutes>] [--allowance pro_rata|fill] [--json]";
  if (!owner) throw new Error(usage);
  const needs: GateNeed[] = [];
  for (let index = 0; index < argv.length; index += 1) if (argv[index] === "--need") needs.push(parseGateNeed(argv[index + 1] ?? ""));
  if (!needs.length) throw new Error("--need is required (5h:N or wk:N)");
  const meter = option(argv, "--meter");
  const actionClass = option(argv, "--class");
  const model = option(argv, "--model");
  const allowance = allowanceOption(option(argv, "--allowance"));
  const capPercent = boundedNumberOption(option(argv, "--cap"), "--cap", 0, 100);
  const durationMinutes = boundedNumberOption(option(argv, "--duration"), "--duration", 0, Infinity, true);
  const reserveValue = boundedNumberOption(option(argv, "--reserve"), "--reserve", 0, 100);
  // An omitted target used to fail closed silently over every known meter,
  // which read as a plain "NO" against whichever meter happened to sort
  // first rather than the one the caller actually meant.
  if (!meter && !actionClass && !model) throw new Error(usage);
  // An explicit --meter reads stored readings and needs no registry.
  if (!meter) await requireConfiguredAccounts(2);
  let target: string | string[] | undefined = meter;
  let actionDurationMinutes: number | undefined;
  if (!meter && actionClass) {
    const routing = await readRouting();
    const meters = routing.consumes[actionClass];
    if (!meters) throw new Error(`Unknown action class: ${actionClass}`);
    target = meters;
    actionDurationMinutes = routing.costs[actionClass]?.duration_minutes;
  } else if (actionClass) {
    actionDurationMinutes = (await readRouting()).costs[actionClass]?.duration_minutes;
  }
  // `--model fable` is a resolved shorthand for every configured Claude
  // principal's own `<principal>:fable` (or any other model-scoped) meter --
  // resolved here, client-side, so the daemon and MCP paths never need to
  // know the concept exists; they just see the same meter list `--meter`
  // would have given them directly.
  if (!meter && !actionClass && model) {
    const claudeAccounts = (await readAccounts()).filter((account): account is ProviderAccount => !isLocalAccount(account) && account.vendor === "claude");
    if (!claudeAccounts.length) throw new Error("--model requires at least one configured Claude principal");
    target = claudeAccounts.map((account) => `${account.name}:${model}`);
  }
  const usePlan = argv.includes("--plan");
  const planShareValue = option(argv, "--plan-share");
  const planSharePercent = planShareValue === undefined ? undefined : Number(planShareValue);
  if (planSharePercent !== undefined && (!Number.isFinite(planSharePercent) || planSharePercent < 0)) throw new Error("--plan-share must be a non-negative percent");
  const asJson = argv.includes("--json");
  const disabled = target ? await disabledMeterInList(Array.isArray(target) ? target : [target]) : undefined;
  const options = { owner, planSharePercent, actionClass, allowance, capPercent, durationMinutes: durationMinutes ?? actionDurationMinutes };
  let result: Awaited<ReturnType<typeof gateFor>>;
  if (disabled) {
    // gate's own documented refusal shape (docs/json-contract.md): `{
    // allowed, reason, meters_checked, unknown, notices }` -- exit 2, same
    // as any other refusal below, not a one-off object/field set.
    result = { allowed: false, reason: disabled.reason, unknown: true, meters_checked: Array.isArray(target) ? target : target ? [target] : [], notices: [] };
  } else {
    const request = await requestDaemonReadThrough("gate", { needs, meter: target, plan: usePlan, reserve_percent: reserveValue, owner, plan_share_percent: planSharePercent, action_class: actionClass, allowance, cap_percent: capPercent, duration_minutes: durationMinutes });
    if (request.kind === "available") { result = unwrapRpc(request.result) as typeof result; }
    else {
      if (request.kind === "cache") cacheReadNotice(); else directReadNotice();
      const policy = await readPolicy();
      const { store } = await openStoreForDecision(request.kind === "cache");
      const reserve = Math.max(policy.freeze_reserve_pct, reserveValue ?? policy.freeze_reserve_pct);
      try { result = gateFor(store, needs, target, reserve, usePlan, new Date(), { ...options, pacing: policy.pacing, allowance: allowance ?? policy.allowance, staleness_minutes: policy.staleness_minutes, reserves: policy.reserve, reserveMeta: policy.reserve_meta, policyMtime: policy.policy_mtime }); store.audit("cli", "gate", meter ?? (Array.isArray(target) ? target.join(",") : null), result.allowed ? "yes" : "no"); } finally { store.close(); }
      if (request.kind === "cache") result = { ...result, ...SERVED_FROM_CACHE };
    }
  }
  if (asJson) {
    const host = await checkHostHealth(await readHostGuardPolicy());
    console.log(JSON.stringify(withContract({ ...result, host })));
    return 0;
  }
  const targetLabel = meter ?? (Array.isArray(target) ? target.join(", ") : actionClass);
  // A refusal because the meter's own usage could not be read at all (an
  // unreadable/never-seen window) is a different state than a refusal
  // because a known usage does not fit the request -- render it the same way
  // status/rate/plan/fill do, rather than as a plain "NO".
  if (result.unknown) { console.log(clean(`${targetLabel}  UNKNOWN (${result.reason})`)); return result.allowed ? 0 : 2; }
  const lanesRemaining = result.lanes_remaining_for_class !== undefined ? ` (${result.lanes_remaining_for_class === null ? "lane count unknown for " + actionClass : `${result.lanes_remaining_for_class} more ${actionClass} fit`})` : "";
  console.log([`${result.allowed ? "YES" : "NO"} ${targetLabel} (${result.reason})${lanesRemaining}`, ...(result.notices ?? [])].map(clean).join("\n"));
  return result.allowed ? 0 : 2;
}

export async function wait(argv: string[]): Promise<number> {
  const meter = option(argv, "--meter");
  if (!meter || !argv.includes("--until-reset")) throw new Error("Usage: headroom wait --meter <meter_id> --until-reset [--max 6h]");
  const maxValue = option(argv, "--max");
  const disabled = await disabledMeterReason(meter);
  // wait has no --json and no data state of its own beyond the "resets_at
  // unknown" line below; render disabled the exact same way, exit 0 like
  // any other unknown reading rather than a distinct exit 2.
  if (disabled) { console.log(`${meter}  UNKNOWN (${disabled})`); return 0; }
  const maxMs = maxValue === undefined ? null : ttl(maxValue, "--max");
  // Set whenever a poll finds no windowed reading for this meter at all: the
  // meter's own latest reason (e.g. a pending Keychain grant), so the final
  // "unknown" outcome below can name why instead of a bare "resets_at
  // unknown". Kept from the last poll, since waitForReset stops polling as
  // soon as it decides there is nothing to wait on.
  let unknownReason: string | undefined;
  const getResetsAt = async (): Promise<string | null> => {
    const request = await requestDaemon("status");
    let observations: Observation[];
    if (request !== undefined) { observations = statusObservations(unwrapRpc(request)); }
    else {
      const store = await HeadroomStore.open();
      try { observations = store.latestPerWindow(meter); } finally { store.close(); }
    }
    const rows = observations.filter((item) => item.meter_id === meter && item.window?.kind !== "state" && item.window?.kind !== "count" && item.window?.minutes);
    const shortest = [...rows].sort((a, b) => (a.window?.minutes ?? Number.MAX_SAFE_INTEGER) - (b.window?.minutes ?? Number.MAX_SAFE_INTEGER))[0];
    if (!shortest) unknownReason = observations.find((item) => item.meter_id === meter)?.reason ?? undefined;
    return shortest?.resets_at ?? null;
  };
  const outcome = await waitForReset(getResetsAt, maxMs);
  if (outcome === "reset") { console.log(`${meter} reset`); return 0; }
  if (outcome === "timeout") { console.error(`timed out waiting for ${meter} to reset${maxValue ? ` after ${maxValue}` : ""}`); return 3; }
  // Not a CLI failure: the meter's reading itself is unknown, the same data
  // state status/rate/plan/gate/fill all report the same way, and exiting 0
  // like they do lets a caller distinguish "don't know yet" from a real error.
  console.log(`${meter}  UNKNOWN (${unknownReason ?? "resets_at unknown"})`);
  return 0;
}

export async function fill(argv: string[]): Promise<number> {
  const ownerAt = argv.indexOf("--owner");
  const owner = ownerAt >= 0 ? argv[ownerAt + 1] : undefined;
  const meter = option(argv, "--meter");
  if (!meter || !owner || !argv.includes("--until-reset")) throw new Error("Usage: headroom fill --meter <meter_id> --until-reset [--lane-cost <percent>] [--weekly-reserve <percent>] [--class <action-class>] [--duration <minutes>] [--allowance pro_rata|fill] --owner <name> [--json]");
  const laneCostValue = option(argv, "--lane-cost");
  const laneCost = laneCostValue === undefined ? undefined : Number(laneCostValue);
  if (laneCost !== undefined && (!Number.isFinite(laneCost) || laneCost <= 0)) throw new Error("--lane-cost must be a positive percent");
  const weeklyReserveValue = option(argv, "--weekly-reserve");
  if (weeklyReserveValue !== undefined && (!Number.isFinite(Number(weeklyReserveValue)) || Number(weeklyReserveValue) < 0 || Number(weeklyReserveValue) > 100)) throw new Error("--weekly-reserve must be 0 through 100");
  const planShareValue = option(argv, "--plan-share");
  const planSharePercent = planShareValue === undefined ? undefined : Number(planShareValue);
  if (planSharePercent !== undefined && (!Number.isFinite(planSharePercent) || planSharePercent < 0)) throw new Error("--plan-share must be a non-negative percent");
  const actionClass = option(argv, "--class");
  const allowance = allowanceOption(option(argv, "--allowance"));
  const durationMinutes = boundedNumberOption(option(argv, "--duration"), "--duration", 0, Infinity, true);
  const actionDurationMinutes = actionClass ? (await readRouting()).costs[actionClass]?.duration_minutes : undefined;
  const asJson = argv.includes("--json");
  const disabled = await disabledMeterReason(meter);
  const need = option(argv, "--need"); if (need) parseGateNeed(`${need}:0`);
  let result: Awaited<ReturnType<typeof fillFor>>;
  if (disabled) {
    // fill's own documented failure shape (docs/json-contract.md): `{
    // meter, error, notices }`, exit 0 -- the same data state a meter with
    // no enforced window at all already reports, not a one-off object/exit 2.
    result = { meter, error: disabled, notices: [] };
  } else {
    const request = await requestDaemonReadThrough("fill", { meter, lane_cost_percent: laneCost, weekly_reserve_percent: weeklyReserveValue === undefined ? undefined : Number(weeklyReserveValue), owner, plan_share_percent: planSharePercent, action_class: actionClass, allowance, duration_minutes: durationMinutes, need });
    if (request.kind === "available") { result = unwrapRpc(request.result) as typeof result; }
    else {
      if (request.kind === "cache") cacheReadNotice(); else directReadNotice();
      const policy = await readPolicy();
      const weeklyReserve = weeklyReserveValue === undefined ? policy.freeze_reserve_pct : Number(weeklyReserveValue);
      const { store } = await openStoreForDecision(request.kind === "cache");
      try { result = await fillFor(store, meter, laneCost, weeklyReserve, new Date(), { owner, planSharePercent, actionClass, durationMinutes: durationMinutes ?? actionDurationMinutes, pacing: policy.pacing, allowance: allowance ?? policy.allowance, staleness_minutes: policy.staleness_minutes, reserves: policy.reserve, reserveMeta: policy.reserve_meta, policyMtime: policy.policy_mtime, needWindow: need }); store.audit("cli", "fill", meter, "ok"); } finally { store.close(); }
      if (request.kind === "cache") result = { ...result, ...SERVED_FROM_CACHE };
    }
  }
  if (asJson) { console.log(JSON.stringify(withContract(result))); return 0; }
  // fillFor's only error path is an unreadable/never-seen meter (no enforced
  // window at all) -- a data state to report, not a CLI failure, so it
  // renders like status's own UNKNOWN line and exits 0 rather than 1 or 2.
  if ("error" in result) { console.log(`${result.meter}  UNKNOWN (${result.error})`); return 0; }
  const timeLeft = result.resets_in_seconds === null ? "?" : formatResetsIn(result.resets_in_seconds);
  if (result.lanes) console.log(`${result.meter}  ${result.window_used} window  ${result.lanes.lanes} lanes, ${result.lanes.points_used.toFixed(1)}% used, time left ${timeLeft} (${result.lanes.reason})`);
  else console.log(`${result.meter}  ${result.window_used} window  lanes unknown (${result.lanes_error}); time left ${timeLeft}`);
  for (const text of [...(result.classes as FillClassFit[]).map((item) => `  ${item.action_class}: ${item.percent} pts, ${item.duration_minutes} min, fits ${item.fits}x`), ...(result.notices ?? [])]) console.log(clean(text));
  return result.lanes && result.lanes.lanes > 0 ? 0 : 2;
}

/**
 * Direct read only, deliberately: unlike status/can/gate/fill, `route` is a
 * deliberate, occasional operator (or orchestrator) call before dispatching
 * one lane, not a hot path a daemon needs to cache -- so it always opens its
 * own store rather than adding a daemon RPC case and an MCP forwarding path
 * for a command this infrequent.
 */
export async function route(argv: string[]): Promise<number> {
  const ownerAt = argv.indexOf("--owner");
  const owner = ownerAt >= 0 ? argv[ownerAt + 1] : undefined;
  const actionClass = option(argv, "--class");
  const usage = "Usage: headroom route --class <action-class> --owner <name> [--allow-unknown] [--json]";
  if (!owner || !actionClass) throw new Error(usage);
  await requireConfiguredAccounts(2);
  const routing = await readRouting();
  if (!routing.present) throw new Error("No routing.toml configured; create ~/.headroom/routing.toml with a [consumes] section");
  const meters = routing.consumes[actionClass];
  if (!meters) throw new Error(`Unknown action class: ${actionClass}`);
  const accounts = await readAccounts();
  const unknownMeters = unknownMeterPrincipals(meters, new Set(accounts.map((item) => item.name)));
  if (unknownMeters.length) throw new Error(`Routing action class ${actionClass} names unknown meter(s): ${unknownMeters.join(", ")}`);
  const policy = await readPolicy();
  const store = await HeadroomStore.open();
  let result: RouteResult;
  try {
    result = routeFor(store, meters, accounts, policy, argv.includes("--allow-unknown"), new Date(), owner);
    store.audit("cli", "route", actionClass, result.principal ? "yes" : "no");
  } finally { store.close(); }
  if (argv.includes("--json")) { console.log(JSON.stringify(withContract(result))); return result.principal ? 0 : 2; }
  if (!result.principal) {
    console.log(clean(`no principal fits ${actionClass} (${result.reason})`));
    for (const candidate of result.candidates) console.log(clean(`  ${candidate.principal} ${candidate.state} (${candidate.reason})`));
    return 2;
  }
  const environment = Object.entries(result.environment).map(([key, value]) => `${key}=${value}`).join(" ");
  console.log(clean(`${result.principal}${environment ? ` ${environment}` : ""}  (${result.reason})`));
  return 0;
}
