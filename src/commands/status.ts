import { claudeStatuslineNotice } from "../adapters/claude-statusline.js";
import { claudeGrantGate, claudeResponseShape, syncClaudeProbeState } from "../adapters/claude.js";
import { codexResponseShape } from "../adapters/codex.js";
import { GEMINI_RETIRED_REASON } from "../adapters/gemini.js";
import { pollAccounts } from "../collector.js";
import { readPolicy } from "../config.js";
import { withCreditsLapsed } from "../credits.js";
import { disabledPrincipalNames, readCurrentReadings, storedReadingPrincipals } from "../current-readings.js";
import { normalizeDaemonTimers, validateDaemonHeartbeats, withContract } from "../json-contract.js";
import { checkModelAvailability } from "../model-catalog.js";
import { headroomHome } from "../paths.js";
import { readAccounts, readAccountsOrEmpty } from "../registry.js";
import { clean } from "../security.js";
import { modelTokenShare } from "../session-logs.js";
import { normalizeUnmarkedDaemonStatus } from "../status-normalization.js";
import { formatReset, renderStatus, STATUS_VIEW_FLAGS, statusViewOptions } from "../status-view.js";
import { HeadroomStore } from "../store.js";
import { type PlanDowngrade } from "../store-limits.js";
import { type Account, disabledPrincipalReason, type Heartbeat, isAccountEnabled, isLocalAccount, type Lease, type Observation, type ProviderAccount, type Timer } from "../types.js";
import { updateNoticeLine } from "../update.js";
import { SERVED_FROM_CACHE } from "./gate.js";
import { option } from "./options.js";
import { cacheReadNotice, directReadNotice, NO_ACCOUNTS_MESSAGE, requestDaemon, requestDaemonReadThrough, statusObservations, unwrapAdditiveRpc, unwrapRpc } from "./shared.js";

export interface ThresholdWindow {
  meter_id: string;
  window_minutes: number | null;
  used_percent: number | null;
  crossed: boolean;
  blocking: boolean;
  freshness: Observation["freshness"];
}

export function thresholdReport(observations: Observation[], threshold: number): ThresholdWindow[] {
  return observations.map((item) => {
    const used = item.quantity?.unit === "percent" ? item.quantity.used : null;
    const crossed = item.freshness !== "not_enforced" && used !== null && used >= threshold;
    const blocking = item.freshness !== "not_enforced" && (item.freshness !== "fresh" || crossed);
    return { meter_id: item.meter_id, window_minutes: item.window?.minutes ?? null, used_percent: used, crossed, blocking, freshness: item.freshness };
  });
}

/**
 * `headroom --principal X --models`: a best-effort LOCAL estimate of
 * per-model token share over the current 5h window, read straight from
 * Claude Code's own session logs (never a vendor call). The vendor's own
 * `/usage` percentages cannot be split by model at all -- this is a token
 * count, not a percent-of-limit figure, and is always labeled `estimated`
 * for exactly that reason. See docs/concepts.md.
 */
async function printModelShare(principal: string | undefined, asJson: boolean): Promise<number> {
  if (!principal) throw new Error("--models requires --principal <id>");
  const accounts = await readAccounts();
  const account = accounts.find((item) => item.name === principal);
  if (!account || isLocalAccount(account) || account.vendor !== "claude") throw new Error(`--models requires a configured Claude principal (got ${principal})`);
  if (!isAccountEnabled(account)) throw new Error(disabledPrincipalReason(account.name));
  const now = new Date();
  // Best effort: prefer the stored <principal>:all 5h window's own resets_at
  // (whatever the vendor last reported) as the window boundary; fall back to
  // a flat trailing 5 hours when nothing has ever been read for this meter.
  let since = new Date(now.getTime() - 5 * 3_600_000);
  try {
    const store = await HeadroomStore.open();
    try {
      const row = store.latestPerWindow(`${principal}:all`).find((item) => item.window?.minutes === 300);
      if (row?.resets_at) { const reset = Date.parse(row.resets_at); if (Number.isFinite(reset)) since = new Date(Math.max(0, reset - 300 * 60_000)); }
    } finally { store.close(); }
  } catch { /* no store yet: keep the flat trailing-5h fallback */ }
  const shares = await modelTokenShare(account.location, since, now);
  const totalTokens = shares.reduce((sum, item) => sum + item.input_tokens + item.output_tokens, 0);
  if (asJson) {
    console.log(JSON.stringify(withContract({
      principal, truth: "estimated", source: "local session logs", window_start: since.toISOString(), window_end: now.toISOString(),
      models: shares.map((item) => ({ ...item, share_percent: totalTokens > 0 ? Math.round(((item.input_tokens + item.output_tokens) / totalTokens) * 1000) / 10 : 0 })),
    })));
    return 0;
  }
  if (!shares.length || totalTokens === 0) {
    console.log(`${principal}  no local session-log token data for the current 5h window (estimated, from ${account.location}/projects)`);
    return 0;
  }
  console.log(`${principal} model token share, current 5h window from ${formatReset(since.toISOString())}: a local estimate from session logs, not the vendor meter`);
  console.log(`  (for the vendor's model-scoped meter use \`headroom --principal ${principal}\` and gate with --model <slug>)`);
  for (const item of shares) {
    const tokens = item.input_tokens + item.output_tokens;
    const share = totalTokens > 0 ? (tokens / totalTokens) * 100 : 0;
    console.log(`  ${item.model.padEnd(24)} ${share.toFixed(0)}% of tokens, estimate (${item.input_tokens.toLocaleString()} in / ${item.output_tokens.toLocaleString()} out)`);
  }
  return 0;
}

/** Usage for the default command, shared by `--help` and the argument check. */
export const STATUS_HELP = "Usage: headroom [--json] [--principal X] [--threshold N] [--refresh] [--ttl 0] [--models] [--human|--plain|--agent] [--verbose] [--color|--no-color] [--ascii]";

export async function observe(argv: string[]): Promise<number> {
  const valueless = new Set(["--json", "--refresh", "--models", ...STATUS_VIEW_FLAGS]);
  const allowed = new Set(["--threshold", "--principal", "--ttl", ...valueless]);
  for (let index = 0; index < argv.length; index += 1) { if (!allowed.has(argv[index])) throw new Error(STATUS_HELP); if (!valueless.has(argv[index])) index += 1; }
  const thresholdIndex = argv.indexOf("--threshold");
  const threshold = thresholdIndex >= 0 ? Number(argv[thresholdIndex + 1]) : undefined;
  if (threshold !== undefined && (!Number.isFinite(threshold) || threshold < 0 || threshold > 100)) throw new Error("--threshold must be 0 through 100");
  const principalIndex = argv.indexOf("--principal");
  const principal = principalIndex >= 0 ? argv[principalIndex + 1] : undefined;
  if (argv.includes("--models")) return printModelShare(principal, argv.includes("--json"));
  const configuredAccounts = await readAccountsOrEmpty();
  const disabledPrincipals = disabledPrincipalNames(configuredAccounts, principal);
  // --ttl 0 is a synonym for --refresh: both force a fresh probe through the
  // daemon's own `refresh` method (still gated by the grant marker and the
  // daemon's own vendor backoff, same as any other poll) instead of serving
  // whatever the daemon last cached. A no-daemon direct read already polls
  // fresh on every call, so this is a no-op there.
  if (argv.includes("--refresh") || option(argv, "--ttl") === "0") {
    // Best-effort: a daemon too slow to force a fresh probe right now must
    // not fail the whole status read, which may still be servable from
    // cache below -- exactly the outcome this whole call would otherwise
    // hide behind a thrown "unresponsive" error.
    try {
      const refreshed = await requestDaemon("refresh", { principal });
      if (refreshed !== undefined) {
        const refreshOutcome = unwrapRpc(refreshed) as { rate_limited?: true } | Observation[];
        if (refreshOutcome && !Array.isArray(refreshOutcome) && refreshOutcome.rate_limited) process.stderr.write("(refresh throttled by the daemon's own poll interval or vendor backoff; showing the latest cached reading)\n");
      }
    } catch { /* handled below: the plain status request right after this retries health once. */ }
  }
  const outcome = await requestDaemonReadThrough("status");
  const daemonObservations = outcome.kind === "available" ? statusObservations(unwrapRpc(outcome.result)) : undefined;
  const servedFromCache = outcome.kind === "cache";
  const policy = await readPolicy();
  let observations: Observation[];
  let failures: string[];
  let resetSeen = new Map<string, string>();
  let freeResetUsed = new Map<string, string>();
  let leases: Lease[] = [];
  let planDowngraded: PlanDowngrade[] = [];
  let directCatalogAccounts: ProviderAccount[] | undefined;
  let directCatalogHome: string | undefined;
  const direct = outcome.kind === "absent";
  if (daemonObservations) {
    const daemonRows = daemonObservations.filter((item) => !principal || item.principal_id === principal);
    observations = await normalizeUnmarkedDaemonStatus(daemonRows, policy.staleness_minutes);
    failures = [];
    const leaseRequest = await requestDaemon("leases");
    leases = leaseRequest === undefined ? [] : unwrapRpc(leaseRequest) as Lease[];
  } else if (servedFromCache) {
    cacheReadNotice();
    const store = await HeadroomStore.openReadOnly();
    try {
      const now = new Date();
      // Freshness/pace are computed against the CURRENT clock here, exactly
      // like every other status path: a stored row served stale here stays
      // stale, never a falsely fresh capacity reading just because it came
      // from the cache instead of a live poll.
      observations = readCurrentReadings(store, { accounts: configuredAccounts, onlyConfigured: true, principal, stalenessMinutes: policy.staleness_minutes, now }).observations;
      failures = [];
      resetSeen = store.resetSeenFor(observations);
      freeResetUsed = store.freeResetUsedFor(observations);
      leases = store.leases(undefined, true, now);
      planDowngraded = store.planDowngrades(storedReadingPrincipals(store, { accounts: configuredAccounts, onlyConfigured: true, principal }));
    } finally { store.close(); }
  } else {
    // A direct read polls the configured accounts; with an empty registry
    // there is nothing to poll, so say so rather than print a blank reading.
    // (A missing accounts.toml already fails in pollAccounts with the same
    // message; an empty one keeps its exit code.)
    if (!configuredAccounts.length) console.error(NO_ACCOUNTS_MESSAGE);
    const store = await HeadroomStore.open();
    try {
      await syncClaudeProbeState(store);
      const polled = await pollAccounts(principal, { claudeGrant: claudeGrantGate(store) });
      failures = polled.failures;
      store.insertPoll(polled.observations);
      for (const [principalId, outcome] of Object.entries(polled.claudeProbeOutcomes ?? {})) store.audit("cli", "claude_probe", principalId, outcome);
      // Run this only after rendering below. Antigravity's catalog read can
      // make several bounded network calls; it must never delay this direct
      // quota result. Its own store is opened after this status store closes.
      directCatalogAccounts = (await readAccounts().catch((): Account[] => [])).filter((account): account is ProviderAccount => !isLocalAccount(account) && isAccountEnabled(account) && (!principal || account.name === principal));
      directCatalogHome = headroomHome();
      const now = new Date();
      observations = readCurrentReadings(store, { accounts: configuredAccounts, onlyConfigured: false, principal, stalenessMinutes: policy.staleness_minutes, now }).observations;
      resetSeen = store.resetSeenFor(observations);
      freeResetUsed = store.freeResetUsedFor(observations);
      leases = store.leases(undefined, true);
      planDowngraded = store.planDowngrades(storedReadingPrincipals(store, { accounts: configuredAccounts, onlyConfigured: false, principal }));
      store.audit("cli", "observe", principal ?? null, failures.length ? "partial" : "ok");
    } finally { store.close(); }
  }
  if (outcome.kind === "available") {
    const windows = observations.map((item) => ({ meter_id: item.meter_id, minutes: item.window?.minutes, resets_at: item.resets_at }));
    const resetEvents = unwrapRpc(await requestDaemon("reset_seen", { windows })) as Record<string, string>;
    resetSeen = new Map(Object.entries(resetEvents));
    const freeResetEvents = unwrapRpc(await requestDaemon("free_reset_used", { windows })) as Record<string, string>;
    freeResetUsed = new Map(Object.entries(freeResetEvents));
    planDowngraded = unwrapRpc(await requestDaemon("plan_downgrades")) as PlanDowngrade[];
  }
  // Store rows intentionally outlive a configuration change for audit and
  // history, but current status must not revive a parked principal.
  observations = observations.filter((item) => !disabledPrincipals.includes(item.principal_id));
  const view = { ...statusViewOptions(argv, process.stdout.isTTY === true, process.env, process.stdout.columns), direct };
  // The grouped view's own footer already says where the numbers came from, so
  // the stderr notice would only repeat it on the one form that carries both.
  if (direct && (view.form !== "grouped" || argv.includes("--json"))) directReadNotice();
  const thresholdRows = threshold === undefined ? undefined : thresholdReport(observations, threshold);
  const leaseMap = new Map<string, Lease[]>(); for (const item of leases) leaseMap.set(item.meter_id, [...(leaseMap.get(item.meter_id) ?? []), item]);
  // Additive surfaces: every registered heartbeat lease, and every pending
  // timer already at or past its own `at` -- recomputed client-side from the
  // same timer list a no-daemon read would use.
  let heartbeats: Heartbeat[] = [];
  let dueTimers: Timer[] = [];
  if (outcome.kind === "available") {
    // A daemon too old to have ever heard of these two methods (-32601) is
    // the one, documented compatibility gap -- treated as "none", never a
    // crash, like `leases` above. Any other reply that is not an array
    // (a genuine handler failure, or a malformed non-error reply) is a
    // protocol error `unwrapAdditiveRpc` now throws on, never silently
    // folded into "no heartbeats/timers registered" alongside it.
    const heartbeatsRequest = await requestDaemon("heartbeats");
    heartbeats = heartbeatsRequest === undefined ? [] : validateDaemonHeartbeats(unwrapAdditiveRpc(heartbeatsRequest)) as unknown as Heartbeat[];
    const timersRequest = await requestDaemon("timer_list");
    const unwrappedTimers = timersRequest === undefined ? [] : unwrapAdditiveRpc(timersRequest);
    const pendingTimers = normalizeDaemonTimers(unwrappedTimers) as unknown as Timer[];
    dueTimers = pendingTimers.filter((item) => Date.parse(item.at) <= Date.now());
  } else {
    // No daemon (direct) or an unresponsive one (cache): read the store
    // directly -- read-only in the cache case, never racing the live writer.
    // A store from before these tables existed reads as "none".
    try {
      const store = direct ? await HeadroomStore.open() : await HeadroomStore.openReadOnly();
      try { heartbeats = store.heartbeats(); dueTimers = store.timers().filter((item) => Date.parse(item.at) <= Date.now()); }
      finally { store.close(); }
    } catch { heartbeats = []; dueTimers = []; }
  }
  if (argv.includes("--json")) {
    const lapsed = withCreditsLapsed(observations);
    // Additive only, present only over the cached fallback -- see printCan's
    // identical convention for `can --json`.
    const cacheFields = servedFromCache ? SERVED_FROM_CACHE : {};
    console.log(JSON.stringify(withContract(thresholdRows === undefined ? { observations: lapsed, leases, plan_downgraded: planDowngraded[0] ?? null, disabled_principals: disabledPrincipals, heartbeats, due_timers: dueTimers, ...cacheFields } : { observations: lapsed, leases, plan_downgraded: planDowngraded[0] ?? null, disabled_principals: disabledPrincipals, heartbeats, due_timers: dueTimers, threshold: { percent: threshold, windows: thresholdRows, any_crossed: thresholdRows.some((item) => item.crossed), any_blocking: thresholdRows.some((item) => item.blocking) }, ...cacheFields })));
  }
  else {
    // accounts.toml names each principal's vendor; a missing or unreadable
    // registry only costs the header its vendor word, never the reading.
    const vendors = new Map(configuredAccounts.map((account) => [account.name, isLocalAccount(account) ? "local" : account.vendor]));
    for (const line of renderStatus({ observations, policy, resetSeen, freeResetUsed, leases: leaseMap, vendors, planDowngraded, disabled_principals: disabledPrincipals }, view)) console.log(line);
    for (const failure of failures) console.log(failure);
    // The dense/agent form is what a script or an orchestrator shell reads
    // (see status-view.ts's own doc comment); a lapsed heartbeat or a due
    // timer is squarely that reader's business, so it gets one line each
    // here, same shape as printHeartbeats/printTimers above. The grouped
    // human view stays unchanged -- adding a full section to renderStatus's
    // own layout is a larger, separate change.
    if (view.form !== "grouped") {
      for (const item of heartbeats.filter((entry) => entry.lapsed_since)) console.log(clean(`heartbeat ${item.owner} LAPSED since ${item.lapsed_since}${item.resume_sentence ? `  resume: ${item.resume_sentence}` : ""}`));
      for (const item of dueTimers) console.log(clean(`timer ${item.owner}/${item.name} due ${item.at}  ${item.action}`));
    }
    // Silent on failure (policy.update_check = false or a network problem):
    // the update notice must never turn a routine status call into one.
    const updateNotice = await updateNoticeLine(policy).catch(() => undefined);
    if (updateNotice) console.log(updateNotice);
    const statuslineNotice = await claudeStatuslineNotice(policy, (await readAccountsOrEmpty()).filter((item): item is ProviderAccount => !isLocalAccount(item))).catch(() => undefined);
    if (statuslineNotice) console.log(statuslineNotice);
  }
  if (directCatalogAccounts?.length && directCatalogHome) {
    await (async () => {
      const catalogStore = await HeadroomStore.open(directCatalogHome!);
      try { await checkModelAvailability(catalogStore, directCatalogAccounts!); }
      finally { catalogStore.close(); }
    })().catch(() => undefined);
  }
  if (thresholdRows?.some((item) => item.blocking)) return 2;
  return failures.length ? observations.length ? 3 : 1 : 0;
}

export async function responseShape(argv: string[]): Promise<number> {
  if (argv.length !== 3 || argv[0] !== "--principal" || !argv[1] || argv[2] !== "--shape") throw new Error("Usage: headroom --principal <id> --shape");
  const account = (await readAccounts()).find((item) => item.name === argv[1]);
  if (!account || isLocalAccount(account) || account.adapter !== "native-ts") throw new Error("--shape requires a native TypeScript Claude or Codex principal");
  if (!isAccountEnabled(account)) throw new Error(disabledPrincipalReason(account.name));
  if (account.vendor === "gemini") throw new Error(GEMINI_RETIRED_REASON);
  if (account.vendor === "antigravity") throw new Error("Antigravity uses agy local quota summaries; inspect headroom doctor and headroom --principal <id> --json instead");
  if (account.vendor === "claude" && !(await readPolicy()).claude_probe) throw new Error("--shape for Claude uses the token probe, which is off; set claude_probe = true in policy.toml to opt in");
  const responses = account.vendor === "codex" ? await codexResponseShape(account)
    : account.vendor === "claude" ? { usage: await claudeResponseShape(account) }
    : undefined;
  if (!responses) throw new Error("--shape requires a native TypeScript Claude or Codex principal");
  console.log(JSON.stringify({ principal_id: account.name, vendor: account.vendor, responses }));
  return 0;
}
