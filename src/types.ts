export type Truth = "official" | "estimated";

export interface WindowReading {
  used_percent: number;
  resets_at: string | null;
  window_minutes: number | null;
}

export interface CreditReading {
  status: string | null;
  expires_at: string | null;
}

export interface Reading {
  account: string;
  vendor: "codex";
  pool: "main" | "spark";
  plan: string | null;
  source: "engine:codexbar";
  truth: Truth;
  sampled_at: string;
  windows: Partial<Record<"five_hour" | "weekly", WindowReading>>;
  extras: {
    free_resets_available: number | null;
    credits: CreditReading[];
    unmapped: string[];
  };
}

export interface ProviderAccount {
  name: string;
  /** Absent is enabled. Disabled principals stay configured but are never read. */
  enabled?: boolean;
  vendor: "codex" | "claude" | "antigravity" | "gemini" | "grok" | "kimi" | "anthropic-api";
  location: string;
  /** `native-ts` is credential-local TypeScript; `engine` is the optional Swift engine. */
  adapter: "codexbar" | "native" | "native-ts" | "engine" | "pending";
  /** Optional explicit agy executable for the daemon-owned warm local probe. */
  agy_path?: string;
  home?: string;
  unlock_keychain?: boolean;
  /** Optional principal name a third-party statusline collector
   * uses for this same profile, so the statusline snapshot
   * adapter can match its file to this principal when the collector's own
   * naming does not follow headroom's config-dir-basename convention. */
  alias?: string;
  /** Kimi only: read a Kimi Code console API key from the macOS Keychain
   * item with this service name (account `keychain_account`, default
   * `headroom`). Wins over `location`. */
  keychain_service?: string;
  keychain_account?: string;
}

/** A local pool is a probed OpenAI-compatible capacity source. */
export interface LocalAccount {
  name: string;
  /** Absent is enabled. Disabled local pools are never probed. */
  enabled?: boolean;
  kind: "local";
  base_url: string;
  wake?: string;
  adapter: "native";
}

export type Account = ProviderAccount | LocalAccount;

export function isLocalAccount(account: Account): account is LocalAccount {
  return "kind" in account && account.kind === "local";
}

/** Keep the opt-out representation compact in accounts.toml: only false is
 * written, so every account created before this setting remains enabled. */
export function isAccountEnabled(account: Account): boolean { return account.enabled !== false; }

/** A meter is always namespaced by its configured principal. Keep the
 * disabled explanation identical across CLI, daemon, and MCP decision paths. */
export function disabledPrincipalForMeter(accounts: Account[], meterId: string): string | undefined {
  const principal = meterId.split(":", 1)[0];
  return accounts.find((account) => account.name === principal && !isAccountEnabled(account))?.name;
}

export function disabledPrincipalReason(principal: string): string {
  return `principal ${principal} is disabled (enabled = false in accounts.toml)`;
}

/** v0.2 observation emitted by headroom-engine and normalized from the fallback engine. */
export interface Observation {
  principal_id: string;
  meter_id: string;
  window: { kind: "rolling" | "fixed" | "count" | "state"; minutes: number | null; enforcement: "hard" | "soft" } | null;
  quantity: { used: number; limit: number | null; remaining: number | null; unit: "percent" | "tokens" | "requests" | "credits" | "usd" } | null;
  resets_at: string | null;
  observed_at: string;
  fetched_at: string;
  source: string;
  truth: Truth;
  /** `not_enforced` is a vendor-confirmed absent limit, not an unknown read. */
  freshness: "fresh" | "stale" | "failed" | "not_enforced";
  confidence: number;
  adapter_version: string;
  upstream_schema_version: string;
  reason?: string | null;
  /** Non-secret vendor facts used only for change detection. */
  metadata?: {
    plan?: string | null;
    free_resets_available?: number | null;
    /** API-credit account: spend per cost log (a shared grant), in dollars. */
    spend_split?: { name: string; spent_usd: number; share_usd?: number }[];
    /** Local-pool facts. They deliberately contain no credentials or prompts. */
    state?: "UP" | "BUSY" | "DOWN";
    model_ids?: string[];
    /** Antigravity local status models; learned only from complete quota reads. */
    model_catalog?: { id: string; name: string }[];
    running?: number;
    waiting?: number;
    cost_model?: "sunk" | "marginal";
    /** Present only on a model-scoped Claude meter (fable/routines/other)
     * the vendor flags inactive while still reporting a percent -- see
     * claude.ts's `scoped()`. False means the vendor's own dashboard treats
     * this cap as off even though Headroom still enforces it, since a bucket
     * that carries a real percent is never dropped just because the vendor
     * calls it inactive. */
    vendor_active?: boolean;
    /** Shown for visibility only: not yet confirmed to be a pool that can
     * gate work (a scoped Claude limit). Status and the line show it with no
     * pace state. */
    unconfirmed?: boolean;
    exhausted?: boolean;
    /** A synthetic exhausted report that has been superseded or explicitly
     * cleared stays in history but must never win a current-window read. */
    exhausted_ignored?: boolean;
    exhausted_report_id?: string;
    retired?: boolean;
    /** This raw vendor reading disagreed with the adjacent window identity.
     * It is kept for auditability but never contributes to burn or pace. */
    vendor_inconsistent?: boolean;
    /** A new vendor window identity seen once while the prior window still
     * had time remaining. It is held pending the next ordinary poll. */
    vendor_window_held?: boolean;
    /** Codex endpoint idle zero: reset is fetch time plus the window, so the
     * timestamp moves each poll and is not a durable window identity. */
    codex_idle_window?: boolean;
    /** A human recorded a banked reset the vendor does not expose. A clear is
     * also a real zero-valued row so the prior count stays auditable. */
    manual?: boolean;
    manual_cleared?: boolean;
    /** Set on a `failed` lane whose bucket carries no usage because the same
     * group's weekly lane is exhausted (antigravity-lanes.ts). It is a known
     * state (the canary accepts it) with no capacity: gate, can and plan
     * refuse it for that lane. */
    lane_state?: "blocked_by_weekly";
    /** With lane_state: the weekly reset that unblocks the lane, when known. */
    blocked_until?: string | null;
  };
  /** Computed at response time for a credits count whose recorded expiry has
   * passed. Raw stored observations never gain this field or get rewritten. */
  credits_lapsed?: boolean;
  /** Computed, never persisted: least-squares burn rate from this window's
   * fresh samples in the last lookback minutes (60 by default), the
   * projected time to 100% used at that rate, and the straight-line percent
   * per hour that would exactly spend the remaining allowance by reset.
   * Present once a caller has enriched the observation via pace.ts;
   * undefined on a raw vendor reading or a stored row read back verbatim. */
  burn_percent_per_hour?: number | null;
  empty_in_seconds?: number | null;
  sustainable_percent_per_hour?: number | null;
  /** Computed, never persisted: response-time reset fields. The first two
   * retain their contract-1.0 meanings even once a reset is overdue; agents
   * check `reset_overdue` and its age instead. */
  resets_in_seconds?: number | null;
  resets_in?: string | null;
  /** True only when `resets_at` is more than the one-minute reset-identity
   * tolerance in the past. `reset_overdue_seconds` is present with it.
   * Absent for a reset that is unknown, upcoming, or just crossed. */
  reset_overdue?: true;
  reset_overdue_seconds?: number;
  /** Computed, never persisted: ISO time when status enrichment set served
   * freshness, last_known, pace and reset fields. Renderers preserve an
   * already-enriched row rather than aging it again without its store-backed
   * last-known context. */
  status_enriched_at?: string;
  /** Computed, never persisted: true when this reading is served stale or
   * failed, so its number (if any) must not be read as current.
   * `stale_age_seconds` is the age of the last accepted reading, when known. */
  stale?: true;
  stale_age_seconds?: number;
  /** Computed, never persisted: the newest FRESH reading of this exact meter
   * and window from the last 7 days, attached only when this observation's
   * served freshness is `failed` or `stale` (see pace.ts's withLastKnown). A
   * trend for a person or a fail-closed orchestrator to glance at while the
   * live number is UNKNOWN -- never a decision input: `can`/`gate`/`route`
   * keep treating UNKNOWN as no capacity regardless of what this carries.
   * Null when nothing fresh exists in that window, or when this observation
   * is itself fresh. */
  last_known?: LastKnownReading | null;
}

/** See `Observation.last_known`. */
export interface LastKnownReading {
  used_percent: number;
  resets_at: string | null;
  observed_at: string;
  age_seconds: number;
  /** Which window this reading is from, in minutes. Present only when the
   * observation it is attached to has no window of its own (a whole-meter
   * failure, e.g. a Keychain grant or transport failure) -- the reading then
   * comes from a different window than the failed one, so a reader needs
   * this to know what it describes. Absent (not merely null) for a windowed
   * failure, where the row's own window already says that. */
  window_minutes?: number | null;
}

export type PaceState = "HARVEST" | "NORMAL" | "CONSERVE" | "FREEZE" | "UNKNOWN" | "NOT_ENFORCED" | "UP" | "BUSY" | "DOWN";

export interface StoredObservation extends Observation {
  id: number;
}

export type EventKind = "reset_seen" | "free_reset_granted" | "free_reset_used" | "usage_dropped" | "credits_changed" | "plan_changed" | "exhausted_reported" | "exhausted_cleared" | "window_retired" | "source_failed" | "source_recovered" | "lease_started" | "lease_ended" | "pace_projection_conserve" | "model_new" | "grant_lapsed" | "vendor_inconsistent" | "model_available" | "model_retired" | "heartbeat_lapsed" | "heartbeat_restored" | "timer_missed";

/** One vendor model id known to Headroom for a principal, as read from that
 * vendor's own local model catalog (never fabricated, never inferred from
 * usage). `first_seen_at` never moves once set; `retired_at` is set (not
 * deleted) the first catalog read that no longer lists the id, and cleared
 * again if the vendor brings it back. */
export interface KnownModel {
  principal_id: string;
  vendor: string;
  model_id: string;
  model_name: string | null;
  first_seen_at: string;
  last_seen_at: string;
  retired_at: string | null;
}

/** One row of the notification delivery ledger: a single event's delivery
 * state on one channel. `pending` is queued (a new event, one held back by
 * quiet hours, or a retriable failure), `sent` is delivered and never resent,
 * `failed` gave up after the attempt cap. `suppressed` records a delivery
 * stopped by the independent duplicate safety net. */
export interface NotifyDelivery {
  id: number;
  event_id: string;
  channel: string;
  status: "pending" | "sent" | "failed" | "suppressed";
  attempts: number;
  text: string;
  detail: string | null;
  created_at: string;
  updated_at: string;
}

export interface Lease {
  id: string;
  owner: string;
  meter_id: string;
  expected_percent: number | null;
  note: string | null;
  /** Set by `lease start --class <name>` or by `can --lease`; groups this
   * lease's eventual spend into store.learnedCost()'s per-class statistics. */
  action_class: string | null;
  started_at: string;
  expires_at: string;
  ended_at: string | null;
  ended_reason: string | null;
  spent_percent: number;
  /** Additive accounting evidence. Absent only on older daemon responses. */
  spend_resolution?: LeaseSpendWindow["resolution"];
  spent_percent_bound?: "exact" | "upper" | "lower";
  spend_window_minutes?: number | null;
  spend_windows?: LeaseSpendWindow[];
  /** Returned by an idempotent end request; never persisted. */
  already_ended?: boolean;
}

/** Bounds describe meter movement, shared by every lease in a poll bracket.
 * A null upper bound means coverage is incomplete, never known zero. */
export interface LeaseSpendWindow {
  meter_id: string;
  window_minutes: number;
  resolution: "resolved" | "bounded" | "unattributable" | "unresolved" | "legacy";
  lower_percent: number;
  upper_percent: number | null;
  overlapping_leases: number | null;
}

/** One owner's attributed movement on one meter window, aggregated from the
 * `spend_ledger` rows written per poll. `owner` is `unattributed` for the
 * movement that happened while nobody held a lease on the meter. */
export interface SpendRow {
  meter_id: string;
  window_minutes: number | null;
  owner: string;
  attributed_percent: number;
  /** Share-weighted mean of the underlying rows' confidence: 1 when this
   * owner held the meter alone, 1/n while n owners overlapped, 0.5 for the
   * `unattributed` row. */
  confidence: number;
  samples: number;
  from_at: string;
  to_at: string;
}

export interface HeadroomEvent {
  id: string;
  kind: EventKind;
  origin: "vendor_reported" | "inferred";
  confidence: number;
  evidence_observation_ids: number[];
  created_at: string;
  corrected_by: string | null;
  meter_id: string | null;
  principal_id: string | null;
  reason: string | null;
  /** For an open source_failed event, the most recent poll that still found
   * the same failure; updated in place instead of appending a new event
   * while a principal stays down. Null for every other event kind. */
  last_seen_at: string | null;
  /** Non-secret facts about this event, not part of its evidence. On
   * `reset_seen` (issue #20), `unscheduled: true` when the drop
   * happened before the window's own scheduled reset instant, with no reset
   * credit consumed -- capacity appeared ahead of when the vendor said it
   * would, which is worth a human and an orchestrator both noticing --
   * alongside `window_minutes`, the window that reset (present on both a
   * scheduled and an unscheduled reset_seen, so a reader can say "the
   * weekly" or "the 5h", and the notifier can hold back a scheduled 5h
   * reset by default, without dereferencing this event's own evidence
   * observations), and, on an unscheduled reset only, `used_percent` /
   * `previous_used_percent` -- the window's used percent right after and
   * right before the reset, for the notification text's "(was N%)". On
   * `pace_projection_conserve`, it carries the measured burn and empty time
   * that let delivery deduplicate noisy repeats without changing the event
   * stream. */
  /** On `model_available`/`model_retired`: the vendor model id and display
   * name and vendor from its own catalog, and (`model_available` only) whether
   * Headroom can already see a meter of its own for this id (`shares_pool:
   * false`) or a current generic meter (`shares_pool: true`). Undefined
   * means no current fresh official meter establishes either relationship. */
  /** On `heartbeat_lapsed`/`heartbeat_restored`: the owner whose heartbeat
   * lapsed or resumed, its configured interval, its last beat before the
   * lapse (or the beat that closed it), and, on a lapse, the resume sentence
   * that owner registered -- what a human or a fresh session should do to
   * pick the work back up. On `timer_missed`: the owner and timer name whose
   * due wake-up fired while that owner's heartbeat was lapsed, and the
   * action text Headroom delivered (never executed). */
  metadata?: { unscheduled?: boolean; window_minutes?: number | null; used_percent?: number; previous_used_percent?: number; from_plan?: string; to_plan?: string; downgrade?: boolean; restored?: boolean; credit_spent_on_free_plan?: boolean; resets_at?: string; burn_percent_per_hour?: number; empty_in_seconds?: number; model_id?: string; vendor?: string; model_name?: string | null; shares_pool?: boolean; owner?: string; interval_ms?: number; last_beat_at?: string; resume_sentence?: string | null; timer_name?: string; action?: string } | null;
}

/** One orchestrator heartbeat lease: an owner's promise to beat at least
 * every `interval_ms`, so the daemon -- the one process that survives a
 * crashed session -- can notice when it stops and say what a fresh session
 * should do about it. `lapsed_since` is non-null exactly while the daemon
 * currently considers this heartbeat overdue by more than 2x its interval. */
export interface Heartbeat {
  owner: string;
  interval_ms: number;
  resume_sentence: string | null;
  started_at: string;
  last_beat_at: string;
  lapsed_since: string | null;
  updated_at: string;
}

/** One named wake-up: `at` is when it is due, `action` the text Headroom only
 * ever delivers (as one inbox entry to `owner`), never executes. `if_missed`
 * controls whether a due timer whose owner's heartbeat is currently lapsed
 * also raises a `timer_missed` notification, in addition to the inbox entry
 * every due timer always gets. `fired_at`/`cleared_at`/`failed_at` are set
 * once, never cleared, so a timer's history stays inspectable after it
 * fires, is cleared, or is given up on. `attempts` counts delivery attempts
 * that *completed* and failed (a thrown error) -- one that timed out with
 * delivery still unknown (see src/heartbeat.ts's fireDueTimers) is never
 * counted, since it may yet succeed unobserved; it recovers once its claim
 * simply goes stale, retried under the same `attempts` count rather than
 * bumping it for an outcome that was never actually determined. Once
 * `attempts` reaches MAX_TIMER_DELIVERY_ATTEMPTS (store.ts), `failed_at` is
 * set instead of releasing the claim for another retry, so a permanently-
 * undeliverable timer (an invalid owner, an oversized action) does not get
 * retried on every maintenance pass forever. */
export interface Timer {
  owner: string;
  name: string;
  at: string;
  action: string;
  if_missed: "notify" | "drop";
  created_at: string;
  fired_at: string | null;
  cleared_at: string | null;
  attempts: number;
  failed_at: string | null;
}

export function usesAgyKeepalive(account: Account): account is ProviderAccount & { vendor: "antigravity"; home?: undefined } {
  return !isLocalAccount(account) && account.vendor === "antigravity" && account.home === undefined;
}
