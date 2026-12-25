import { withBackoffReasons } from "./collector.js";
import { withCreditsLapsed } from "./credits.js";
import { withStatusInfo } from "./pace.js";
import type { HeadroomStore } from "./store.js";
import { isAccountEnabled, type Account, type StoredObservation } from "./types.js";

export type ServedObservation = ReturnType<typeof withStatusInfo>[number];

export interface CurrentReadingsFilter {
  /** Configured accounts from accounts.toml (or the daemon's live copy). */
  accounts: readonly Account[];
  /**
   * When true, keep only principals listed in `accounts` and enabled (matching
   * the daemon's own view and the CLI's cached fallback). When false, drop only
   * principals explicitly marked `enabled = false` in `accounts`, so direct
   * reads and stores without accounts.toml still serve their rows.
   */
  onlyConfigured: boolean;
  /** Optional single-principal filter (CLI `--principal`). */
  principal?: string;
}

export interface CurrentReadingsOptions extends CurrentReadingsFilter {
  /** Policy staleness threshold (minutes) for served freshness and last_known. */
  stalenessMinutes: number;
  /** Clock for freshness, burn rate, last_known, backoff, reset countdowns, and credit expiry. */
  now?: Date;
  /** Optional live 429 backoff deadline lookup (epoch ms per principal). */
  backoffUntil?: (principalId: string) => number | undefined;
}

export interface CurrentReadingsResult {
  observations: ServedObservation[];
  disabled_principals: string[];
}

/** Names of accounts explicitly parked with `enabled = false`, optionally narrowed to one principal. */
export function disabledPrincipalNames(accounts: readonly Account[], principal?: string): string[] {
  return accounts
    .filter((account) => !isAccountEnabled(account) && (!principal || account.name === principal))
    .map((account) => account.name);
}

/** Picks the store's latest reading per meter window, filtered by configured/enabled accounts. */
export function selectCurrentReadings(store: HeadroomStore, filter: CurrentReadingsFilter): StoredObservation[] {
  const { accounts, onlyConfigured, principal } = filter;
  if (onlyConfigured) {
    const enabled = new Set(accounts.filter(isAccountEnabled).map((account) => account.name));
    return store.latestPerWindow().filter((item) => (!principal || item.principal_id === principal) && enabled.has(item.principal_id));
  }
  const disabled = new Set(disabledPrincipalNames(accounts));
  return store.latestPerWindow().filter((item) => (!principal || item.principal_id === principal) && !disabled.has(item.principal_id));
}

/** Principals with a stored latest reading in scope, including disabled principals (for plan-downgrade checks). */
export function storedReadingPrincipals(store: HeadroomStore, filter: CurrentReadingsFilter): Set<string> {
  const { accounts, onlyConfigured, principal } = filter;
  const configured = onlyConfigured ? new Set(accounts.map((account) => account.name)) : undefined;
  return new Set(
    store.latestPerWindow()
      .filter((item) => (!principal || item.principal_id === principal) && (!configured || configured.has(item.principal_id)))
      .map((item) => item.principal_id),
  );
}

/**
 * The single store read path for "current readings": picks the latest row per
 * meter window, applies the caller's configured/enabled account filter,
 * rewrites active 429 backoff reasons when provided, and enriches served
 * freshness, burn rate, last_known, reset countdowns, and lapsed-credit flags
 * on one clock.
 */
export function readCurrentReadings(store: HeadroomStore, options: CurrentReadingsOptions): CurrentReadingsResult {
  const now = options.now ?? new Date();
  const disabled_principals = disabledPrincipalNames(options.accounts, options.principal);
  const selected = selectCurrentReadings(store, options);
  const withBackoff = options.backoffUntil ? withBackoffReasons(selected, options.backoffUntil, now.getTime()) : selected;
  const enriched = withStatusInfo(
    withBackoff,
    store.burnRateFor(withBackoff, now),
    store.lastKnownFor(withBackoff, now),
    options.stalenessMinutes,
    now,
  );
  return { observations: withCreditsLapsed(enriched, now), disabled_principals };
}
