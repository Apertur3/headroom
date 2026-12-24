import { adaptCodexPayload } from "./engine/codexbar/adapt.js";
import { verifiedEnginePath } from "./engine/codexbar/install.js";
import { runCodexBar } from "./engine/codexbar/run.js";
import { normalizeObservations, observationsFromReading } from "./engine/observation.js";
import { nativeEnginePath, runNativeEngine } from "./engine/native/run.js";
import { observeClaudeUsage, type ClaudeUsageDependencies } from "./adapters/claude-usage.js";
import { claudeGrantNeededObservations, claudeProbeOffObservations, isClaudeProbeDenialReason, observeClaude, type ClaudeGrantGate } from "./adapters/claude.js";
import { freshStatuslineSnapshot, latestStatuslineSnapshot, observationsFromStatuslineSnapshot, statuslineSnapshotDirs } from "./adapters/claude-statusline.js";
import { readPolicy } from "./config.js";
import { observeCodex } from "./adapters/codex.js";
import { observeAgyUsage } from "./adapters/antigravity-cli.js";
import { retiredGeminiObservations } from "./adapters/gemini.js";
import { observeApiCredit } from "./adapters/api-credit.js";
import { observeGrok } from "./adapters/grok.js";
import { observeKimi } from "./adapters/kimi.js";
import { observeLocal } from "./engine/local.js";
import { readAccounts } from "./registry.js";
import { redact, safeError } from "./security.js";
import { isAccountEnabled, isLocalAccount, type Observation, type ProviderAccount } from "./types.js";

export interface PollResult {
  observations: Observation[];
  failures: string[];
  /** Per Claude principal: whether this poll actually attempted the probe, or
   * skipped it because a keychain_grants marker was already set. The
   * observations alone cannot answer this after the fact -- a real denial and
   * a gate-blocked skip render the identical failed reason on purpose -- so
   * every caller (daemon, CLI, MCP) audits from this field instead of
   * inferring an outcome from the observation source. Absent when no Claude
   * principal was polled. "skipped: statusline fresh" covers the zero-auth
   * statusline snapshot path (see adapters/claude-statusline.ts): the probe
   * was never attempted because a fresh-enough snapshot already answered
   * this principal. */
  claudeProbeOutcomes?: Record<string, "called" | "skipped: grant needed" | "skipped: statusline fresh" | "skipped: claude_probe off" | "skipped: claude usage">;
}
export interface PollOptions {
  /** Overrides the platform's native-engine availability for controlled callers. */
  nativeEngineAvailable?: boolean;
  /** Consulted before every Claude probe attempt so a principal denied or
   * timed out (or caught by a probe binary rebuild) is not retried until
   * `headroom keychain grant` clears it. Absent for callers that do not
   * track grant state (e.g. --shape diagnostics). */
  claudeGrant?: ClaudeGrantGate;
  /** Test seam for the `claude -p "/usage"` runner (adapters/claude-usage.ts). */
  claudeUsage?: ClaudeUsageDependencies;
  agyUsageRunner?: Parameters<typeof observeAgyUsage>[1];
}

/**
 * Matches a protected vendor status (401/403/429) in either the parenthesized
 * form every adapter using ProviderHTTPError produces ("... (429)") or
 * Google's own bare "HTTP 429" formatting (AntigravityHTTPError, and the
 * Gemini Code Assist fallback's own errors), so a backoff decision never
 * silently misses one vendor's status-code wording. Exported so daemon.ts's
 * scheduler-level backoff shares the exact same detection.
 */
export const PROTECTED_STATUS_PATTERN = /\((?:401|403|429)\)|\bHTTP (?:401|403|429)\b/;

/** A live vendor rate-limit response specifically (not the broader 401/403
 * territory PROTECTED_STATUS_PATTERN also covers): the one case a caller
 * currently serving a cached reading during backoff can name a real,
 * upcoming deadline for, rather than repeating the original attempt's
 * now-stale failure text. */
const RATE_LIMIT_STATUS_PATTERN = /\(429\)|\bHTTP 429\b/;

/** "rate limited by the vendor (429); backing off until HH:MM" -- local
 * time, matching cli.ts's/resets.ts's other short clock-time formatting. */
export function backoffReason(untilMs: number): string {
  return `rate limited by the vendor (429); backing off until ${new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(untilMs))}`;
}

/**
 * Rewrites the reason of a failed, currently-backed-off 429 observation to
 * name the real backoff deadline, so a caller serving a cached reading
 * during an active backoff window says when it will actually try again
 * instead of repeating whatever the original vendor error said (which only
 * gets staler the longer the backoff runs). `backoffUntil` resolves a
 * principal id to its current backoff deadline (epoch ms), or undefined/past
 * when that principal isn't currently backed off; a 401/403 failure (not a
 * rate limit) and any non-failed observation are returned unchanged.
 */
export function withBackoffReasons<T extends Observation>(observations: T[], backoffUntil: (principalId: string) => number | undefined, now = Date.now()): T[] {
  return observations.map((item) => {
    if (item.freshness !== "failed" || !item.reason || !RATE_LIMIT_STATUS_PATTERN.test(item.reason)) return item;
    const until = backoffUntil(item.principal_id);
    if (until === undefined || until <= now) return item;
    return { ...item, reason: backoffReason(until) };
  });
}

/** One credential-backed collection pass. The daemon supplies serialization/rate limits. */
export async function pollAccounts(principal?: string, options: PollOptions = {}): Promise<PollResult> {
  // Disabled is an opt-out before *any* adapter-specific preparation. In
  // particular this must happen before Claude policy/statusline setup and
  // before an Antigravity warm read or local-pool probe can touch a source.
  const accounts = (await readAccounts()).filter((account) => isAccountEnabled(account) && (!principal || account.name === principal));
  const providerAccounts = accounts.filter((account): account is ProviderAccount => !isLocalAccount(account));
  const localAccounts = accounts.filter(isLocalAccount);
  const observations: Observation[] = [];
  const failures: string[] = [];
  // Claude always stays in the TypeScript adapter: on macOS it delegates the
  // credential read and request to the separately-granted Claude probe.
  const tsAccounts = providerAccounts.filter((account) => account.vendor === "claude" || (account.adapter === "native-ts" && account.vendor === "codex"));
  const claudeProbeOutcomes: Record<string, "called" | "skipped: grant needed" | "skipped: statusline fresh" | "skipped: claude_probe off" | "skipped: claude usage"> = {};
  const claudePrincipalsPresent = tsAccounts.some((account) => account.vendor === "claude");
  // Read once per poll, only when there is a Claude principal to check at
  // all: this is the sole reason the collector reads policy.toml.
  const claudePolicy = claudePrincipalsPresent ? await readPolicy() : undefined;
  const statuslineDirs = claudePolicy ? statuslineSnapshotDirs(claudePolicy.statusline_snapshot_dirs) : [];
  for (const account of tsAccounts) {
    // Claude read order, every poll: a fresh statusline snapshot (5h and weekly),
    // Claude Code's own `/usage` (at most every 10 minutes per profile, run
    // whatever the snapshot, and the only source of scoped meters such as
    // Fable), then the token probe as a last resort, only when claude_probe is
    // on and the account would otherwise have no fresh reading.
    const claudeAccounts = providerAccounts.filter((item) => item.vendor === "claude");
    if (account.vendor === "claude") {
      const snapshot = await freshStatuslineSnapshot(statuslineDirs, account, claudeAccounts, new Date());
      const usage = await observeClaudeUsage(account, options.claudeUsage);
      const usageError = "error" in usage ? usage.error : "throttled" in usage ? usage.throttled.error : undefined;
      const fromSnapshot = snapshot ? observationsFromStatuslineSnapshot(snapshot, account.name, new Date()) : [];
      // /usage wins for every meter it reports: the statusline's rate_limits can stay
      // at the old figure after a free reset (99% shown, 60% real), so its last reading
      // stays in use for 30 min through failed runs. The snapshot adds only what /usage
      // does not carry. ponytail: /usage lags up to 10 min.
      const rows = "rows" in usage ? usage.rows ?? [] : "throttled" in usage ? usage.throttled.rows ?? [] : [];
      if (snapshot || !usageError || rows.length) {
        const covered = new Set(rows.map((item) => `${item.meter_id}|${item.window?.minutes ?? "none"}`));
        const live = fromSnapshot.filter((item) => !covered.has(`${item.meter_id}|${item.window?.minutes ?? "none"}`));
        // Neither a fresh snapshot nor a /usage reading: only an old snapshot can add rows.
        const old = snapshot || rows.length ? undefined : await latestStatuslineSnapshot(statuslineDirs, account, claudeAccounts, new Date());
        observations.push(...rows, ...live, ...(old ? observationsFromStatuslineSnapshot(old, account.name, new Date()) : []));
        claudeProbeOutcomes[account.name] = snapshot ? "skipped: statusline fresh" : "skipped: claude usage";
        continue;
      }
      if (claudePolicy?.claude_probe !== true) {
        const latest = await latestStatuslineSnapshot(statuslineDirs, account, claudeAccounts, new Date());
        observations.push(...(latest ? observationsFromStatuslineSnapshot(latest, account.name, new Date()) : claudeProbeOffObservations(account, new Date(), usageError)));
        claudeProbeOutcomes[account.name] = "skipped: claude_probe off";
        continue;
      }
    }
    if (account.vendor === "claude" && options.claudeGrant?.needsGrant(account.name)) {
      observations.push(...claudeGrantNeededObservations(account));
      claudeProbeOutcomes[account.name] = "skipped: grant needed";
      continue;
    }
    if (account.vendor === "claude") claudeProbeOutcomes[account.name] = "called";
    // The pinned probe path (once one exists -- see store.ts's probePath()):
    // every poll uses exactly the binary this Headroom home was granted
    // under, never silently switching to a different candidate that happens
    // to resolve too (a repo checkout built alongside an existing global
    // install, for one).
    const result = account.vendor === "claude" ? await observeClaude(account, { probePath: options.claudeGrant?.probePath() }) : await observeCodex(account);
    observations.push(...result);
    if (account.vendor === "claude" && options.claudeGrant) {
      if (result.some((item) => item.freshness === "fresh")) options.claudeGrant.markProbeSucceeded();
      // Only an explicit probe denial gates a principal (claude.ts's
      // isClaudeProbeDenialReason). The probe reads the credential through
      // the Apple security tool, which the Keychain item's access list
      // admits, so a readable credential cannot produce a denial and no poll
      // can mark a working principal as needing anything.
      const denied = result.find((item) => item.freshness === "failed" && isClaudeProbeDenialReason(item.reason));
      if (denied) options.claudeGrant.markGrantNeeded(account.name, denied.reason ?? "Keychain access denied or timed out");
    }
    const protectedFailure = result.find((item) => item.freshness === "failed" && PROTECTED_STATUS_PATTERN.test(item.reason ?? ""));
    if (protectedFailure) failures.push(`${account.name} source failed: ${protectedFailure.reason}`);
  }
  // Grok reads its own token file and calls the CLI chat proxy directly, so
  // it needs neither a grant gate nor a warm local process.
  for (const account of providerAccounts.filter((item) => item.vendor === "grok")) {
    const result = await observeGrok(account);
    observations.push(...result);
    const protectedFailure = result.find((item) => item.freshness === "failed" && PROTECTED_STATUS_PATTERN.test(item.reason ?? ""));
    if (protectedFailure) failures.push(`${account.name} source failed: ${protectedFailure.reason}`);
  }
  // Kimi reads the operator's own token file and calls the subscription
  // gateway directly; the optional Moonshot credits meter rides along.
  for (const account of providerAccounts.filter((item) => item.vendor === "kimi")) {
    const result = await observeKimi(account);
    observations.push(...result);
    const protectedFailure = result.find((item) => item.freshness === "failed" && PROTECTED_STATUS_PATTERN.test(item.reason ?? ""));
    if (protectedFailure) failures.push(`${account.name} source failed: ${protectedFailure.reason}`);
  }
  // A free API credit has no balance endpoint: the operator's reading minus a local spend log.
  for (const account of providerAccounts.filter((item) => item.vendor === "anthropic-api")) {
    const result = await observeApiCredit(account);
    observations.push(...result);
    const failure = result.find((item) => item.freshness === "failed");
    if (failure) failures.push(`${account.name} source failed: ${failure.reason}`);
  }
  // Preserve old account IDs as UNKNOWN with migration guidance, without polling.
  for (const account of providerAccounts.filter((item) => item.vendor === "gemini")) {
    const result = retiredGeminiObservations(account);
    observations.push(...result);
    const protectedFailure = result.find((item) => item.freshness === "failed" && PROTECTED_STATUS_PATTERN.test(item.reason ?? ""));
    if (protectedFailure) failures.push(`${account.name} source failed: ${protectedFailure.reason}`);
  }
  const antigravityAccounts = providerAccounts.filter((account) => account.vendor === "antigravity");
  const engineAccounts = providerAccounts.filter((account) => account.vendor !== "antigravity" && account.vendor !== "claude" && (account.adapter === "engine" || account.adapter === "native"));
  const nativeEngineAvailable = options.nativeEngineAvailable ?? process.platform !== "win32";
  const native = nativeEngineAvailable && engineAccounts.length ? await nativeEnginePath().catch(() => undefined) : undefined;
  observations.push(...(await Promise.all(antigravityAccounts.map((account) => observeAgyUsage(account, options.agyUsageRunner)))).flat());

  if (native && engineAccounts.length) {
    try { observations.push(...await runNativeEngine(native, engineAccounts)); }
    catch (error) { failures.push(`native engine source failed: ${safeError(error)}`); }
  }
  let engine: string | undefined;
  for (const account of providerAccounts.filter((item) => item.adapter === "codexbar" && item.vendor !== "antigravity")) {
    if (account.adapter === "pending" || account.vendor !== "codex") { failures.push(`${account.name} source failed: native engine unavailable`); continue; }
    try {
      engine ??= await verifiedEnginePath();
      observations.push(...adaptCodexPayload((await runCodexBar(engine, account)).payload, account.name).flatMap(observationsFromReading));
    } catch (error) { failures.push(`${account.name} source failed: ${safeError(error)}`); }
  }
  for (const account of engineAccounts) if (!native) {
    const now = new Date().toISOString();
    const meters = ["unknown"];
    observations.push(...meters.map((meter) => ({ principal_id: account.name, meter_id: `${account.name}:${meter}`, window: null, quantity: null, resets_at: null, observed_at: now, fetched_at: now, source: "engine:native", truth: "estimated" as const, freshness: "failed" as const, confidence: 0, adapter_version: "native-ts", upstream_schema_version: "v0.56.4", reason: process.platform === "win32" ? "engine not available on this platform" : "native engine unavailable" })));
  }
  observations.push(...await Promise.all(localAccounts.map(observeLocal)));
  // This is the shared boundary for native and fallback engines. Keep this
  // defensive normalization here as adapters may be added outside this module.
  return { observations: normalizeObservations(observations), failures, ...(Object.keys(claudeProbeOutcomes).length ? { claudeProbeOutcomes } : {}) };
}
