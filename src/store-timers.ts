import { randomInt, randomUUID } from "node:crypto";
import { HEARTBEATS_SCHEMA_VERSION, TIMER_DELIVERY_SCHEMA_VERSION } from "./migrations.js";
import { isReservedSessionId, SAFE_READ_MAX_BYTES, serializeInboxEnvelope, SESSION_ID_PATTERN, TIMER_DELIVERY_FROM, TIMER_DELIVERY_KIND } from "./security.js";
import { type Row, type StoreStatement, string } from "./store-rows.js";
import type { EventKind, HeadroomEvent, Heartbeat, Timer } from "./types.js";

/** How many delivery attempts a timer gets (src/heartbeat.ts's fireDueTimers,
 * via store.ts's claimTimer/releaseTimerClaim) before it is marked permanently
 * failed instead of retried on every future maintenance pass forever. Only a
 * completed, failed attempt counts -- one that timed out with delivery still
 * unknown does not (see releaseTimerClaim's own doc comment). An
 * undeliverable timer is almost always a static defect (an owner whose
 * inbox directory can never be created, a filesystem permission problem) --
 * a handful of tries make sure a merely transient failure still gets
 * delivered, without turning a permanent one into an unbounded retry loop. */
export const MAX_TIMER_DELIVERY_ATTEMPTS = 5;

/** How long a timer's delivery claim (`claimTimer`'s `claimed_at`) is
 * honored before `dueTimers()`/`claimTimer()` treat it as abandoned and
 * offer the row up for another attempt. Covers a delivery that hangs
 * without crashing the process outright (a stuck filesystem call); a crash
 * or restart is instead recovered immediately and unconditionally by
 * `reclaimStaleTimerClaims()` on daemon start, which does not wait out this
 * window at all. Generous relative to a local filesystem write (which
 * normally resolves in well under a second) while still being short enough
 * that a genuine hang self-heals within one polling cycle. */
export const TIMER_CLAIM_STALE_MS = 2 * 60_000;

/** Bounds for `setTimer`'s random per-registration `delivery_id`: always
 * exactly 15 decimal digits (the max `inbox.ts`'s own filename pattern
 * allows -- the range width is `node:crypto`'s own `randomInt` ceiling,
 * 2^48 - 1, so it cannot span the full 15-digit space, but every value
 * drawn still falls between 1.0e14 and 3.8e14 and is always 15 digits long),
 * so two things stay true regardless of the actual value drawn -- it can
 * never numerically collide with a millisecond-based ordinary hand-off
 * filename by construction narrowing (deliberately not relied on alone;
 * `sendInboxMessageAt` still verifies identity by content, see its own doc
 * comment), and its string length is fixed, which is what makes
 * `setTimer`'s pre-write size check byte-exact against the real envelope
 * `src/heartbeat.ts`'s fireDueTimers will eventually serialize. */
const TIMER_DELIVERY_ID_MIN = 100_000_000_000_000;

const TIMER_DELIVERY_ID_MAX = TIMER_DELIVERY_ID_MIN + 281_474_976_710_655;

 // node:crypto randomInt's own max range width (2^48 - 1)

export function generateTimerDeliveryId(): number {
  return randomInt(TIMER_DELIVERY_ID_MIN, TIMER_DELIVERY_ID_MAX);
}

/** What `claimTimer()` hands back: a `Timer` plus the one-time token proving
 * this exact claim (required by `confirmTimerDelivered`/`releaseTimerClaim`)
 * and the row's own `delivery_id` (required by `sendInboxMessageAt` to
 * deliver it). Deliberately not part of the public `Timer` shape (never
 * returned by `timers()`/`dueTimers()`'s own JSON-facing reads) -- these are
 * internal delivery-in-progress/identity details, not something a `timer
 * list` consumer needs. */
export interface ClaimedTimer extends Timer { claim_token: string; delivery_id: number }

/** `dueTimers()`'s own return shape: a plain `Timer` plus the row's
 * `delivery_id` at scan time. `null` only for a row set before
 * ADD_TIMER_DELIVERY_ID migrated in and never since claimed (no backfill).
 * `fireDueTimers` hands this straight back to `claimTimer` as
 * `expectedDeliveryId` -- see that method's own doc comment for why a
 * timer-firing pass needs its snapshot's identity re-checked at claim time,
 * not just re-checked for still being due. */
export interface DueTimer extends Timer { delivery_id: number | null }

/** Reads a row's `delivery_id` (present once ADD_TIMER_DELIVERY_ID has run
 * and the row has ever been touched by `setTimer`/`claimTimer`) as
 * `number | null`, never `undefined` -- a single, shared place for the
 * "not a number yet" normalization `dueTimers()` and `claimTimer()` both
 * need. */
export function deliveryIdOf(row: Row): number | null {
  const value = (row as Row).delivery_id;
  return typeof value === "number" ? value : null;
}

export function heartbeatFromRow(row: Row): Heartbeat {
  return { owner: String(row.owner), interval_ms: Number(row.interval_ms), resume_sentence: string(row.resume_sentence), started_at: String(row.started_at), last_beat_at: String(row.last_beat_at), lapsed_since: string(row.lapsed_since), updated_at: String(row.updated_at) };
}

export function timerFromRow(row: Row): Timer {
  return { owner: String(row.owner), name: String(row.name), at: String(row.at), action: String(row.action), if_missed: row.if_missed === "drop" ? "drop" : "notify", created_at: String(row.created_at), fired_at: string(row.fired_at), cleared_at: string(row.cleared_at), attempts: typeof row.attempts === "number" ? row.attempts : 0, failed_at: string(row.failed_at) };
}

/** What TimerStore needs from the store that owns the database connection. */
interface TimerStoreContext {
  prepared(sql: string): StoreStatement;
  schemaVersion(): number;
}

/** Heartbeats and timers: who is still alive, and what is due. */
export class TimerStore {
  constructor(private readonly ctx: TimerStoreContext) {}

  /* -----------------------------------------------------------------------
   * Orchestrator heartbeats and named wake-ups (timers). See migrations.ts's
   * ADD_HEARTBEATS_AND_TIMERS for the schema and the reasoning: the daemon is
   * the one process that survives a crashed orchestrator session, so it
   * holds both.
   * -------------------------------------------------------------------- */

  /** True once this connection's own schema includes the heartbeats/timers
   * tables. `open()` always migrates up first, so this is only ever false on
   * a read-only, non-migrating connection (`openReadOnly()`) against a
   * database a pre-0.2.0 daemon wrote and nothing has migrated since --
   * queried by `heartbeats()`/`timers()` below so the cached-status path
   * (mcp.ts's `cacheStatus`, commands/status.ts's `observe()`) reads that compatibility
   * gap as "none registered" instead of throwing "no such table". */
  private hasHeartbeatSchema(): boolean { return this.ctx.schemaVersion() >= HEARTBEATS_SCHEMA_VERSION; }

  private addHeartbeatEvent(kind: Extract<EventKind, "heartbeat_lapsed" | "heartbeat_restored">, heartbeat: Heartbeat, at: string): void {
    const metadata: NonNullable<HeadroomEvent["metadata"]> = { owner: heartbeat.owner, interval_ms: heartbeat.interval_ms, last_beat_at: heartbeat.last_beat_at, ...(kind === "heartbeat_lapsed" ? { resume_sentence: heartbeat.resume_sentence } : {}) };
    // Deterministic on (kind, owner, the beat instant the lapse/restore is
    // about): a lapse and the restore that later closes it always get
    // different last_beat_at values (a beat updates last_beat_at before the
    // lapse marker is ever read again), so this stays idempotent under
    // INSERT OR IGNORE the same way addModelEvent's ids do, without ever
    // colliding a lapse with the restore that follows it.
    this.ctx.prepared("INSERT OR IGNORE INTO events (id,kind,origin,confidence,evidence_observation_ids,created_at,corrected_by,meter_id,principal_id,reason,last_seen_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(`${kind}:${heartbeat.owner}:${heartbeat.last_beat_at}`, kind, "vendor_reported", 1, "[]", at, null, null, null, heartbeat.owner, null, JSON.stringify(metadata));
  }

  private heartbeatRow(owner: string): Heartbeat | undefined {
    const row = this.ctx.prepared("SELECT * FROM heartbeats WHERE owner = ?").get(owner);
    return row ? heartbeatFromRow(row) : undefined;
  }

  /**
   * Records or refreshes one owner's heartbeat lease. `resumeSentence`
   * `undefined` keeps whatever was registered before (a plain re-beat need
   * not repeat it); `null` clears it explicitly. A beat that finds this
   * heartbeat currently lapsed closes the lapse immediately -- rather than
   * waiting for the next poll's checkHeartbeatLapses to notice -- and emits
   * exactly one `heartbeat_restored` event for it.
   */
  heartbeatBeat(owner: string, intervalMs: number, resumeSentence: string | null | undefined, now = new Date()): Heartbeat {
    const trimmed = owner.trim();
    if (!trimmed) throw new Error("owner is required");
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error("interval must be positive");
    const at = now.toISOString();
    const existing = this.heartbeatRow(trimmed);
    if (existing?.lapsed_since) this.addHeartbeatEvent("heartbeat_restored", existing, at);
    const resume = resumeSentence === undefined ? existing?.resume_sentence ?? null : resumeSentence;
    this.ctx.prepared(`INSERT INTO heartbeats (owner,interval_ms,resume_sentence,started_at,last_beat_at,lapsed_since,updated_at) VALUES (?,?,?,?,?,NULL,?)
      ON CONFLICT(owner) DO UPDATE SET interval_ms = excluded.interval_ms, resume_sentence = excluded.resume_sentence, last_beat_at = excluded.last_beat_at, lapsed_since = NULL, updated_at = excluded.updated_at`)
      .run(trimmed, Math.round(intervalMs), resume, existing?.started_at ?? at, at, at);
    return this.heartbeatRow(trimmed)!;
  }

  /** Deregisters a heartbeat lease. Returns false when there was none --
   * an idempotent stop is not an error. Does not itself emit
   * `heartbeat_restored`: a deliberate stop is not a recovery worth a
   * notification, and a lapsed heartbeat that is simply stopped should stay
   * silent rather than announce a restore that never happened. */
  heartbeatStop(owner: string): boolean {
    const trimmed = owner.trim();
    if (!trimmed) throw new Error("owner is required");
    if (!this.heartbeatRow(trimmed)) return false;
    this.ctx.prepared("DELETE FROM heartbeats WHERE owner = ?").run(trimmed);
    return true;
  }

  /** Every registered heartbeat, most recently updated first. Reads as empty
   * on a pre-migration-4 schema (see hasHeartbeatSchema()) rather than
   * throwing "no such table". */
  heartbeats(): Heartbeat[] {
    if (!this.hasHeartbeatSchema()) return [];
    return this.ctx.prepared("SELECT * FROM heartbeats ORDER BY updated_at DESC").all().map(heartbeatFromRow);
  }

  /**
   * The daemon's per-poll pass: every heartbeat not already marked lapsed
   * whose last beat is now overdue by more than 2x its own interval gets
   * `lapsed_since` set to `now` and exactly one `heartbeat_lapsed` event --
   * INSERT OR IGNORE on addHeartbeatEvent's deterministic id means a poll
   * that somehow runs twice for the same lapse still produces only one.
   * Never called from a beat/stop path, only from the daemon's own poll
   * loop, so a heartbeat never lapses because a caller happened to invoke
   * this at an unusual moment.
   */
  checkHeartbeatLapses(now = new Date()): void {
    const at = now.toISOString();
    for (const row of this.ctx.prepared("SELECT * FROM heartbeats WHERE lapsed_since IS NULL").all()) {
      const heartbeat = heartbeatFromRow(row);
      const elapsedMs = now.getTime() - Date.parse(heartbeat.last_beat_at);
      if (!Number.isFinite(elapsedMs) || elapsedMs <= heartbeat.interval_ms * 2) continue;
      this.ctx.prepared("UPDATE heartbeats SET lapsed_since = ?, updated_at = ? WHERE owner = ? AND lapsed_since IS NULL").run(at, at, heartbeat.owner);
      this.addHeartbeatEvent("heartbeat_lapsed", heartbeat, at);
    }
  }

  /** True while `owner` has a registered heartbeat currently considered
   * lapsed. An owner with no heartbeat at all is never "lapsed" -- that is
   * simply an orchestrator that never opted in, not a missed one. */
  heartbeatLapsed(owner: string): boolean {
    return this.heartbeatRow(owner.trim())?.lapsed_since != null;
  }

  private addTimerMissedEvent(timer: Timer, at: string): void {
    const metadata: NonNullable<HeadroomEvent["metadata"]> = { owner: timer.owner, timer_name: timer.name, action: timer.action };
    // meter_id and principal_id are both null, same as addHeartbeatEvent
    // above: the owner is an orchestrator identity, not a vendor account or
    // meter, so it belongs only in `reason`/metadata, never in the column a
    // reader would otherwise read as "this event is about that principal".
    this.ctx.prepared("INSERT OR IGNORE INTO events (id,kind,origin,confidence,evidence_observation_ids,created_at,corrected_by,meter_id,principal_id,reason,last_seen_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(`timer_missed:${timer.owner}:${timer.name}:${timer.at}`, "timer_missed", "vendor_reported", 1, "[]", at, null, null, null, timer.owner, null, JSON.stringify(metadata));
  }

  /** Registers (or replaces, by the same owner+name) one named wake-up. A
   * timer already fired or cleared under this owner+name is simply replaced
   * by the new one, same as re-registering any other schedule -- attempts
   * and failed_at reset too, so a re-set timer always gets a fresh delivery
   * budget, and so do claimed_at/claim_token/delivery_id: an in-flight
   * delivery of the OLD registration must never be able to confirm the NEW
   * one as fired (its claim_token no longer matches any live row), and a
   * fresh delivery_id means its inbox identity can never collide with
   * whatever the old registration's own (possibly still in-flight) delivery
   * already wrote.
   *
   * `owner` must be a valid inbox session id (the same SESSION_ID_PATTERN
   * rule inbox.ts's own assertSessionId enforces) since a timer is always
   * delivered there -- refused up front rather than stored and left to fail
   * every delivery attempt forever. Likewise, the exact file
   * `src/inbox.ts`'s `sendInboxMessageAt` will write for delivery --
   * envelope wrapper, pretty-print whitespace, and all, not just the inner
   * `{ timer, at, action }` body -- must already fit under the inbox's own
   * per-message byte cap, checked here (via the same `serializeInboxEnvelope`
   * inbox.ts itself writes with) before the row is ever stored, rather than
   * discovered only once delivery starts failing and readInbox() silently
   * refuses the oversized file it already wrote. */
  setTimer(owner: string, name: string, at: string, action: string, ifMissed: "notify" | "drop", now = new Date()): Timer {
    const trimmedOwner = owner.trim();
    const trimmedName = name.trim();
    if (!trimmedOwner || !trimmedName) throw new Error("owner and name are required");
    if (!SESSION_ID_PATTERN.test(trimmedOwner) || isReservedSessionId(trimmedOwner)) throw new Error("owner must be a valid inbox session id: 1 to 64 characters of A-Z a-z 0-9 . _ - (not a bare . or ..), since a timer is delivered there");
    if (!action.trim()) throw new Error("action is required");
    if (!Number.isFinite(Date.parse(at))) throw new Error("at must be a valid ISO instant");
    const isoAt = new Date(at).toISOString();
    const deliveryId = generateTimerDeliveryId();
    // The real send (src/heartbeat.ts's fireDueTimers) uses `now.toISOString()`
    // at delivery time, not this one -- but every ISO instant serializes to
    // the same 24-character length, so this estimate's byte count is exact
    // regardless of the gap between "set" and "delivered".
    const fileText = serializeInboxEnvelope({ kind: TIMER_DELIVERY_KIND, to: trimmedOwner, from: TIMER_DELIVERY_FROM, at: now.toISOString(), deliveryId, body: { timer: trimmedName, at: isoAt, action } });
    const fileBytes = Buffer.byteLength(fileText, "utf8");
    if (fileBytes > SAFE_READ_MAX_BYTES) throw new Error(`timer action is too large to ever be delivered: the serialized inbox file would be ${fileBytes} bytes, over the ${SAFE_READ_MAX_BYTES} byte cap`);
    const createdAt = now.toISOString();
    this.ctx.prepared(`INSERT INTO timers (owner,name,at,action,if_missed,created_at,fired_at,cleared_at,attempts,failed_at,claimed_at,claim_token,delivery_id) VALUES (?,?,?,?,?,?,NULL,NULL,0,NULL,NULL,NULL,?)
      ON CONFLICT(owner,name) DO UPDATE SET at = excluded.at, action = excluded.action, if_missed = excluded.if_missed, created_at = excluded.created_at, fired_at = NULL, cleared_at = NULL, attempts = 0, failed_at = NULL, claimed_at = NULL, claim_token = NULL, delivery_id = excluded.delivery_id`)
      .run(trimmedOwner, trimmedName, isoAt, action, ifMissed, createdAt, deliveryId);
    return timerFromRow(this.ctx.prepared("SELECT * FROM timers WHERE owner = ? AND name = ?").get(trimmedOwner, trimmedName)!);
  }

  /** Pending timers (never fired, never cleared, never given up on) for one
   * owner, or every owner's when omitted, soonest due first. Below
   * HEARTBEATS_SCHEMA_VERSION (the `timers` table does not exist at all)
   * this reads as empty rather than throwing "no such table". Between that
   * and TIMER_DELIVERY_SCHEMA_VERSION (the table exists but not yet its
   * `failed_at` column) the `failed_at IS NULL` term is dropped from the
   * query instead of throwing "no such column": every pending row on that
   * older shape is genuinely pending, since a database that old can never
   * have given up on one in the first place. `timerFromRow` already
   * synthesizes `attempts: 0, failed_at: null` for a row missing those
   * columns. This never needs to reason about a delivery claim
   * (`claimed_at`/`claim_token`, see claimTimer()'s own doc comment): a
   * timer currently mid-delivery still belongs in this list exactly like
   * any other not-yet-fired one. */
  timers(owner?: string): Timer[] {
    const version = this.ctx.schemaVersion();
    if (version < HEARTBEATS_SCHEMA_VERSION) return [];
    const excludeFailed = version >= TIMER_DELIVERY_SCHEMA_VERSION ? " AND failed_at IS NULL" : "";
    const filter = owner ? `WHERE owner = ? AND fired_at IS NULL AND cleared_at IS NULL${excludeFailed}` : `WHERE fired_at IS NULL AND cleared_at IS NULL${excludeFailed}`;
    return this.ctx.prepared(`SELECT * FROM timers ${filter} ORDER BY at ASC`).all(...(owner ? [owner] : [])).map(timerFromRow);
  }

  /** Pending timers at or past `now`, oldest due first -- the daemon's own
   * per-poll/per-maintenance-pass firing query. Excludes a timer
   * `releaseTimerClaim` has already given up on (`failed_at` set,
   * MAX_TIMER_DELIVERY_ATTEMPTS reached), same as an already-fired or
   * already-cleared one. A timer whose claim (`claimed_at`) is still fresh
   * -- another pass is presumably delivering it right now -- is also
   * excluded; one whose claim has gone stale (older than `claimStaleMs`,
   * covering a hang that never crashed the process outright) is offered up
   * again. Only ever reachable through the daemon's own fully-migrated
   * store (never `openReadOnly()`), so no schema-compat concern here the
   * way `timers()` above has. */
  dueTimers(now = new Date(), claimStaleMs = TIMER_CLAIM_STALE_MS): DueTimer[] {
    const staleThreshold = new Date(now.getTime() - claimStaleMs).toISOString();
    return this.ctx.prepared("SELECT * FROM timers WHERE fired_at IS NULL AND cleared_at IS NULL AND failed_at IS NULL AND at <= ? AND (claimed_at IS NULL OR claimed_at <= ?) ORDER BY at ASC")
      .all(now.toISOString(), staleThreshold)
      .map((row) => ({ ...timerFromRow(row), delivery_id: deliveryIdOf(row) }));
  }

  /**
   * Claims one due timer for delivery, before src/heartbeat.ts's
   * fireDueTimers ever attempts the actual inbox write (filesystem I/O this
   * synchronous store cannot do itself). This is a *recoverable* claim: it
   * records `claimed_at`/a fresh `claim_token`, never the terminal
   * `fired_at` -- that is set later, only by `confirmTimerDelivered`, once
   * the inbox message is actually known durable. A claim a delivery attempt
   * never resolves (process crash, or the daemon's own `stop()` racing this
   * call) is therefore never mistaken for "delivered": it simply goes stale
   * and `dueTimers()` offers the row again once `claimStaleMs` has passed,
   * or immediately once this process restarts (`reclaimStaleTimerClaims()`,
   * called unconditionally on daemon start).
   *
   * The same atomic `UPDATE ... WHERE claimed_at IS NULL OR claimed_at <=
   * ?` guard that makes a stale claim reclaimable is also what makes two
   * overlapping firing passes safe: whichever `UPDATE` lands first wins
   * (`changes` becomes 0 for the loser, which gets `undefined` back), never
   * a duplicate claim. Also raises one `timer_missed` event when
   * `if_missed` is `notify` and this owner's heartbeat is currently lapsed
   * -- `addTimerMissedEvent`'s own deterministic id keeps this idempotent
   * even across a reclaimed retry of the same timer.
   *
   * Returns the claimed row plus its fresh `claim_token` (the caller's
   * proof of this exact claim, required by both `confirmTimerDelivered` and
   * `releaseTimerClaim`), or `undefined` when nothing matched -- already
   * claimed by a concurrent pass, already terminal, gone, not actually due
   * (see `at <= now` below), or -- with `expectedDeliveryId` given --
   * replaced by a different registration since the caller's own snapshot.
   *
   * `expectedDeliveryId`: fireDueTimers's own `dueTimers()` scan is a
   * snapshot, taken before any of that pass's deliveries start; awaiting
   * an earlier timer's delivery in the same pass is a real gap in which a
   * LATER snapshot entry's row can be replaced (a fresh `setTimer` for the
   * same owner+name, e.g. with a future `at`). Without this check, this
   * call would still happily re-claim that row under its OLD place in the
   * snapshot: `at <= now` alone is not enough (the replacement can itself
   * already be due), only the exact registration identity is. A caller
   * with no snapshot to protect (a direct `headroom timer` RPC, every
   * existing test that predates this) passes `undefined` and skips the
   * check, same as before.
   */
  claimTimer(owner: string, name: string, now = new Date(), claimStaleMs = TIMER_CLAIM_STALE_MS, expectedDeliveryId?: number | null): ClaimedTimer | undefined {
    const nowIso = now.toISOString();
    const staleThreshold = new Date(now.getTime() - claimStaleMs).toISOString();
    const row = this.ctx.prepared("SELECT * FROM timers WHERE owner = ? AND name = ? AND at <= ? AND fired_at IS NULL AND cleared_at IS NULL AND failed_at IS NULL AND (claimed_at IS NULL OR claimed_at <= ?)").get(owner, name, nowIso, staleThreshold);
    if (!row) return undefined;
    // A row set before ADD_TIMER_DELIVERY_ID migrated in (delivery_id
    // NULL, the column added with no backfill) gets one assigned right
    // here, atomically with the claim itself -- simpler and safer than
    // ever claiming a row with no delivery identity to hand fireDueTimers.
    const existingDeliveryId = deliveryIdOf(row);
    if (expectedDeliveryId !== undefined && existingDeliveryId !== expectedDeliveryId) return undefined;
    const claimToken = randomUUID();
    const deliveryId = existingDeliveryId ?? generateTimerDeliveryId();
    // The check above only proves the row's identity as of the SELECT that
    // already happened -- a different connection can still replace this
    // exact row (a fresh setTimer for the same owner+name) in the gap
    // between that SELECT and this UPDATE. `delivery_id IS ?` repeats the
    // identity check as part of the SAME atomic statement that performs the
    // claim, so a replacement landing in that gap makes this UPDATE match
    // zero rows instead of claiming whatever is live now under the identity
    // that was true a moment ago. Omitted entirely when the caller passed
    // no `expectedDeliveryId` (a direct RPC claim with no snapshot to
    // protect), matching the pre-check just above.
    const deliveryIdGuard = expectedDeliveryId !== undefined ? " AND delivery_id IS ?" : "";
    const updateParams: unknown[] = [nowIso, claimToken, deliveryId, owner, name, nowIso, staleThreshold];
    if (expectedDeliveryId !== undefined) updateParams.push(expectedDeliveryId);
    const claimed = this.ctx.prepared(`UPDATE timers SET claimed_at = ?, claim_token = ?, delivery_id = ? WHERE owner = ? AND name = ? AND at <= ? AND fired_at IS NULL AND cleared_at IS NULL AND failed_at IS NULL AND (claimed_at IS NULL OR claimed_at <= ?)${deliveryIdGuard}`)
      .run(...updateParams);
    if (Number(claimed.changes) === 0) return undefined; // lost the race to a concurrent claim or a replacement since the SELECT above
    const timer: ClaimedTimer = { ...timerFromRow(row), claim_token: claimToken, delivery_id: deliveryId };
    if (timer.if_missed === "notify" && this.heartbeatLapsed(owner)) this.addTimerMissedEvent(timer, nowIso);
    return timer;
  }

  /** Marks a claimed timer's delivery as durable -- the one and only place
   * `fired_at` is ever set. Called by src/heartbeat.ts's fireDueTimers only
   * after `src/inbox.ts`'s `sendInboxMessageAt` confirms the inbox message
   * itself is on disk (freshly written, or already there from an earlier
   * attempt this same call recognizes and treats as already-delivered --
   * see that function's own doc comment for why that makes the whole
   * claim-deliver-confirm sequence idempotent by timer identity even across
   * a crash-and-retry). Only acts when `claimToken` still matches the live
   * claim: a confirm racing a reclaim that already gave this timer to a
   * different pass is simply a no-op (`false`), never a stale write. */
  confirmTimerDelivered(owner: string, name: string, claimToken: string, now = new Date()): boolean {
    const result = this.ctx.prepared("UPDATE timers SET fired_at = ?, claimed_at = NULL, claim_token = NULL WHERE owner = ? AND name = ? AND claim_token = ? AND fired_at IS NULL AND cleared_at IS NULL")
      .run(now.toISOString(), owner, name, claimToken);
    return Number(result.changes) > 0;
  }

  /** Releases a claim a delivery attempt is known to have failed (the inbox
   * write itself threw), so a later firing pass sees this timer as pending
   * again immediately, without waiting out `dueTimers()`'s own staleness
   * window -- bounded: this also bumps `attempts`, and once it reaches
   * `maxAttempts` the claim is released into `failed_at` instead of back to
   * pending. `failed_at` permanently excludes the row from
   * `dueTimers`/`nextMaintenanceDeadline` (never a delete -- same reasoning
   * as `fired_at`/`cleared_at`, the row and its now-known reason stay
   * inspectable). Only ever acts on the exact claim it was given
   * (`claimToken` must still match): a timer independently cleared, or
   * reclaimed/confirmed by a different pass in between, is never clobbered
   * by a stale release. Returns `undefined` when that guard did not match
   * (nothing to update), otherwise the attempt count just recorded and
   * whether this call is what gave up on it for good. */
  releaseTimerClaim(owner: string, name: string, claimToken: string, now = new Date(), maxAttempts = MAX_TIMER_DELIVERY_ATTEMPTS): { attempts: number; permanentlyFailed: boolean } | undefined {
    const row = this.ctx.prepared("SELECT attempts FROM timers WHERE owner = ? AND name = ? AND claim_token = ? AND fired_at IS NULL AND cleared_at IS NULL").get(owner, name, claimToken) as { attempts: number } | undefined;
    if (!row) return undefined;
    const attempts = row.attempts + 1;
    if (attempts >= maxAttempts) {
      this.ctx.prepared("UPDATE timers SET attempts = ?, failed_at = ?, claimed_at = NULL, claim_token = NULL WHERE owner = ? AND name = ? AND claim_token = ?").run(attempts, now.toISOString(), owner, name, claimToken);
      return { attempts, permanentlyFailed: true };
    }
    this.ctx.prepared("UPDATE timers SET attempts = ?, claimed_at = NULL, claim_token = NULL WHERE owner = ? AND name = ? AND claim_token = ?").run(attempts, owner, name, claimToken);
    return { attempts, permanentlyFailed: false };
  }

  /** Resets every outstanding delivery claim unconditionally. Called once,
   * by daemon.ts's `start()`, before the maintenance scheduler's first
   * pass -- never during ordinary operation, where `dueTimers()`'s own
   * staleness window (`claimStaleMs`) is what recovers a hung claim instead.
   * A fresh daemon process starting up is proof that any claim found here
   * is orphaned: this daemon refuses to start while another instance
   * already holds its socket (see daemon.ts's `prepareSocket`), so no other
   * process can still be mid-delivery against this store right now.
   * Deliberately does not touch `attempts`/`failed_at`: a reclaimed timer
   * keeps whatever delivery budget it already spent. Returns the number of
   * rows reclaimed, for the caller's own log line. */
  reclaimStaleTimerClaims(): number {
    const result = this.ctx.prepared("UPDATE timers SET claimed_at = NULL, claim_token = NULL WHERE claimed_at IS NOT NULL AND fired_at IS NULL AND cleared_at IS NULL").run();
    return Number(result.changes);
  }

  /** Idempotent: clearing an already-cleared or already-fired timer is not
   * an error, it simply has nothing left to do. Returns false when no row
   * matched owner+name at all. */
  clearTimer(owner: string, name: string, now = new Date()): boolean {
    const row = this.ctx.prepared("SELECT * FROM timers WHERE owner = ? AND name = ?").get(owner, name);
    if (!row) return false;
    this.ctx.prepared("UPDATE timers SET cleared_at = ? WHERE owner = ? AND name = ? AND cleared_at IS NULL").run(now.toISOString(), owner, name);
    return true;
  }

  /**
   * The earliest instant the daemon's own maintenance scheduler (daemon.ts's
   * `scheduleMaintenance`) needs to wake up for: whichever comes first of the
   * soonest pending timer's `at`, or the soonest still-live heartbeat's own
   * lapse deadline (`last_beat_at + interval_ms * 2`, the same threshold
   * `checkHeartbeatLapses` uses). `undefined` when neither a pending timer
   * nor a non-lapsed heartbeat exists -- the scheduler falls back to its own
   * capped default poll in that case rather than sleeping forever, since a
   * `timer_set` or `heartbeat_beat` racing in right after this read must
   * still be picked up promptly.
   */
  nextMaintenanceDeadline(): Date | undefined {
    const soonestTimer = this.ctx.prepared("SELECT at FROM timers WHERE fired_at IS NULL AND cleared_at IS NULL AND failed_at IS NULL ORDER BY at ASC LIMIT 1").get() as { at: string } | undefined;
    let earliest = soonestTimer ? Date.parse(soonestTimer.at) : undefined;
    for (const row of this.ctx.prepared("SELECT interval_ms, last_beat_at FROM heartbeats WHERE lapsed_since IS NULL").all() as { interval_ms: number; last_beat_at: string }[]) {
      const deadline = Date.parse(row.last_beat_at) + row.interval_ms * 2;
      if (!Number.isFinite(deadline)) continue;
      if (earliest === undefined || deadline < earliest) earliest = deadline;
    }
    return earliest === undefined ? undefined : new Date(earliest);
  }
}
