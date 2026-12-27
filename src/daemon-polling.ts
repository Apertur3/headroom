import { stat } from "node:fs/promises";
import { claudeGrantGate, syncClaudeProbeState } from "./adapters/claude.js";
import { buildAgentLine, writeAgentLine } from "./agent-line.js";
import { type PollOptions, type PollResult, PROTECTED_STATUS_PATTERN } from "./collector.js";
import { readPolicy } from "./config.js";
import { readCurrentReadings } from "./current-readings.js";
import { experimentMarks } from "./experiment-watch.js";
import { appendDaemonLog } from "./logs.js";
import { checkModelAvailability } from "./model-catalog.js";
import { deliverNotifications, readNotifyConfig } from "./notify.js";
import type { Policy } from "./policy.js";
import { accountsPath, readAccounts } from "./registry.js";
import { safeError } from "./security.js";
import { HeadroomStore } from "./store.js";
import { type Account, isAccountEnabled, isLocalAccount, type Observation, type ProviderAccount } from "./types.js";

export type Poller = (principal?: string, options?: PollOptions) => Promise<PollResult>;

/** How soon a principal whose poll schedule could not be computed (a
 * malformed accounts.toml or policy.toml) tries again. */
export const SCHEDULE_RETRY_DELAY_MS = 60_000;

/** What polling needs from the daemon that owns the store and its shutdown.
 * Read through getters: each access runs the daemon's own shutdown guard. */
export interface PollingContext {
  readonly store: HeadroomStore;
  readonly storeWhileDraining: HeadroomStore;
  readonly stopping: boolean;
  readonly home: string;
  poller: Poller;
  trackNotify(promise: Promise<unknown>): void;
  runMaintenancePass(now: Date): Promise<void>;
}

/** When each account is read, and what happens with the reading: the poll
 * schedule, the backoff after a vendor refusal, and accounts.toml reloads. */
export class Polling {
  private readonly inFlight = new Map<string, Promise<PollResult>>();
  private readonly lastPoll = new Map<string, number>();
  private readonly backoff = new Map<string, { failures: number; until: number }>();
  private readonly schedulers = new Map<string, NodeJS.Timeout>();
  accounts: Account[] = [];
  private accountsMtime: string | undefined;
  private schedulingStarted = false;

  constructor(private readonly ctx: PollingContext) {}

  /** The first schedule of a started daemon; from here on a changed accounts.toml reschedules by itself. */
  async start(): Promise<void> {
    await this.schedulePrincipals();
    this.schedulingStarted = true;
  }

  stop(): void {
    for (const timer of this.schedulers.values()) clearTimeout(timer);
    this.schedulers.clear();
  }

  /** SIGHUP: forget what was read and refused, and read the configuration again. */
  reload(): void {
    this.lastPoll.clear(); this.backoff.clear(); this.accountsMtime = undefined;
    void this.schedulePrincipals();
  }

  health(): { in_flight: number; backoff: Array<{ principal: string; until: string; failures: number }> } {
    return { in_flight: this.inFlight.size, backoff: [...this.backoff.entries()].map(([principal, item]) => ({ principal, until: new Date(item.until).toISOString(), failures: item.failures })) };
  }

  /** The enriched readings the `status` RPC serves, and the agent line is
   * built from. Disabled principals are excluded from capacity: their rows
   * are dropped before anything is computed. */
  servedStatus(policy: Policy, now: Date): Observation[] {
    // A principal currently sitting out a live vendor 429 backoff (see
    // poll()'s own backoff bookkeeping) still serves whatever it last
    // read, unchanged, except its reason: naming the real deadline this
    // backoff actually lifts at beats repeating the original failure
    // message, which only grows staler while the backoff runs.
    return readCurrentReadings(this.ctx.store, { accounts: this.accounts, onlyConfigured: true, stalenessMinutes: policy.staleness_minutes, now, backoffUntil: (id) => this.backoff.get(id)?.until ?? this.backoff.get("all")?.until }).observations;
  }

  /** Rewrites line.txt and line.json (issue #149) from this poll's readings.
   * Built synchronously while the store is known open, written in the
   * background and drained by stop() like a notification pass; a failure is
   * logged and never fails the poll. */
  private refreshAgentLine(policy: Policy): void {
    try {
      const now = new Date();
      const principals = this.accounts.filter((account) => isAccountEnabled(account) && !isLocalAccount(account)).map((account) => account.name);
      const line = buildAgentLine(this.servedStatus(policy, now), policy, principals, now, experimentMarks(this.ctx.storeWhileDraining), (meters) => this.ctx.store.recentUnscheduledResets(meters, now, 10_080).map((item) => item.meter_id));
      this.ctx.trackNotify(writeAgentLine(this.ctx.home, line)
        .catch((error: unknown) => appendDaemonLog(`agent line write failed: ${safeError(error)}`, this.ctx.home)));
    } catch (error) {
      void appendDaemonLog(`agent line build failed: ${safeError(error)}`, this.ctx.home);
    }
  }

  async poll(principal: string | undefined, forced: boolean): Promise<PollResult | { rate_limited: true }> {
    const key = principal ?? "all";
    const now = Date.now();
    // See runMaintenancePass's own doc comment: this call and the
    // independent maintenance timer both funnel through the same
    // claimDaemonInterval-guarded pass, so racing the two is safe.
    void this.ctx.runMaintenancePass(new Date(now))
      .catch((error: unknown) => appendDaemonLog(`maintenance pass failed: ${safeError(error)}`, this.ctx.home));
    const policy = await readPolicy(); // mtime/reload safe: no cached config survives a request or SIGHUP.
    // Settings can enable notifications without restarting the daemon. Take
    // the history boundary before this poll creates its first eligible event.
    if ((await readNotifyConfig(this.ctx.home))?.channels.length) this.ctx.store.initializeNotificationEvents();
    const interval = (policy.principal_intervals[principal ?? ""] ?? policy.poll_interval_minutes) * 60_000;
    const blocked = this.backoff.get(key);
    if (blocked && blocked.until > now) return { rate_limited: true };
    if (!forced && principal === undefined) {
      try {
        const accounts = await this.currentAccounts();
        const enabled = accounts.filter(isAccountEnabled);
        if (enabled.length && enabled.every((account) => (this.lastPoll.get(account.name) ?? 0) + (policy.principal_intervals[account.name] ?? policy.poll_interval_minutes) * 60_000 > now)) return { observations: [], failures: [] };
      } catch { /* A collection pass returns the useful configuration error. */ }
    }
    if (forced && (this.lastPoll.get(key) ?? 0) + interval > now) return { rate_limited: true };
    if (!forced && (this.lastPoll.get(key) ?? 0) + interval > now) return { observations: [], failures: [] };
    const accounts = await this.currentAccounts();
    const enabledAccounts = accounts.filter(isAccountEnabled);
    if (principal && accounts.some((account) => account.name === principal && !isAccountEnabled(account))) return { observations: [], failures: [] };
    if (!principal && accounts.length && !enabledAccounts.length) return { observations: [], failures: [] };
    // Records which probe binary this poll is about to run, before it runs.
    // Idempotent, so two concurrent poll() calls racing here (before the
    // inFlight check/set pair right below, which must stay await-free to keep
    // coalescing them into one poller call) doing this twice is harmless.
    await syncClaudeProbeState(this.ctx.store);
    const current = this.inFlight.get(key);
    if (current) return current;
    // The interval gates above ran before several awaits. A concurrent poll
    // that both started and finished during them left no in-flight entry to
    // join, yet did set lastPoll: without this re-check the late arrival
    // would fire a second, duplicate vendor poll. Same await-free step as
    // the inFlight check and set, so nothing can slip in between.
    if (!forced && (this.lastPoll.get(key) ?? 0) + interval > Date.now()) return { observations: [], failures: [] };
    const task = this.ctx.poller(principal, {
      claudeGrant: claudeGrantGate(this.ctx.store),
    }).then((rawResult) => {
      // Keep the daemon's bookkeeping closed even for an injected poller:
      // disabled rows must not create observations, source events, or alerts.
      const disabled = new Set(accounts.filter((account) => !isAccountEnabled(account)).map((account) => account.name));
      const result = {
        ...rawResult,
        observations: rawResult.observations.filter((item) => !disabled.has(item.principal_id)),
        failures: rawResult.failures.filter((failure) => ![...disabled].some((name) => failure.startsWith(`${name} source failed`))),
      };
      this.lastPoll.set(key, Date.now());
      for (const id of new Set(result.observations.map((item) => item.principal_id))) this.lastPoll.set(id, Date.now());
      this.ctx.store.insertPoll(result.observations);
      this.ctx.store.leases();
      this.refreshAgentLine(policy);
      // Human-facing delivery of the events the inserts above just detected.
      // Deliberately not awaited here: a slow or failing notification
      // channel must never delay a poll, and the ledger inside carries its
      // own retries. Tracked in notifyInFlight so stop() still drains it
      // before closing the store (see stop()'s own comment).
      this.ctx.trackNotify(deliverNotifications(this.ctx.storeWhileDraining, { home: this.ctx.home })
        .catch((error: unknown) => appendDaemonLog(`notify pass failed: ${safeError(error)}`, this.ctx.home)));
      // Model-catalog reads are throttled to at most once per hour per
      // principal on their own (see MODEL_CHECK_INTERVAL_MS), independent of
      // this poll's own interval, so piggybacking here adds no load to the
      // ordinary quota poll cadence. Deliberately not awaited, same reason
      // as the notification pass above.
      void checkModelAvailability(this.ctx.store, accounts.filter((account): account is ProviderAccount => !isLocalAccount(account) && isAccountEnabled(account)))
        .catch((error: unknown) => appendDaemonLog(`model availability check failed: ${safeError(error)}`, this.ctx.home));
      // A gate-blocked skip renders the exact same failed observation reason
      // as a real denial on purpose (see PollResult.claudeProbeOutcomes), so
      // the audit outcome comes from the collector's own record of what it
      // did, never from inspecting the observations after the fact.
      for (const [principalId, outcome] of Object.entries(result.claudeProbeOutcomes ?? {})) {
        if (!disabled.has(principalId)) this.ctx.store.audit("daemon", "claude_probe", principalId, outcome);
      }
      // Every scheduled vendor poll is audited, not only Claude's (which
      // already gets its own claude_probe row above): a non-Claude principal
      // that failed to fetch must leave the same evidence trail.
      for (const principalId of new Set(result.observations.map((item) => item.principal_id))) {
        if (result.claudeProbeOutcomes && principalId in result.claudeProbeOutcomes) continue;
        const failed = result.failures.some((failure) => failure.startsWith(`${principalId} source failed`));
        this.ctx.store.audit("daemon", "poll", principalId, failed ? "failed" : "ok");
      }
      // A Claude Keychain denial/timeout no longer gets a timed backoff: the
      // grant gate (set above, and by the collector on this very denial)
      // already stops the next poll from retrying until the operator runs
      // `headroom keychain grant`, which is a stronger and more honest signal
      // than a fixed hour.
      const protectedFailure = result.failures.some((failure) => PROTECTED_STATUS_PATTERN.test(failure));
      if (protectedFailure) {
        const previous = this.backoff.get(key)?.failures ?? 0;
        this.backoff.set(key, { failures: previous + 1, until: Date.now() + Math.min(3_600_000, 60_000 * 2 ** previous) });
      } else this.backoff.delete(key);
      return result;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  async schedulePrincipals(): Promise<void> {
    if (this.ctx.stopping) return;
    for (const timer of this.schedulers.values()) clearTimeout(timer);
    this.schedulers.clear();
    try { for (const account of (await this.currentAccounts()).filter(isAccountEnabled)) this.schedulePrincipal(account.name); }
    catch { this.schedulePrincipal("all"); }
  }

  /** Never rejects: every caller is detached, and an unhandled rejection
   * ends the daemon. A malformed accounts.toml or policy.toml keeps the
   * principal on a retry timer, so polling resumes once the file is fixed. */
  private async schedulePrincipal(principal: string): Promise<void> {
    let delay = SCHEDULE_RETRY_DELAY_MS;
    try {
      if (principal !== "all") {
        const account = (await this.currentAccounts()).find((item) => item.name === principal);
        if (!account || !isAccountEnabled(account)) { this.schedulers.delete(principal); return; }
      }
      const policy = await readPolicy();
      const minutes = policy.principal_intervals[principal] ?? policy.poll_interval_minutes;
      delay = Math.max(1_000, minutes * 60_000 * (0.8 + Math.random() * 0.4));
    } catch (error) {
      void appendDaemonLog(`poll scheduling for ${principal} failed, retrying: ${safeError(error)}`, this.ctx.home);
    }
    if (this.ctx.stopping) return;
    const timer = setTimeout(() => { void this.runScheduledPoll(principal); }, delay);
    timer.unref(); this.schedulers.set(principal, timer);
  }

  private async runScheduledPoll(principal: string): Promise<void> {
    try { await this.poll(principal === "all" ? undefined : principal, false); }
    catch (error) { void appendDaemonLog(`scheduled poll for ${principal} failed: ${safeError(error)}`, this.ctx.home); }
    finally { this.schedulers.delete(principal); void this.schedulePrincipal(principal); }
  }

  /** Reloads principal scheduling when accounts.toml changes without a restart. */
  async currentAccounts(): Promise<Account[]> {
    let mtime: string;
    try { const info = await stat(accountsPath()); mtime = `${info.mtimeMs}:${info.size}`; }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.accounts = []; this.accountsMtime = undefined;
        return this.accounts;
      }
      throw error;
    }
    if (this.accountsMtime === mtime) return this.accounts;
    const accounts = await readAccounts();
    const priorAccounts = new Map(this.accounts.map((account) => [account.name, account]));
    const prior = new Set(priorAccounts.keys());
    const next = new Set(accounts.map((account) => account.name));
    this.accounts = accounts;
    this.accountsMtime = mtime;
    for (const name of prior) if (!next.has(name) || !isAccountEnabled(accounts.find((account) => account.name === name)!)) {
      const timer = this.schedulers.get(name);
      if (timer) clearTimeout(timer);
      this.schedulers.delete(name);
      this.lastPoll.delete(name);
      this.backoff.delete(name);
    }
    if (this.schedulingStarted) for (const account of accounts) if (isAccountEnabled(account) && (!prior.has(account.name) || !isAccountEnabled(priorAccounts.get(account.name)!))) void this.schedulePrincipal(account.name);
    return this.accounts;
  }
}
