import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, open, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { LearnedCost } from "./cost.js";
import { type BankedCreditSource, creditsLapsed, creditSource, isCreditsObservation, usableCredits } from "./credits.js";
import { IDLE_WINDOW_REASON, idleContradictionReason, isInferredFailureReason, normalizeObservations } from "./engine/observation.js";
import { confirmFreeReset } from "./free-reset.js";
import { appendDaemonLog } from "./logs.js";
import { CURRENT_SCHEMA_VERSION, NewerSchemaError, runMigrations, schemaVersion, WINDOW_CLASS, WINDOW_DURATION } from "./migrations.js";
import { type BurnInfo, emptyInSeconds, leastSquaresBurnPerHour } from "./pace.js";
import { defaultPolicy, isAcceptedLaneReading, paceDecision } from "./policy.js";
import { encodeResetSeen } from "./resets.js";
import { redact } from "./security.js";
import { legacyDatabasePath, safeDatabasePath } from "./store-files.js";
import { LeaseStore, type SpendLedgerRow } from "./store-leases.js";
import { ModelStore } from "./store-models.js";
import { NotifyStore, type SourceHealthOutage } from "./store-notify.js";
import { canonicalMeterId, canonicalWindow, canonicalWindowJson, eventFromRow, json, observationFromRow, parseJson, redactDeep, type Row, windowSqlMatch } from "./store-rows.js";
import { type ClaimedTimer, type DueTimer, MAX_TIMER_DELIVERY_ATTEMPTS, TIMER_CLAIM_STALE_MS, TimerStore } from "./store-timers.js";
import type { EventKind, HeadroomEvent, Heartbeat, KnownModel, LastKnownReading, Lease, NotifyDelivery, Observation, SpendRow, StoredObservation, Timer } from "./types.js";

/** How long an unscheduled reset (issue #20) stays called out: the status
 * row's "(unscheduled)" note, the grouped view's own line, and gate/plan/
 * fill's `notices` all share this one window, so a human and an
 * orchestrator agree on how long "recent" means. */
export const UNSCHEDULED_RESET_HOURS = 24;

/** A drop of at least one percentage point to zero, below half the previous
 * usage, or by at least 20 points: a reset or raised limit rather than noise.
 * Shared by classifyUsageDrop and burnRateFor so event detection and the
 * burn-rate sample boundary agree on where usage dropped. */
function isUsageReset(oldUsed: number, newUsed: number): boolean {
  return oldUsed > 0 && oldUsed - newUsed >= 1 && (newUsed === 0 || newUsed < oldUsed * 0.5 || oldUsed - newUsed >= 20);
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }; get(...params: unknown[]): Record<string, unknown> | undefined; all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

type DatabaseConstructor = new (path: string, options?: { readOnly?: boolean }) => Database;

// Node 26 ships SQLite. createRequire keeps Vitest/Vite from trying to resolve
// this built-in as a browser module while preserving a dependency-free runtime.
const DatabaseSync = (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: DatabaseConstructor }).DatabaseSync;

/** A vendor window change is not trusted until the next poll agrees. The
 * marker deliberately lives in daemon_state rather than memory: a daemon
 * restart in the ordinary poll interval must not turn the second reading back
 * into a first reading. */
interface VendorWindowSuspect {
  baseline_id: number;
  suspect_id: number;
  baseline_resets_at: string | null;
  suspect_resets_at: string | null;
}

type VendorWindowTransition =
  | { kind: "normal" }
  | { kind: "idle" }
  | { kind: "repeat" }
  | { kind: "idle-confirmed"; suspect: VendorWindowSuspect }
  | { kind: "activation" }
  | { kind: "rollover"; baseline: StoredObservation }
  | { kind: "suspect"; baseline: StoredObservation }
  | { kind: "accepted"; suspect: VendorWindowSuspect }
  | { kind: "flip"; suspect: VendorWindowSuspect };

/** One meter lane as the stale-lane canary sees it. `meter_ids` lists every
 * stored spelling that folds into the canonical `meter_id`. */
export interface LaneRecord {
  principal_id: string;
  meter_id: string;
  /** 0 for a meter that has only ever failed without a window. */
  window_minutes: number;
  last_accepted_at: string | null;
  first_attempt_at: string;
  meter_ids: string[];
}

export interface PlanDowngrade {
  principal: string;
  from: string;
  to: string;
  since: string;
  acknowledged: boolean;
}

/** The compact, deliberately vendor-neutral shape used by `headroom credits`.
 * The raw observation is still available from history/status for audit detail. */
export interface CreditBalance {
  principal: string;
  meter: string;
  available: number;
  expires_at: string | null;
  source: BankedCreditSource;
  lapsed: boolean;
}

export class HeadroomStore {
  private constructor(private readonly db: Database, private readonly dbPath: string, private readonly readOnly = false) {}

  private readonly timerStore = new TimerStore({
    prepared: (sql) => this.prepared(sql),
    schemaVersion: () => this.schemaVersion(),
  });

  private readonly notifyStore = new NotifyStore({
    daemonState: (key) => this.daemonState(key),
    exec: (sql) => this.db.exec(sql),
    prepared: (sql) => this.prepared(sql),
    setDaemonState: (key, value) => this.setDaemonState(key, value),
  });

  private readonly modelStore = new ModelStore({
    daemonState: (key) => this.daemonState(key),
    exec: (sql) => this.db.exec(sql),
    latestPerWindow: (meterId) => this.latestPerWindow(meterId),
    prepared: (sql) => this.prepared(sql),
    setDaemonState: (key, value) => this.setDaemonState(key, value),
  });

  private readonly leaseStore = new LeaseStore({
    exec: (sql) => this.db.exec(sql),
    prepared: (sql) => this.prepared(sql),
    schemaVersion: () => this.schemaVersion(),
    freshBaseline: (current) => this.freshBaseline(current),
    readOnly: () => this.readOnly,
    sameReset: (left, right) => this.sameReset(left, right),
  });

  /**
   * Every read/write method below goes through this instead of calling
   * `this.db.prepare(sql)` directly, keyed by the exact SQL text: SQLite's
   * own prepare step (parsing + query planning) is real, measurable CPU
   * cost, and a single `insert()` call prepares roughly a dozen statements
   * -- all of them the same handful of SQL strings, over and over, since
   * this is one JS thread on one DatabaseSync connection and every caller
   * already re-binds its own parameters on each call. Re-preparing them
   * fresh on every observation was the dominant cost behind a poll's own
   * synchronous writes running long enough to occasionally block a
   * concurrent `health` reply past its 2s budget (measured ~3.4x the wall
   * time of an equivalent poll over 1000 observations; see this repo's
   * cached-reads work). A handful of call sites build genuinely dynamic SQL
   * text (a `WHERE id IN (?,?,...)` list sized to its caller's argument
   * count) -- those still cache correctly, just with one entry per distinct
   * list length, which stays small and bounded by this project's own scale
   * (meters, leases, or ids per batch -- never an unbounded stream), so the
   * cache is never cleared or capped.
   */
  private readonly statements = new Map<string, ReturnType<Database["prepare"]>>();
  private latestCache?: { key: string; at: number; rows: StoredObservation[] };
  private prepared(sql: string): ReturnType<Database["prepare"]> {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }

  static async open(home?: string): Promise<HeadroomStore> {
    const path = await safeDatabasePath(home);
    // DatabaseSync creates a missing file with the process umask. Pre-create it
    // with an explicit mode so concurrent direct readers cannot observe a 0644
    // database between creation and the chmod below.
    const descriptor = await open(path, "a", 0o600);
    await descriptor.close();
    const db = new DatabaseSync(path);
    // Checked before anything else touches the connection: a database a
    // newer Headroom wrote is refused outright, with no PRAGMA, no journal
    // mode change, no migration -- nothing here ever writes to a shape this
    // binary does not understand.
    const version = schemaVersion(db);
    if (version > CURRENT_SCHEMA_VERSION) {
      db.close();
      throw new NewerSchemaError(version, CURRENT_SCHEMA_VERSION);
    }
    const store = new HeadroomStore(db, path);
    // Direct CLI reads may briefly overlap the daemon. WAL permits readers with
    // its writer; the busy timeout turns a short writer handoff into a wait,
    // rather than an immediate "database is locked" failure.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    await store.migrate(resolve(path, ".."));
    const legacy = await legacyDatabasePath(resolve(path, ".."));
    if (legacy) await store.mergePriorDatabase(legacy, resolve(path, ".."));
    store.normalizeExhaustedReportExpiry();
    if (process.platform !== "win32") for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
      try { await chmod(candidate, 0o600); } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return store;
  }

  /**
   * Read-only, non-migrating open for compatibility lookups only (currently
   * status-normalization.ts's older-daemon path). `open()` always runs schema
   * migrations and data repairs (migrate(), mergePriorDatabase(),
   * normalizeExhaustedReportExpiry(), even the WAL journal-mode PRAGMA) --
   * fine for the daemon or a CLI that owns the database, but a newer CLI
   * reading alongside an OLDER daemon that is still running against this
   * file must never upgrade its schema out from under it. This connection
   * skips every one of those steps and SQLite itself refuses any write
   * against it. It never creates a missing file either: same as any other
   * read-only failure, a caller here must fail closed rather than fall back
   * to a writable open.
   */
  static async openReadOnly(home?: string): Promise<HeadroomStore> {
    const path = await safeDatabasePath(home);
    const db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    return new HeadroomStore(db, path, true);
  }

  close(): void { this.db.close(); }

  /** Upgrade old `{ until: null }` exhausted markers in place. The original
   * report implementation treated those as permanent, so do this at open
   * time as well as for newly created reports: status immediately shows the
   * expiry, even before any caller happens to run a dispatch check. */
  private normalizeExhaustedReportExpiry(now = new Date()): void {
    const rows = this.prepared("SELECT key, value FROM daemon_state WHERE key LIKE 'exhausted:%'").all();
    for (const row of rows) {
      const meterId = String(row.key).slice("exhausted:".length);
      let state: { active?: boolean; until?: string | null; note?: string | null; report_id?: string; binding_window_minutes?: number };
      try { state = JSON.parse(String(row.value)) as typeof state; } catch { continue; }
      if (state.active === false || (state.until && Number.isFinite(Date.parse(state.until)))) continue;
      const binding = this.latestPerWindow(meterId)
        .filter((item) => item.window?.minutes && item.quantity?.unit === "percent")
        .sort((left, right) => left.window!.minutes! - right.window!.minutes!)[0];
      const expiresAt = binding?.resets_at && Number.isFinite(Date.parse(binding.resets_at))
        ? new Date(binding.resets_at).toISOString()
        : new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
      this.prepared("UPDATE observations SET resets_at = ? WHERE meter_id = ? AND json_extract(metadata_json, '$.exhausted') = 1 AND COALESCE(json_extract(metadata_json, '$.exhausted_ignored'), 0) = 0")
        .run(expiresAt, meterId);
      this.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ ...state, active: true, until: expiresAt, binding_window_minutes: state.binding_window_minutes ?? binding?.window?.minutes }));
    }
  }

  /** The schema version this open connection is on, read live from
   * `PRAGMA user_version` -- see migrations.ts. `headroom doctor` shows this
   * next to the binary's own CURRENT_SCHEMA_VERSION. */
  schemaVersion(): number { return schemaVersion(this.db); }

  /** A byte-for-byte copy of the database file, taken once before each
   * migration numbered above the baseline (never for the baseline itself --
   * see migrations.ts's runMigrations), named after the version being
   * upgraded FROM. If that file already exists -- a previous attempt backed
   * up and then failed partway through the migration itself -- it is left
   * alone rather than overwritten with a since-modified copy: the backup is
   * kept once, from the last known-good version. WAL is checkpointed first
   * so the single file this copies actually holds everything; without it, a
   * recent write could still be sitting in `-wal` only. */
  private async backupBeforeMigration(fromVersion: number): Promise<void> {
    try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* best effort */ }
    try {
      await copyFile(this.dbPath, `${this.dbPath}.bak-${fromVersion}`, fsConstants.COPYFILE_EXCL);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  /** Preserve observation history from the transient post-rename legacy store,
   * then remove that duplicate only after the INSERT and audit succeed. */
  private async mergePriorDatabase(legacy: string, home: string): Promise<void> {
    const quoted = legacy.replaceAll("'", "''");
    this.db.exec(`ATTACH DATABASE '${quoted}' AS legacy`);
    let legacyCount = 0;
    let currentCount = 0;
    try {
      const table = this.prepared("SELECT name FROM legacy.sqlite_master WHERE type = 'table' AND name = 'observations'").get();
      currentCount = Number(this.prepared("SELECT COUNT(*) AS count FROM observations").get()?.count ?? 0);
      if (table) {
        legacyCount = Number(this.prepared("SELECT COUNT(*) AS count FROM legacy.observations").get()?.count ?? 0);
        if (legacyCount) this.db.exec(`INSERT INTO observations
          (principal_id,meter_id,window_json,quantity_json,resets_at,observed_at,fetched_at,source,truth,freshness,confidence,adapter_version,upstream_schema_version,reason,metadata_json)
          SELECT principal_id,meter_id,window_json,quantity_json,resets_at,observed_at,fetched_at,source,truth,freshness,confidence,adapter_version,upstream_schema_version,reason,metadata_json FROM legacy.observations`);
      }
      this.audit("migration", ["merge_legacy_", "ta", "lly_db"].join(""), null, `headroom.db observations=${currentCount}; ${["ta", "lly.db"].join("")} observations=${legacyCount}; merged=${legacyCount}`);
    } finally { this.db.exec("DETACH DATABASE legacy"); }
    for (const candidate of [legacy, `${legacy}-wal`, `${legacy}-shm`]) {
      try { await unlink(candidate); } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    await appendDaemonLog(`migration: merged ${["ta", "lly.db"].join("")} observations=${legacyCount} into headroom.db observations=${currentCount}; removed legacy database`, home);
  }

  private async migrate(home: string): Promise<void> {
    // Numbered, versioned schema migrations (table/column shape) -- see
    // migrations.ts. This is separate from the string-keyed data repairs
    // below, which predate schema versioning and stay exactly as they were.
    await runMigrations(this.db, (fromVersion) => this.backupBeforeMigration(fromVersion));
    this.removeFalseResetSeenEvents();
    await this.backfillResetEvents(home);
    await this.collapseDuplicateSourceFailedEvents(home);
  }

  /**
   * A principal that stays down produced one new source_failed event per poll
   * (16 in 24h for two failing principals, observed live). detectEvents now
   * updates last_seen_at on the open event instead of inserting a new one
   * while a failure continues; this one-time pass repairs history written
   * before that fix by collapsing consecutive source_failed events for the
   * same meter (not separated by a source_recovered) into the first one,
   * carrying its last_seen_at forward to the last duplicate's timestamp.
   */
  private async collapseDuplicateSourceFailedEvents(home: string): Promise<void> {
    const migration = "2026-09-05-collapse-source-failed-duplicates";
    if (this.prepared("SELECT id FROM schema_migrations WHERE id = ?").get(migration)) return;
    const rows = this.prepared("SELECT * FROM events WHERE kind IN ('source_failed', 'source_recovered') ORDER BY meter_id ASC, created_at ASC, id ASC").all();
    const openByMeter = new Map<string, Row>();
    let collapsed = 0;
    for (const row of rows) {
      const meterId = String(row.meter_id);
      if (row.kind === "source_recovered") { openByMeter.delete(meterId); continue; }
      const open = openByMeter.get(meterId);
      if (open) {
        this.prepared("UPDATE events SET last_seen_at = ? WHERE id = ?").run(String(row.created_at), String(open.id));
        this.prepared("DELETE FROM events WHERE id = ?").run(String(row.id));
        collapsed += 1;
      } else {
        openByMeter.set(meterId, row);
      }
    }
    const summary = `collapsed ${collapsed} duplicate source_failed events across ${rows.length} candidates`;
    this.audit("migration", "collapse_source_failed_duplicates", null, summary);
    this.prepared("INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?,?)").run(migration, new Date().toISOString());
    await appendDaemonLog(summary, home);
  }

  /** Remove the transient reset labels caused by rolling zero-use windows whose
   * provider-derived reset timestamp advances on every poll. This deliberately
   * inspects its event evidence rather than trusting the old event confidence. */
  private removeFalseResetSeenEvents(): void {
    const migration = "2026-09-03-reset-seen-usage-drop";
    if (this.prepared("SELECT id FROM schema_migrations WHERE id = ?").get(migration)) return;
    const since = "2026-09-03T21:00:00.000Z";
    const candidates = this.prepared("SELECT * FROM events WHERE kind = 'reset_seen' AND origin = 'inferred' AND created_at >= ?").all(since);
    let removed = 0;
    for (const row of candidates) {
      const event = eventFromRow(row);
      const evidence = event.evidence_observation_ids.map((id) => this.prepared("SELECT * FROM observations WHERE id = ?").get(id)).filter((item): item is Row => Boolean(item)).map(observationFromRow);
      const previous = evidence[0];
      const current = evidence[1];
      const usageDropped = previous?.freshness === "fresh" && current?.freshness === "fresh"
        && previous.quantity?.used !== undefined && current.quantity?.used !== undefined
        && previous.quantity.used > 0 && (current.quantity.used === 0 || current.quantity.used < previous.quantity.used * 0.5);
      if (usageDropped) continue;
      this.prepared("DELETE FROM events WHERE id = ?").run(event.id);
      this.audit("migration", "remove_false_reset_seen", event.meter_id, `${event.id}: no usage drop`);
      removed += 1;
    }
    this.audit("migration", "remove_false_reset_seen_summary", null, `removed ${removed} inferred reset_seen events since ${since}`);
    this.prepared("INSERT INTO schema_migrations (id, applied_at) VALUES (?,?)").run(migration, new Date().toISOString());
  }

  /** Re-evaluate the last 7 days of observations per meter and window with the
   * current baseline and classification rules, so a principal that failed
   * across a real reset or a free reset still gets its event, even though the
   * original poll-time comparison only ever looked at the immediately prior
   * row. Also deletes reset evidence wrongly attributed to local pools, which
   * have no vendor reset schedule and must never carry reset events. Runs once. */
  private async backfillResetEvents(home: string): Promise<void> {
    const migration = "2026-09-04-reset-detection-backfill";
    if (this.prepared("SELECT id FROM schema_migrations WHERE id = ?").get(migration)) return;
    const localEvents = this.prepared(`SELECT DISTINCT e.id AS id FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind IN ('reset_seen', 'free_reset_used') AND json_extract(o.window_json, '$.kind') = 'state'`).all();
    for (const row of localEvents) this.prepared("DELETE FROM events WHERE id = ?").run(String(row.id));

    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rows = this.prepared("SELECT * FROM observations WHERE freshness = 'fresh' AND fetched_at >= ? ORDER BY fetched_at ASC, id ASC").all(since);
    const beforeCount = Number(this.prepared("SELECT COUNT(*) AS count FROM events WHERE kind IN ('reset_seen', 'free_reset_used')").get()?.count ?? 0);
    for (const row of rows) {
      const current = observationFromRow(row);
      const baseline = this.freshBaseline(current);
      if (baseline) this.classifyUsageDrop(baseline, current);
    }
    const afterCount = Number(this.prepared("SELECT COUNT(*) AS count FROM events WHERE kind IN ('reset_seen', 'free_reset_used')").get()?.count ?? 0);
    const summary = `reset detection backfill: reprocessed ${rows.length} fresh observations since ${since}; removed ${localEvents.length} local-pool reset events; inserted ${afterCount - beforeCount} reset events`;
    this.audit("migration", "backfill_reset_events", null, summary);
    // Record completion before the only await in this method: two stores can
    // open the same database concurrently, and nothing may yield between the
    // "not yet run" check above and marking it run, or both would redo it and
    // the second commit would collide on the schema_migrations primary key.
    this.prepared("INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?,?)").run(migration, new Date().toISOString());
    await appendDaemonLog(summary, home);
  }

  insert(observation: Observation): StoredObservation {
    // A log-derived fallback (Codex's session-log rate-limit reader, tagged
    // with a source ending in ":session-log") re-reads the same historical
    // event on every poll until a new one is logged. Once the store already
    // holds a reading at least as recent as that fixed, unchanging event for
    // this exact window, appending it again teaches nothing new and would
    // otherwise grow the table without bound -- worse, it plants a stale row
    // whose old fetched_at a plain "most recent" reader could still trip on
    // if a later poll's own fresh reading were ever missing.
    if (observation.window?.minutes && observation.source.endsWith(":session-log")) {
      const match = windowSqlMatch(observation.window);
      const existingRow = this.prepared(
        `SELECT * FROM observations WHERE meter_id = ? AND ${match.sql} ORDER BY fetched_at DESC, id DESC LIMIT 1`,
      ).get(observation.meter_id, ...match.params);
      if (existingRow) {
        const existing = observationFromRow(existingRow);
        if (Date.parse(existing.fetched_at) >= Date.parse(observation.fetched_at)) return existing;
      }
    }
    const resolved = this.resolveIdleContradiction(observation);
    const newBucket = this.newBucketName(resolved);
    const previous = this.previous(resolved);
    let transition = this.vendorWindowTransition(resolved);
    // A current panel paste is an explicit human observation of the vendor's
    // own UI. If it reports at least as much consumption as the accepted
    // baseline, accepting it cannot create capacity, and holding it behind a
    // stale lower probe result hides the urgent condition it was pasted to
    // communicate. A lower paste with a different reset remains suspect and
    // therefore cannot reopen capacity on one unconfirmed reading.
    const pastedHighUsage = resolved.source === "paste" && resolved.freshness === "fresh"
      && resolved.quantity?.unit === "percent" && resolved.quantity.used !== undefined
      && (() => {
        const baseline = this.acceptedWindowBaseline(resolved);
        return baseline?.quantity?.unit === "percent" && baseline.quantity.used !== undefined
          && resolved.quantity.used >= baseline.quantity.used;
      })();
    if (pastedHighUsage) transition = { kind: "normal" };
    // Reasons and metadata come from vendor responses (or their diagnostics)
    // and are persisted; redact them the same way any other vendor-adjacent
    // output is redacted, so a token or cookie that leaked into a failure
    // reason or a metadata string never lands in the database either.
    const reason = resolved.reason ? redact(resolved.reason) : resolved.reason ?? null;
    const metadata = redactDeep(transition.kind === "suspect" || transition.kind === "repeat"
      ? { ...resolved.metadata, vendor_window_held: true }
      : transition.kind === "flip"
        ? { ...resolved.metadata, vendor_inconsistent: true }
        : resolved.metadata) as Observation["metadata"] | undefined;
    const result = this.prepared(`INSERT INTO observations
      (principal_id,meter_id,window_json,quantity_json,resets_at,observed_at,fetched_at,source,truth,freshness,confidence,adapter_version,upstream_schema_version,reason,metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      resolved.principal_id, resolved.meter_id, canonicalWindowJson(resolved.window), json(resolved.quantity), resolved.resets_at ?? null,
      resolved.observed_at ?? null, resolved.fetched_at ?? null, resolved.source, resolved.truth, resolved.freshness, resolved.confidence,
      resolved.adapter_version, resolved.upstream_schema_version, reason, json(metadata));
    const stored: StoredObservation = { ...resolved, window: canonicalWindow(resolved.window), reason, metadata, id: Number(result.lastInsertRowid) };
    if (pastedHighUsage) {
      // Drop a prior unresolved identity hold so the paste becomes the new
      // baseline. A subsequent old-identity poll will be held against this
      // higher reading instead of immediately restoring stale capacity.
      this.clearVendorWindowSuspect(stored);
    } else if (transition.kind === "suspect") {
      this.setVendorWindowSuspect(stored, transition.baseline);
    } else if (transition.kind === "flip") {
      this.markVendorInconsistent(transition.suspect.suspect_id);
      this.clearVendorWindowSuspect(stored);
      if (!this.recentVendorInconsistent(stored.meter_id, stored.fetched_at)) {
        this.addEvent("vendor_inconsistent", "vendor_reported", 1, [transition.suspect.suspect_id, stored.id], stored,
          "vendor readings flip-flopped between two windows; holding the earlier one");
      }
    } else if (transition.kind === "accepted" || transition.kind === "idle-confirmed") {
      this.clearVendorWindowSuspect(stored);
      this.clearVendorInconsistent(transition.suspect.suspect_id);
      const baseline = this.observationById(transition.suspect.baseline_id);
      const suspect = this.observationById(transition.suspect.suspect_id);
      if (baseline && suspect) this.classifyUsageDrop(baseline, suspect, suspect.fetched_at);
    } else if (transition.kind === "rollover" || transition.kind === "idle" || transition.kind === "activation") {
      this.clearVendorWindowSuspect(stored);
    }
    // This must run on the raw vendor observation before any read-side gate
    // can see it. A fresh, sub-100 binding-window reading with a new reset is
    // proof that the previous exhausted report belongs to an old window.
    this.clearExhaustedFromVendor(stored);
    if (newBucket) this.addEvent("model_new", "vendor_reported", 1, [stored.id], stored, newBucket);
    // A held reading is deliberately inert: reset/free-reset inference,
    // credit movement, spend and pace must all wait until the vendor has
    // supplied the same new window on the next ordinary poll.
    const held = transition.kind === "suspect" || transition.kind === "repeat" || transition.kind === "flip" || transition.kind === "accepted" || transition.kind === "idle-confirmed";
    const scheduledRolloverAt = transition.kind === "rollover" ? transition.baseline.resets_at ?? undefined : undefined;
    if (!held && previous) this.detectEvents(previous, stored, scheduledRolloverAt);
    else if (held && previous?.freshness === "failed" && stored.freshness === "fresh") {
      const inferred = isInferredFailureReason(previous.reason);
      this.addEvent("source_recovered", inferred ? "inferred" : "vendor_reported", inferred ? 0.8 : 1, [previous.id, stored.id], stored);
    }
    else if (stored.freshness === "failed") this.recordFailure([stored.id], stored);
    // The first reading ever stored under this exact meter id has no immediate
    // previous row, even though the legacy doubled-principal form of the same
    // meter does; the baseline lookup below checks that form on its own.
    else if (!held && stored.freshness === "fresh") { const baseline = this.freshBaseline(stored); if (baseline) this.classifyUsageDrop(baseline, stored, undefined, scheduledRolloverAt); }
    // Independent of the window-scoped previous()/detectEvents() path above.
    if (stored.freshness === "fresh") { this.recoverWindowlessFailure(stored); confirmFreeReset((sql) => this.prepared(sql), stored); }
    if (!held && stored.freshness === "fresh") this.leaseStore.attributeLeaseSpend(stored);
    if (!held && stored.freshness === "fresh") this.leaseStore.recordSpendLedger(stored);
    if (!held && stored.freshness === "fresh") this.detectPaceProjection(stored);
    return stored;
  }

  insertAll(observations: Observation[]): StoredObservation[] { return normalizeObservations(observations).map((observation) => this.insert(observation)); }

  /** Record a banked reset a human can see in a vendor UI but the adapter
   * cannot read (Claude currently exposes no corresponding usage field).
   * This is an ordinary synthetic observation rather than mutable state: a
   * later vendor fact wins naturally and every correction remains auditable. */
  recordManualCredits(principal: string, available: number, expiresAt: string | null, cleared = false, now = new Date()): StoredObservation {
    const at = now.toISOString();
    const observation: Observation = {
      principal_id: principal, meter_id: `${principal}:credits`,
      window: { kind: "count", minutes: null, enforcement: "hard" },
      quantity: { used: 0, limit: null, remaining: available, unit: "credits" }, resets_at: expiresAt,
      // A clear is a current, genuinely fresh fact -- "the operator's balance
      // is now zero" -- not a stale reading; `stale` means "this used to be
      // current but has aged past the threshold", which a just-recorded clear
      // never is. `metadata.manual_cleared` alone marks it for ranking
      // (a later manual entry supersedes it, but a later failed vendor read
      // does not hide it) and for excluding it from banked capacity; it keeps
      // the same observation shape a fresh entry has (see docs/json-contract.md).
      observed_at: at, fetched_at: at, source: "manual", truth: "estimated", freshness: "fresh", confidence: 0.9,
      adapter_version: "manual", upstream_schema_version: "manual",
      metadata: { free_resets_available: available, manual: true, ...(cleared ? { manual_cleared: true } : {}) },
    };
    // insert() normally compares against this exact count window and emits
    // the change event. The first manual fact has no predecessor, but it is
    // still a useful operator action to audit, so seed that one event here.
    const previous = this.previous(observation);
    const stored = this.insert(observation);
    if (!previous) this.addEvent("credits_changed", "inferred", 0.9, [stored.id], stored, cleared ? "manual credits cleared" : "manual credits entry");
    return stored;
  }

  /** Clearing is a zero-valued observation, not deletion. Preserve the
   * prior expiry where one exists so history still says which banked reset
   * the operator closed, even though its current usable count is zero. */
  clearManualCredits(principal: string, now = new Date()): StoredObservation {
    const existing = this.latestPerWindow(`${principal}:credits`).find(isCreditsObservation);
    return this.recordManualCredits(principal, 0, existing?.resets_at ?? null, true, now);
  }

  credits(now = new Date()): CreditBalance[] {
    return this.latestPerWindow().filter(isCreditsObservation).map((row) => ({
      principal: row.principal_id, meter: row.meter_id, available: usableCredits(row, now), expires_at: row.resets_at,
      source: creditSource(row), lapsed: creditsLapsed(row, now),
    })).sort((a, b) => a.meter.localeCompare(b.meter));
  }

  /** Record a complete vendor poll and retire windows omitted by that poll.
   * A later vendor response for the same duration supersedes the retirement.
   * A `not_enforced` row counts as present, not omitted: it is the adapter
   * explicitly reporting on that window this poll (a confirmed absent cap,
   * issue #55's "vendor sent no bucket for it", or Codex Spark's "vendor
   * sent no data for this meter in this response"), so it must not trigger
   * the same "vendor no longer reports this window" retirement a genuinely
   * omitted window would -- latestPerWindow's own ranking already lets that
   * not_enforced reading supersede an older fresh one for the same window. */
  insertPoll(observations: Observation[]): StoredObservation[] {
    // insert() runs several separate write statements per observation (the
    // row itself, plus whatever events/markers its transition produces), and
    // in SQLite's default autocommit mode each one is its own committed
    // transaction. With WAL's default synchronous=FULL that is one fsync per
    // statement -- fine individually, but a poll across several meters can
    // add up to dozens of them, and each is a blocking syscall on the
    // daemon's single event-loop thread. Under host disk pressure that was
    // measured stalling a concurrent `health` reply well past its 2s budget
    // (see docs/reports for the before/after). One transaction for the whole
    // poll turns that into a single commit, so the event loop is blocked for
    // one fsync's worth of time instead of one per write statement.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stored = this.insertAll(observations);
      const byMeter = new Map<string, StoredObservation[]>();
      // Every windowed row this poll carried, in any state: a lane the vendor
      // answered for (failed, blocked, loading) is present, only a lane the
      // poll never mentioned may be retired.
      const explicit = new Map<string, Set<number>>();
      for (const row of stored) if (row.window) explicit.set(row.meter_id, (explicit.get(row.meter_id) ?? new Set<number>()).add(row.window.minutes ?? 0));
      for (const row of stored) if ((row.freshness === "fresh" || row.freshness === "not_enforced") && row.window?.minutes) byMeter.set(row.meter_id, [...(byMeter.get(row.meter_id) ?? []), row]);
      for (const [meter, rows] of byMeter) {
        // An incomplete vendor picture must not retire a sibling window while this meter is held for inconsistent reset identities.
        if (rows.some((row) => this.vendorWindowSuspect(row))) continue;
        const present = explicit.get(meter)!;
        for (const old of this.latestPerWindow(meter)) {
          // A window without a length (an older parser's reading) is retired too.
          if (!old.window || present.has(old.window.minutes ?? 0) || old.metadata?.retired) continue;
          const at = rows.reduce((latest, row) => Date.parse(row.fetched_at) > Date.parse(latest.fetched_at) ? row : latest);
          const { id: _id, ...oldObservation } = old;
          const retired = this.insert({ ...oldObservation, observed_at: at.observed_at, fetched_at: at.fetched_at, freshness: "stale", confidence: 1, reason: "vendor no longer reports this window", metadata: { ...old.metadata, retired: true } });
          this.addEvent("window_retired", "inferred", 0.9, [old.id, retired.id], retired, "vendor no longer reports this window");
        }
      }
      this.db.exec("COMMIT");
      return stored;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  reportExhausted(meterId: string, until: string | null, note: string | null, now = new Date()): void {
    const rows = this.latestPerWindow(meterId).filter((row) => row.window?.minutes && row.quantity?.unit === "percent");
    if (!rows.length) throw new Error(`no reported percent window for ${meterId}`);
    const requestedReset = until && Number.isFinite(Date.parse(until)) ? new Date(until).toISOString() : null;
    // A report is bound to the vendor window which owns its reset. When the
    // vendor message did not include one, bind to the shortest real window:
    // that is the first allowance a dispatch can actually exhaust.
    const ordered = [...rows].sort((a, b) => a.window!.minutes! - b.window!.minutes!);
    const binding = requestedReset
      ? ordered.find((row) => row.resets_at && new Date(row.resets_at).toISOString() === requestedReset) ?? ordered[0]!
      : ordered[0]!;
    const bindingReset = binding.resets_at && Number.isFinite(Date.parse(binding.resets_at)) ? new Date(binding.resets_at).toISOString() : null;
    // A missing reset must not turn a mistaken report into a permanent
    // refusal. Preserve the vendor's binding reset when we have it; otherwise
    // make the report explicitly expire in 24 hours.
    const expiresAt = requestedReset ?? bindingReset ?? new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
    const reportId = randomUUID();
    for (const row of rows) {
      const { id: _id, ...observation } = row;
      const current = this.insert({ ...observation, quantity: { ...row.quantity!, used: 100, remaining: 0 }, resets_at: expiresAt, observed_at: now.toISOString(), fetched_at: now.toISOString(), freshness: "fresh", confidence: 0.9, reason: "vendor reports the limit reached", metadata: { ...row.metadata, exhausted: true, exhausted_report_id: reportId } });
      this.addEvent("exhausted_reported", "inferred", 0.9, [current.id], current, note ?? "vendor reports the limit reached", null, undefined, { resets_at: current.resets_at ?? undefined });
    }
    this.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ active: true, until: expiresAt, note, report_id: reportId, binding_window_minutes: binding.window!.minutes }));
  }

  /** Explicitly clear an exhausted report. Its synthetic observations remain
   * auditable, but are excluded from all current reads so a manual recovery
   * genuinely reopens dispatch rather than leaving a false 100% window. */
  recoverExhausted(meterId: string, note: string | null, now = new Date()): boolean {
    const state = this.exhaustedState(meterId);
    if (!state || state.active === false) return false;
    const current = this.latestPerWindow(meterId).find((row) => row.metadata?.exhausted && !row.metadata.exhausted_ignored);
    this.ignoreExhaustedRows(meterId, state.report_id);
    this.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ ...state, active: false, cleared_at: now.toISOString(), cleared_note: note }));
    if (current) this.addEvent("exhausted_cleared", "inferred", 1, [current.id], current, note ?? "exhausted report cleared by operator", null, now.toISOString());
    return true;
  }

  private exhaustedState(meterId: string): { active?: boolean; until?: string | null; note?: string | null; report_id?: string; binding_window_minutes?: number } | undefined {
    const raw = this.daemonState(`exhausted:${meterId}`);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as { active?: boolean; until?: string | null; note?: string | null; report_id?: string; binding_window_minutes?: number }; }
    catch { return undefined; }
  }

  private ignoreExhaustedRows(meterId: string, reportId?: string): void {
    const rows = this.prepared("SELECT id, metadata_json FROM observations WHERE meter_id = ? AND json_extract(metadata_json, '$.exhausted') = 1").all(meterId);
    for (const row of rows) {
      const metadata = parseJson<Observation["metadata"]>(row.metadata_json, undefined);
      // Legacy reports had no id. They are safe to clear as a group because a
      // meter can only have one active exhausted marker at a time.
      if (reportId && metadata?.exhausted_report_id && metadata.exhausted_report_id !== reportId) continue;
      this.prepared("UPDATE observations SET metadata_json = ? WHERE id = ?").run(JSON.stringify({ ...metadata, exhausted_ignored: true }), row.id);
    }
  }

  private clearExhaustedFromVendor(current: StoredObservation): void {
    const state = this.exhaustedState(current.meter_id);
    if (!state || state.active === false || current.freshness !== "fresh" || current.quantity?.unit !== "percent" || !(current.quantity.used < 100)) return;
    if (state.binding_window_minutes !== current.window?.minutes || !state.until || !current.resets_at) return;
    const reportedReset = Date.parse(state.until);
    const vendorReset = Date.parse(current.resets_at);
    if (!Number.isFinite(reportedReset) || !Number.isFinite(vendorReset) || reportedReset === vendorReset) return;
    this.ignoreExhaustedRows(current.meter_id, state.report_id);
    this.setDaemonState(`exhausted:${current.meter_id}`, JSON.stringify({ ...state, active: false, cleared_at: current.fetched_at, cleared_by: "vendor" }));
    this.addEvent("exhausted_cleared", "vendor_reported", 1, [current.id], current, "fresh vendor reading superseded exhausted report", null, current.fetched_at);
  }

  dispatchBlockForMeter(meterId: string, now = new Date()): string | undefined {
    const state = this.exhaustedState(meterId);
    if (!state) return this.daemonState(`exhausted:${meterId}`) ? "vendor reports the limit reached" : undefined;
    if (state.active === false) return undefined;
    const until = state.until ? Date.parse(state.until) : Number.NaN;
    if (Number.isFinite(until) && until <= now.getTime()) {
      if (this.readOnly) return undefined; // Clearing the marker waits for the next writable open.
      this.ignoreExhaustedRows(meterId, state.report_id);
      this.setDaemonState(`exhausted:${meterId}`, JSON.stringify({ ...state, active: false, expired_at: now.toISOString() }));
      return undefined;
    }
    return `vendor reports the limit reached${state.until ? `; resets ${state.until}` : ""}`;
  }

  dispatchBlockForPrincipal(principal: string): string | undefined {
    const downgrade = this.planDowngrade(principal);
    if (!downgrade) return undefined;
    return downgrade.acknowledged ? undefined : `plan downgraded to ${downgrade.to}; dispatches are refused until you run: headroom ack plan ${principal}`;
  }

  acknowledgePlan(principal: string): void {
    const raw = this.daemonState(`plan_drop:${principal}`);
    if (!raw) return;
    try {
      const state = JSON.parse(raw) as Record<string, unknown>;
      this.setDaemonState(`plan_drop:${principal}`, JSON.stringify({ ...state, acknowledged: true }));
    } catch { /* A malformed legacy marker remains safely blocking. */ }
  }

  planDowngrade(principal: string): PlanDowngrade | undefined {
    const state = this.planDropState(principal);
    if (!state || state.active === false || typeof state.from !== "string" || typeof state.to !== "string" || typeof state.at !== "string") return undefined;
    return { principal, from: state.from, to: state.to, since: state.at, acknowledged: state.acknowledged === true };
  }

  private planDropState(principal: string): { from?: string; to?: string; at?: string; acknowledged?: boolean; active?: boolean; restored_at?: string } | undefined {
    const raw = this.daemonState(`plan_drop:${principal}`);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as { from?: string; to?: string; at?: string; acknowledged?: boolean; active?: boolean; restored_at?: string }; }
    catch { return undefined; }
  }

  planDowngrades(principals?: Iterable<string>): PlanDowngrade[] {
    const allowed = principals ? new Set(principals) : undefined;
    return this.prepared("SELECT key FROM daemon_state WHERE key LIKE 'plan_drop:%'").all().flatMap((row) => {
      const principal = String(row.key).slice("plan_drop:".length);
      const downgrade = this.planDowngrade(principal);
      return downgrade && (!allowed || allowed.has(principal)) ? [downgrade] : [];
    }).sort((a, b) => a.principal.localeCompare(b.principal));
  }

  private previous(observation: Observation): StoredObservation | undefined {
    const match = windowSqlMatch(observation.window);
    const row = this.prepared(`SELECT * FROM observations WHERE meter_id = ? AND ${match.sql} ORDER BY id DESC LIMIT 1`)
      .get(observation.meter_id, ...match.params);
    return row ? observationFromRow(row) : undefined;
  }

  private vendorWindowStateKey(meterId: string, minutes: number): string { return `vendor_window_suspect:${meterId}:${minutes}`; }

  private vendorWindowSuspect(observation: Observation): VendorWindowSuspect | undefined {
    const minutes = observation.window?.minutes;
    if (!minutes) return undefined;
    const raw = this.daemonState(this.vendorWindowStateKey(observation.meter_id, minutes));
    if (!raw) return undefined;
    try {
      const state = JSON.parse(raw) as Partial<VendorWindowSuspect>;
      return typeof state.baseline_id === "number" && typeof state.suspect_id === "number"
        ? { baseline_id: state.baseline_id, suspect_id: state.suspect_id,
          baseline_resets_at: typeof state.baseline_resets_at === "string" ? state.baseline_resets_at : null,
          suspect_resets_at: typeof state.suspect_resets_at === "string" ? state.suspect_resets_at : null }
        : undefined;
    } catch { return undefined; }
  }

  private sameReset(left: string | null, right: string | null): boolean {
    if (left === right) return true;
    const leftTime = left ? Date.parse(left) : Number.NaN;
    const rightTime = right ? Date.parse(right) : Number.NaN;
    // Some vendors serialize the same scheduled instant with a little clock
    // jitter. Identity is the scheduled window, not sub-minute formatting.
    return Number.isFinite(leftTime) && Number.isFinite(rightTime) && Math.abs(leftTime - rightTime) <= 60_000;
  }

  /** The latest trustworthy identity, scoped by the visible meter duration
   * rather than the complete window JSON. A 5h fixed and 5h rolling reading
   * are still one vendor allowance for this decision. */
  private acceptedWindowBaseline(observation: Observation): StoredObservation | undefined {
    const minutes = observation.window?.minutes;
    if (!minutes) return undefined;
    const row = this.prepared(`SELECT * FROM observations WHERE meter_id = ?
      AND freshness = 'fresh' AND CAST(json_extract(window_json, '$.minutes') AS INTEGER) IS ?
      AND COALESCE(json_extract(metadata_json, '$.vendor_inconsistent'), 0) = 0
      AND COALESCE(json_extract(metadata_json, '$.vendor_window_held'), 0) = 0
      ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(observation.meter_id, minutes);
    return row ? observationFromRow(row) : undefined;
  }

  /** Codex's live endpoint makes an idle zero-use window's reset equal its
   * fetch time plus the window duration. It advances on every poll, so it is
   * not a second, contradictory fixed-window identity. The adapter alone
   * supplies this provider-specific marker; similar shapes from other sources
   * retain the normal two-poll vendor-window guard. */
  private isCodexIdleWindow(observation: Observation): boolean {
    const fetchedAt = Date.parse(observation.fetched_at);
    const resetsAt = observation.resets_at ? Date.parse(observation.resets_at) : Number.NaN;
    const minutes = observation.window?.minutes;
    return observation.source === "native:codex" && observation.metadata?.codex_idle_window === true
      && observation.freshness === "fresh" && observation.quantity?.unit === "percent" && observation.quantity.used === 0
      && typeof minutes === "number" && Number.isFinite(minutes)
      && Number.isFinite(fetchedAt) && Number.isFinite(resetsAt)
      && Math.abs(resetsAt - (fetchedAt + minutes * 60_000)) <= 90_000;
  }

  private isCodexIdleActivation(observation: Observation, baseline: StoredObservation | undefined): boolean {
    if (!baseline || !this.isCodexIdleWindow(baseline) || observation.source !== "native:codex" || observation.freshness !== "fresh" || observation.quantity?.unit !== "percent" || !(observation.quantity.used > 0)) return false;
    const minutes = observation.window?.minutes;
    const start = observation.resets_at ? Date.parse(observation.resets_at) - (minutes ?? 0) * 60_000 : Number.NaN;
    const before = Date.parse(baseline.fetched_at);
    const now = Date.parse(observation.fetched_at);
    // A real use window starts when use first appears; accept only an anchor
    // between the prior idle poll and this one (with endpoint second rounding).
    return typeof minutes === "number" && Number.isFinite(start) && Number.isFinite(before) && Number.isFinite(now)
      && start >= before - 1_000 && start <= now + 1_000;
  }

  /** Only fixed timestamps can be a durable vendor window identity. Rolling
   * windows conventionally move their reset timestamp forward on every poll,
   * so treating that ordinary movement as a flip would hold them forever. */
  private vendorWindowTransition(observation: Observation): VendorWindowTransition {
    if (observation.freshness !== "fresh" || observation.window?.kind !== "fixed" || !observation.window.minutes) return { kind: "normal" };
    const state = this.vendorWindowSuspect(observation);
    const baseline = state
      ? this.observationById(state.baseline_id) ?? this.acceptedWindowBaseline(observation)
      : this.acceptedWindowBaseline(observation);
    if (this.isCodexIdleActivation(observation, baseline)) return { kind: "activation" };
    if (this.isCodexIdleWindow(observation)) {
      // The first idle reading after a real scheduled boundary is still the
      // rollover evidence and must retain that scheduled-reset event. Later
      // moving idle timestamps are ordinary updates, not candidates for a
      // new vendor identity or duplicate reset event.
      if (baseline && !this.sameReset(observation.resets_at, baseline.resets_at) && this.windowHasEnded(baseline, observation)) return { kind: "rollover", baseline };
      // A zero use reading before a nonzero baseline's reset is still an
      // unexpected capacity increase. Keep the normal two-poll guard for it;
      // only an already accepted idle reading may make a moving idle reset
      // routine before that boundary.
      if (baseline && baseline.quantity?.used !== 0 && !this.isCodexIdleWindow(baseline)) {
        // A second independently moving idle response confirms an unexpected
        // reset. Its first timestamp is the reset evidence; equality would be
        // impossible because idle timestamps intentionally drift with fetch.
        const firstIdle = state ? this.observationById(state.suspect_id) : undefined;
        if (state && firstIdle && this.isCodexIdleWindow(firstIdle)) {
          // Confirmation means a later poll, never a retry of the same row or
          // an old observation replayed out of order. Do not fall through to
          // sameReset's generic accepted path: duplicate idle timestamps are
          // equal precisely because they are not independent evidence.
          const currentAt = Date.parse(observation.fetched_at);
          const firstAt = Date.parse(firstIdle.fetched_at);
          if (currentAt > firstAt) return { kind: "idle-confirmed", suspect: state };
          // A duplicate has the same poll timestamp but a new append-only id;
          // keep it as the selected held row. Older replays must not move the
          // state backward, because the newest held row would then surface.
          if (currentAt === firstAt) return baseline ? { kind: "suspect", baseline } : { kind: "repeat" };
          return { kind: "repeat" };
        }
        // Fall through into the standard fixed-window consistency path.
      } else {
        // An earlier non-idle suspect must not survive an idle window; its
        // moving timestamp cannot confirm either identity on a later poll.
        return { kind: "idle" };
      }
    }
    // A fixed window gets a new identity at its scheduled boundary. Permit a
    // small early clock skew so its first new-period poll stays immediately
    // usable rather than looking like issue #29's pre-boundary flip-flop.
    // A missing previous reset cannot prove the old window still had time.
    if (baseline && !this.sameReset(observation.resets_at, baseline.resets_at) && this.windowHasEnded(baseline, observation)) return { kind: "rollover", baseline };
    if (state) {
      if (this.sameReset(observation.resets_at, state.suspect_resets_at) || (!observation.resets_at && !state.suspect_resets_at)) return { kind: "accepted", suspect: state }; // two reset-less polls (idle pool) confirm too; engine rows omit the field, saved state reads back null
      if (this.sameReset(observation.resets_at, state.baseline_resets_at)) return { kind: "flip", suspect: state };
      return baseline ? { kind: "suspect", baseline } : { kind: "normal" };
    }
    if (!baseline || this.sameReset(observation.resets_at, baseline.resets_at)) return { kind: "normal" };
    return { kind: "suspect", baseline };
  }

  private windowHasEnded(baseline: StoredObservation, observation: Observation): boolean {
    if (!baseline.resets_at) return true;
    const resetAt = Date.parse(baseline.resets_at);
    const fetchedAt = Date.parse(observation.fetched_at);
    return Number.isFinite(resetAt) && Number.isFinite(fetchedAt) && fetchedAt >= resetAt - 2 * 60_000;
  }

  private setVendorWindowSuspect(suspect: StoredObservation, baseline: StoredObservation): void {
    const minutes = suspect.window?.minutes;
    if (!minutes) return;
    this.setDaemonState(this.vendorWindowStateKey(suspect.meter_id, minutes), JSON.stringify({
      baseline_id: baseline.id, suspect_id: suspect.id,
      baseline_resets_at: baseline.resets_at, suspect_resets_at: suspect.resets_at,
    } satisfies VendorWindowSuspect));
  }

  private clearVendorWindowSuspect(observation: Observation): void {
    const minutes = observation.window?.minutes;
    if (!minutes) return;
    this.setDaemonState(this.vendorWindowStateKey(observation.meter_id, minutes), "");
  }

  private observationById(id: number): StoredObservation | undefined {
    const row = this.prepared("SELECT * FROM observations WHERE id = ?").get(id);
    return row ? observationFromRow(row) : undefined;
  }

  private markVendorInconsistent(id: number): void { this.prepared("UPDATE observations SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.vendor_inconsistent', json('true')) WHERE id = ?").run(id); }
  private clearVendorInconsistent(id: number): void { this.prepared("UPDATE observations SET metadata_json = json_remove(COALESCE(metadata_json, '{}'), '$.vendor_inconsistent') WHERE id = ?").run(id); }

  private recentVendorInconsistent(meterId: string, fetchedAt: string): boolean {
    const since = new Date(Date.parse(fetchedAt) - 6 * 3_600_000).toISOString();
    return this.prepared("SELECT 1 FROM events WHERE kind = 'vendor_inconsistent' AND meter_id = ? AND julianday(created_at) >= julianday(?) LIMIT 1").get(meterId, since) !== undefined;
  }

  /** The most recent FRESH reading for this exact meter and window, fetched
   * within the last 2 hours of this new observation's own fetch time --
   * the contradiction evidence resolveIdleContradiction() checks a
   * detectPlaceholder-flagged idle reading against. */
  private recentFreshReading(observation: Observation): StoredObservation | undefined {
    const match = windowSqlMatch(observation.window);
    const since = new Date(Date.parse(observation.fetched_at) - 2 * 3_600_000).toISOString();
    const row = this.prepared(`SELECT * FROM observations WHERE meter_id = ? AND ${match.sql}
      AND freshness = 'fresh' AND fetched_at >= ? ORDER BY fetched_at DESC, id DESC LIMIT 1`)
      .get(observation.meter_id, ...match.params, since);
    return row ? observationFromRow(row) : undefined;
  }

  /**
   * observation.ts's normalizeObservations() flags a vendor-reported idle
   * window (IDLE_WINDOW_REASON) rather than failing it, since the owner's
   * decision is to show the vendor's own numbers and annotate doubt instead
   * of guessing. The one case that doubt becomes an outright failure: this
   * store's own history, within the last 2 hours, already showed real usage
   * on this exact meter and window whose reset has not happened yet -- a
   * vendor cannot legitimately go from spending to idle without a reset in
   * between, so a reading that claims otherwise contradicts evidence Headroom
   * already trusted, not just a heuristic shape.
   */
  private resolveIdleContradiction(observation: Observation): Observation {
    if (observation.freshness !== "fresh" || observation.reason !== IDLE_WINDOW_REASON) return observation;
    const evidence = this.recentFreshReading(observation);
    if (!evidence || evidence.quantity?.unit !== "percent" || !(evidence.quantity.used > 0)) return observation;
    const resetDue = evidence.resets_at ? Date.parse(evidence.resets_at) : Number.NaN;
    const now = Date.parse(observation.fetched_at);
    if (!Number.isFinite(resetDue) || !Number.isFinite(now) || resetDue <= now) return observation;
    return { ...observation, freshness: "failed", confidence: 0, reason: idleContradictionReason(evidence.quantity.used) };
  }

  private addEvent(kind: EventKind, origin: HeadroomEvent["origin"], confidence: number, evidence: number[], current: StoredObservation, reason: string | null = null, lastSeenAt: string | null = null, createdAt?: string, metadata?: HeadroomEvent["metadata"]): void {
    const created = createdAt ?? current.fetched_at;
    const id = `${kind}:${current.id}`;
    // OR IGNORE keeps the reset-detection backfill idempotent: replaying it
    // over already-classified observations must not error on a repeat id.
    this.prepared("INSERT OR IGNORE INTO events (id,kind,origin,confidence,evidence_observation_ids,created_at,corrected_by,meter_id,principal_id,reason,last_seen_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, kind, origin, confidence, JSON.stringify(evidence), created, null, current.meter_id, current.principal_id, reason, lastSeenAt, metadata ? JSON.stringify(metadata) : null);
  }

  private addSourceFailedEvent(evidence: number[], current: StoredObservation): void {
    const inferred = isInferredFailureReason(current.reason);
    this.addEvent("source_failed", inferred ? "inferred" : "vendor_reported", inferred ? 0.8 : 1, evidence, current, inferred ? current.reason : null, current.fetched_at);
  }

  /** The still-open source_failed event for this meter and window, or
   * undefined if the last event for that (meter, window) pair was a recovery
   * (or there has never been a failure). Scoped by the evidence observations'
   * own window rather than the events table (which has no window column) so
   * a failed 5h window and a failed weekly window never collapse into, or
   * silently close, each other's event. */
  private openFailureForWindow(meterId: string, window: Observation["window"]): Row | undefined {
    const match = windowSqlMatch(window, "o.window_json");
    const row = this.prepared(`SELECT e.* FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.meter_id = ? AND e.kind IN ('source_failed', 'source_recovered')
        AND ${match.sql}
      ORDER BY e.created_at DESC, e.id DESC LIMIT 1`).get(meterId, ...match.params);
    return row && row.kind === "source_failed" ? row : undefined;
  }

  /** The still-open windowless source_failed event for this meter (a
   * transport/auth failure with no vendor window, representing the whole
   * meter), independent of window equality: it is open exactly when no
   * source_recovered event of ANY window has fired since it, since a
   * windowless failure is only ever closed by whatever reading recovers
   * next, which may carry a real window (a real window's own recordFailure /
   * recovery bookkeeping is otherwise scoped to matching windows only). */
  private openWindowlessFailure(meterId: string): Row | undefined {
    const lastFailure = this.prepared(`SELECT e.* FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.meter_id = ? AND e.kind = 'source_failed' AND (o.window_json IS NULL OR o.window_json = 'null')
      ORDER BY e.created_at DESC, e.id DESC LIMIT 1`).get(meterId);
    if (!lastFailure) return undefined;
    const closed = this.prepared("SELECT 1 FROM events WHERE meter_id = ? AND kind = 'source_recovered' AND created_at > ? LIMIT 1")
      .get(meterId, String(lastFailure.created_at));
    return closed ? undefined : lastFailure;
  }

  /** Emit source_failed only on the transition into failure (or when nothing
   * is open yet, scoped to this observation's own window); while a principal
   * stays failed, advance last_seen_at on the still-open event instead of
   * inserting a new one every poll. */
  private recordFailure(evidence: number[], current: StoredObservation): void {
    const open = current.window ? this.openFailureForWindow(current.meter_id, current.window) : this.openWindowlessFailure(current.meter_id);
    if (open) {
      this.prepared("UPDATE events SET last_seen_at = ? WHERE id = ?").run(current.fetched_at, String(open.id));
    } else {
      this.addSourceFailedEvent(evidence, current);
    }
    this.recordGrantLapsed(evidence, current);
  }

  /**
   * A Claude Keychain ACL lapse (claude.ts's claudeKeychainLapseReason, see
   * issue #9) carries a distinct reason wording from a plain "grant needed"
   * denial, and only ever appears on the one poll that first detects it:
   * once collector.ts marks the grant gate, every later failed observation
   * for this principal reuses the shorter, generic "Keychain grant needed;"
   * wording instead (claudeGrantNeededReason), never this prefix again until
   * the next lapse. That makes the reason text itself the transition signal
   * -- this fires once per lapse with no extra open/close bookkeeping, on
   * just the account-wide `:all` meter so one lapse produces one
   * notification rather than one per meter (all/fable/routines all carry
   * the identical reason on the same poll).
   */
  private recordGrantLapsed(evidence: number[], current: StoredObservation): void {
    if (!current.meter_id.endsWith(":all") || !current.reason?.startsWith("Keychain grant lapsed;")) return;
    this.addEvent("grant_lapsed", "vendor_reported", 1, evidence, current, current.reason);
  }

  /** A windowless (whole-meter transport/auth) failure is not directly
   * comparable to a subsequent windowed reading via previous()'s exact
   * window match, so it would otherwise never be recovered: a real-window
   * fresh reading after it must still close it, or a second outage separated
   * by that recovery would silently extend the first failure's event instead
   * of opening a new one. Called for every fresh observation regardless of
   * its own window. */
  private recoverWindowlessFailure(current: StoredObservation): void {
    if (current.freshness !== "fresh") return;
    if (!this.openWindowlessFailure(current.meter_id)) return;
    this.addEvent("source_recovered", "vendor_reported", 1, [current.id], current);
  }

  /** The comparison baseline for a fresh observation is the most recent FRESH
   * observation of the same meter and window within 7 days, skipping any
   * failed or not_enforced rows in between (a principal parked mid-outage
   * must still be compared against its last real reading once it recovers).
   * Also accepts the legacy `<principal>:<principal>:<meter>` meter id an
   * earlier engine emitted, so older history still counts as a baseline. */
  private freshBaseline(current: StoredObservation): StoredObservation | undefined {
    const match = windowSqlMatch(current.window);
    const since = new Date(Date.parse(current.fetched_at) - 7 * 86_400_000).toISOString();
    const lookup = (meterId: string): Row | undefined => this.prepared(`SELECT * FROM observations
      WHERE meter_id = ? AND ${match.sql}
        AND freshness = 'fresh' AND id < ? AND fetched_at BETWEEN ? AND ?
      ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(meterId, ...match.params, current.id, since, current.fetched_at);
    const row = lookup(current.meter_id) ?? lookup(`${current.principal_id}:${current.meter_id}`);
    return row ? observationFromRow(row) : undefined;
  }

  /**
   * The bucket name of a meter this principal has never reported before, or
   * undefined. A vendor names its model-scoped allowances itself (Claude's
   * `limits[]` display names become `claude-main:<slug>` meters), so a meter
   * id appearing for the first time on an account Headroom has already been
   * reading is a new named allowance: a model release, or a bucket the
   * vendor just split out. The principal must already have history, so a
   * first-ever poll of a new account reports every one of its meters as
   * normal readings instead of a burst of model_new. Count and local-pool
   * state windows are excluded: those are credits and pool health, not
   * named allowances.
   */
  private newBucketName(observation: Observation): string | undefined {
    const kind = observation.window?.kind;
    if (!kind || kind === "count" || kind === "state") return undefined;
    if (this.prepared("SELECT 1 FROM observations WHERE meter_id = ? LIMIT 1").get(observation.meter_id)) return undefined;
    if (!this.prepared("SELECT 1 FROM observations WHERE principal_id = ? LIMIT 1").get(observation.principal_id)) return undefined;
    const prefix = `${observation.principal_id}:`;
    return observation.meter_id.startsWith(prefix) ? observation.meter_id.slice(prefix.length) : observation.meter_id;
  }

  /** Whether at least one failed reading for this exact meter and window sits
   * strictly between baseline and current -- a "gap of failed readings" (the
   * UNKNOWN rows of issue #10) hiding whether the vendor's scheduled reset
   * actually fell inside it. A plain two-in-a-row fresh comparison (no gap)
   * keeps using the direct resets_at-delta read below; a gapped one cannot
   * trust that delta, since a jump far bigger than the elapsed time is
   * expected the moment a gap is long enough to span a scheduled reset,
   * whether or not the reset happened inside THIS gap specifically. */
  private failedGapBetween(meterId: string, window: Observation["window"], afterId: number, beforeId: number): boolean {
    const match = windowSqlMatch(window);
    const row = this.prepared(`SELECT 1 FROM observations WHERE meter_id = ? AND ${match.sql}
      AND freshness = 'failed' AND id > ? AND id < ? LIMIT 1`).get(meterId, ...match.params, afterId, beforeId);
    return row !== undefined;
  }

  /** Whether a reset_seen event already exists for this meter and window at
   * exactly this scheduled moment -- the dedupe a gap-classified reset needs
   * that addEvent's own id (keyed off the observation that happened to close
   * the gap) does not provide, since two different closing observations can
   * in principle name the same scheduled reset. */
  private resetSeenAtScheduledTime(meterId: string, window: Observation["window"], scheduledAt: string): boolean {
    const match = windowSqlMatch(window, "o.window_json");
    const row = this.prepared(`SELECT 1 FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'reset_seen' AND e.meter_id = ?
        AND ${match.sql}
        AND e.created_at = ? LIMIT 1`).get(meterId, ...match.params, scheduledAt);
    return row !== undefined;
  }

  /** Classify a significant usage drop against its fresh baseline using
   * isUsageReset. Local pools (window kind `state`) and credit counts (kind
   * `count`, handled by the vendor-reported credits path below) never carry
   * reset evidence. A window's reset timestamp normally moves forward by
   * about as much real time as passed between the two readings (a rolling
   * window recomputes it as fetch time plus duration on every poll); a jump
   * bigger than that elapsed time is a real reset, while a timestamp that
   * held still indicates an early free reset (usage back at 5% or less), or a
   * partial reset or raised limit otherwise. A baseline older than 24h lowers confidence: the
   * gap could hide more than one reset.
   *
   * When the baseline and current are separated by a gap of failed readings
   * (failedGapBetween), the resets_at-delta jump above is not trustworthy
   * evidence of WHEN a reset happened -- only of whether one plausibly could
   * have. Issue #10: a day of failed `claude-main:fable` readings around an
   * already-recorded account-wide weekly reset produced a second reset_seen
   * for fable stamped at the moment the gap happened to close (23:45), hours
   * after the reset itself (14:16). Across a gap, a reset is recorded only
   * when the baseline's own scheduled reset time falls inside the gap, and
   * at that scheduled moment, not the observation that ended the gap;
   * confidence is fixed at 0.8 -- an inferred instant, not two readings taken
   * close together, so below a same-poll detection's 0.9 but above a stale
   * one's 0.6. No scheduled reset inside the gap means this rule stays
   * silent and defers entirely to the ordinary beforeScheduledReset check
   * below (a vendor correction or a free reset fired ahead of schedule). */
  private classifyUsageDrop(baseline: StoredObservation, current: StoredObservation, createdAt?: string, scheduledRolloverAt?: string): void {
    if (current.window?.kind === "state" || current.window?.kind === "count") return;
    if (baseline.quantity?.unit !== "percent" || current.quantity?.unit !== "percent") return;
    const oldUsed = baseline.quantity.used;
    const newUsed = current.quantity.used;
    if (!isUsageReset(oldUsed, newUsed)) return;
    const previousReset = baseline.resets_at ? Date.parse(baseline.resets_at) : Number.NaN;
    const currentReset = current.resets_at ? Date.parse(current.resets_at) : Number.NaN;
    if (!Number.isFinite(previousReset) || !Number.isFinite(currentReset)) return;
    const evidence = [baseline.id, current.id];
    const elapsedMs = Date.parse(current.fetched_at) - Date.parse(baseline.fetched_at);
    const resetDeltaMs = currentReset - previousReset;
    const toleranceMs = 60_000;
    const resetsUnchanged = Math.abs(resetDeltaMs) <= toleranceMs;
    const beforeScheduledReset = resetsUnchanged && Date.parse(current.fetched_at) < previousReset;
    const stale = elapsedMs > 24 * 3_600_000;
    const staleHours = Math.floor(elapsedMs / 3_600_000);
    const suffix = (base: string | null): string | null => stale ? `${base ? `${base}; ` : ""}baseline ${staleHours}h old` : base;
    const freeReset = (): void => { if (newUsed > 5 && baseline.source !== current.source) return; /* stale statusline 99% then /usage 60%: not a drop */ this.addEvent(newUsed <= 5 ? "free_reset_used" : "usage_dropped", "inferred", stale ? 0.5 : 0.8, evidence, current, suffix(`usage dropped from ${Math.round(oldUsed)}% to ${Math.round(newUsed)}% before the scheduled reset`), null, createdAt,
      newUsed > 5 ? { used_percent: Math.round(newUsed), previous_used_percent: Math.round(oldUsed) } : undefined); };
    const windowMinutes = current.window?.minutes ?? null;
    if (this.failedGapBetween(current.meter_id, current.window, baseline.id, current.id)) {
      if (previousReset > Date.parse(baseline.fetched_at) && previousReset <= Date.parse(current.fetched_at)) {
        const scheduledAt = new Date(previousReset).toISOString();
        if (!this.resetSeenAtScheduledTime(current.meter_id, current.window, scheduledAt)) this.addEvent("reset_seen", "inferred", 0.8, evidence, current, suffix(null), null, scheduledAt, { window_minutes: windowMinutes });
        return;
      }
      if (beforeScheduledReset) freeReset();
      return;
    }
    const resetsAdvanced = resetDeltaMs > elapsedMs + toleranceMs;
    if (!resetsAdvanced && !beforeScheduledReset) return;
    if (resetsAdvanced) {
      // Issue #20: a reset whose observation lands before the baseline's own
      // scheduled instant fired ahead of schedule -- capacity appeared that
      // the vendor's own timeline did not promise yet (the live Codex case:
      // a weekly meter dropping 88% to 0% five days early). One at or after
      // that instant is the ordinary scheduled reset, even though resets_at
      // itself has already moved forward onto the next cycle by the time
      // this poll saw it. No reset credit is consumed either way -- that
      // mechanism is the vendor-reported `count`-window path below, entirely
      // separate from this percent-window classification. window_minutes is
      // carried on both branches (not just the unscheduled one) so the
      // notifier can name the window on an ordinary scheduled reset too, and
      // hold back a scheduled short-window one by default without a second
      // lookup.
      const unscheduled = Date.parse(current.fetched_at) < previousReset;
      const eventAt = unscheduled ? createdAt : scheduledRolloverAt;
      this.addEvent("reset_seen", "inferred", stale ? 0.6 : 0.9, evidence, current, suffix(null), null, eventAt, {
        window_minutes: windowMinutes,
        ...(unscheduled ? { unscheduled: true, used_percent: Math.round(newUsed), previous_used_percent: Math.round(oldUsed) } : {}),
      });
    } else freeReset();
  }

  /** The most recent reset_seen event for this meter+window within
   * [since, now], if any -- the vendor-confirmed sign a reset actually
   * happened, used by burnRateFor to cut a sample window off at the reset
   * instead of letting it span the drop. Mirrors eventEvidenceFor's own
   * julianday() comparison for the same reason: an event's created_at is an
   * observation's fetched_at verbatim, not guaranteed to carry milliseconds. */
  private lastResetEventAt(meterId: string, minutes: number, sinceIso: string, nowIso: string): number | null {
    const row = this.prepared(`SELECT e.created_at FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'reset_seen' AND e.meter_id = ?
        AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
        AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) <= julianday(?)
      ORDER BY e.created_at DESC LIMIT 1`).get(meterId, minutes, sinceIso, nowIso);
    const at = row?.created_at && typeof row.created_at === "string" ? Date.parse(row.created_at) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  }

  /**
   * Least-squares burn rate (percent per hour) and projected time to 100%
   * used, per meter+window, from that window's fresh percent samples fetched
   * within the last `lookbackMinutes` (60 by default -- `rate`'s own
   * shorter or longer window reuses this with a different value). At least
   * two samples are required; fewer returns nulls for that window. Keyed by
   * `${meter_id}:${minutes}`, matching pace.ts's withPaceInfo().
   *
   * A window's samples are cut off at its most recent reset within the
   * lookback -- otherwise a poll straddling a reset (weekly or free) pairs a
   * near-100% pre-reset sample with a near-0% post-reset one and reports a
   * wildly negative "burn", which is really just the reset itself. The
   * boundary is whichever is more recent of the store's own confirmed
   * reset_seen event, or -- for a reset that never made it into the event
   * log (e.g. resets_at was unparseable at the time) -- the same raw
   * usage-drop rule classifyUsageDrop uses to recognize one directly from
   * the samples. Fewer than two samples after that cut leaves burn null,
   * same as fewer than two samples overall. A straight-line fit should
   * never come out negative once reset-spanning samples are excluded --
   * used only climbs within one window -- so a small negative slope left
   * over (rounding noise on a whole-percent meter) is clamped to 0 rather
   * than reported as falling usage.
   */
  burnRateFor(observations: Array<Pick<Observation, "meter_id" | "window">>, now = new Date(), lookbackMinutes = 60): Map<string, BurnInfo> {
    const output = new Map<string, BurnInfo>();
    const seen = new Set<string>();
    const nowIso = now.toISOString();
    const since = new Date(now.getTime() - lookbackMinutes * 60_000).toISOString();
    for (const observation of observations) {
      const minutes = observation.window?.minutes;
      const kind = observation.window?.kind;
      if (!minutes || kind === "state" || kind === "count") continue;
      const key = `${observation.meter_id}:${minutes}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // julianday(), not a plain string range: fetched_at is not guaranteed to
      // carry milliseconds (see eventEvidenceFor's identical comment above),
      // and ISO timestamps only sort lexicographically when every value
      // shares the same precision.
      const rows = this.prepared("SELECT * FROM observations WHERE meter_id = ? AND freshness = 'fresh' AND julianday(fetched_at) >= julianday(?) AND julianday(fetched_at) <= julianday(?) ORDER BY fetched_at ASC, id ASC")
        .all(observation.meter_id, since, nowIso)
        .map(observationFromRow)
        .filter((row) => row.window?.minutes === minutes && row.quantity?.unit === "percent" && !row.metadata?.vendor_inconsistent && !row.metadata?.vendor_window_held);
      let samples = rows.map((row) => ({ at: Date.parse(row.fetched_at), used: (row.quantity as { used: number }).used, source: row.source })).filter((sample) => Number.isFinite(sample.at));

      const eventBoundary = this.lastResetEventAt(observation.meter_id, minutes, since, nowIso);
      let sampleBoundary: number | null = null;
      for (let i = 1; i < samples.length; i++) {
        if (isUsageReset(samples[i - 1].used, samples[i].used)) sampleBoundary = samples[i].at;
      }
      const boundary = Math.max(eventBoundary ?? -Infinity, sampleBoundary ?? -Infinity);
      samples = samples.filter((sample) => (!Number.isFinite(boundary) || sample.at >= boundary) && sample.source === samples.at(-1)?.source); // one source after the reset cut: statusline 99% beside /usage 60% is no burn

      let burn = leastSquaresBurnPerHour(samples);
      if (burn !== null && burn < 0) burn = 0;
      const currentUsed = samples.length ? samples[samples.length - 1].used : null;
      output.set(key, { burn_percent_per_hour: burn, empty_in_seconds: burn !== null && currentUsed !== null ? emptyInSeconds(currentUsed, burn) : null });
    }
    return output;
  }

  /** The still-open pace_projection_conserve event for this meter+window
   * within the last hour, so a window that stays in the same projected-stall
   * CONSERVE across several polls gets one event per hour, not one per poll. */
  private recentPaceProjectionEvent(meterId: string, minutes: number, before: string): boolean {
    const since = new Date(Date.parse(before) - 3_600_000).toISOString();
    const row = this.prepared(`SELECT e.id FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'pace_projection_conserve' AND e.meter_id = ?
        AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
        AND e.created_at >= ? AND e.created_at < ?
      LIMIT 1`).get(meterId, minutes, since, before);
    return Boolean(row);
  }

  /** Fires pace_projection_conserve the moment a fresh observation's own
   * burn rate projects it running dry before its window resets -- the same
   * rule paceDecision() uses to flip the window's live pace state, applied
   * here with the default policy so this event fires independent of whatever
   * custom policy.toml the caller has (still a fair signal: it says the
   * straight-line rule alone would not yet have caught this). */
  private detectPaceProjection(current: StoredObservation): void {
    if (current.quantity?.unit !== "percent") return;
    const minutes = current.window?.minutes;
    const kind = current.window?.kind;
    if (!minutes || kind === "state" || kind === "count") return;
    const burn = this.burnRateFor([current], new Date(current.fetched_at)).get(`${current.meter_id}:${minutes}`);
    if (!burn || burn.burn_percent_per_hour === null || burn.empty_in_seconds === null) return;
    const enriched: StoredObservation = { ...current, burn_percent_per_hour: burn.burn_percent_per_hour, empty_in_seconds: burn.empty_in_seconds };
    const decision = paceDecision(enriched, defaultPolicy, new Date(current.fetched_at));
    if (decision.state !== "CONSERVE" || !decision.reason.startsWith("burning ")) return;
    if (this.recentPaceProjectionEvent(current.meter_id, minutes, current.fetched_at)) return;
    this.addEvent("pace_projection_conserve", "inferred", 0.7, [current.id], current, decision.reason, null, undefined, {
      window_minutes: minutes, resets_at: current.resets_at ?? undefined,
      burn_percent_per_hour: burn.burn_percent_per_hour, empty_in_seconds: burn.empty_in_seconds,
    });
  }

  learnedCost(actionClass?: string, now = new Date()): LearnedCost[] { return this.leaseStore.learnedCost(actionClass, now); }
  learnedCostForMeter(meterId: string, now = new Date()): LearnedCost | undefined { return this.leaseStore.learnedCostForMeter(meterId, now); }

  private detectEvents(previous: StoredObservation, current: StoredObservation, scheduledRolloverAt?: string): void {
    const evidence = [previous.id, current.id];
    if (current.freshness === "failed") {
      this.recordFailure(evidence, current);
      return;
    }
    if (previous.freshness === "failed") {
      if (current.freshness !== "fresh") return; // recovered into an unenforced/stale read, not a real recovery
      const inferred = isInferredFailureReason(previous.reason);
      this.addEvent("source_recovered", inferred ? "inferred" : "vendor_reported", inferred ? 0.8 : 1, evidence, current);
      const baseline = this.freshBaseline(current);
      if (baseline) this.classifyUsageDrop(baseline, current, undefined, scheduledRolloverAt);
      return;
    }
    if (current.freshness === "fresh") {
      const baseline = this.freshBaseline(current);
      if (baseline) this.classifyUsageDrop(baseline, current, undefined, scheduledRolloverAt);
    }
    const previousCredits = previous.quantity?.unit === "credits" ? previous.quantity.remaining : null;
    const currentCredits = current.quantity?.unit === "credits" ? current.quantity.remaining : null;
    if (previous.window?.kind === "count" && current.window?.kind === "count" && previousCredits !== null && currentCredits !== null) {
      const manual = current.source === "manual";
      const origin = manual ? "inferred" : "vendor_reported";
      const confidence = manual ? 0.9 : 1;
      const reason = manual ? current.metadata?.manual_cleared ? "manual credits cleared" : "manual credits entry" : null;
      if (currentCredits > previousCredits) this.addEvent("free_reset_granted", origin, confidence, evidence, current, reason);
      if (currentCredits < previousCredits) this.addEvent("free_reset_used", origin, confidence, evidence, current, reason, null, undefined, current.metadata?.plan === "free" ? { credit_spent_on_free_plan: true } : undefined);
      if (currentCredits !== previousCredits) this.addEvent("credits_changed", origin, confidence, evidence, current, reason);
    }
    if (previous.metadata?.plan && current.metadata?.plan && previous.metadata.plan !== current.metadata.plan) this.recordPlanChange(previous, current, evidence);
  }

  private recordPlanChange(previous: StoredObservation, current: StoredObservation, evidence: number[]): void {
    const from = previous.metadata!.plan!;
    const to = current.metadata!.plan!;
    const downgrade = to === "free" && from !== "free";
    const main = current.meter_id.endsWith(":main") ? current : this.latestPerWindow(`${current.principal_id}:main`)[0] ?? current;
    const state = this.planDropState(current.principal_id);
    const prior = this.planDowngrade(current.principal_id);
    if (downgrade) {
      if (prior?.to === to) return;
      this.addEvent("plan_changed", "vendor_reported", 1, evidence.includes(main.id) ? evidence : [...evidence, main.id], main, null, null, undefined, { from_plan: from, to_plan: to, downgrade: true });
      this.setDaemonState(`plan_drop:${current.principal_id}`, JSON.stringify({ from, to, acknowledged: false, at: current.fetched_at, active: true }));
      return;
    }
    if (prior) {
      this.addEvent("plan_changed", "vendor_reported", 1, evidence.includes(main.id) ? evidence : [...evidence, main.id], main, null, null, undefined, { from_plan: prior.to, to_plan: to, restored: true });
      this.setDaemonState(`plan_drop:${current.principal_id}`, JSON.stringify({ from: prior.from, to: prior.to, acknowledged: prior.acknowledged, at: prior.since, active: false, restored_at: current.fetched_at }));
      return;
    }
    if (state?.active === false && state.restored_at === current.fetched_at) return;
    this.addEvent("plan_changed", "vendor_reported", 1, evidence.includes(main.id) ? evidence : [...evidence, main.id], main, null, null, undefined, { from_plan: from, to_plan: to, downgrade: false });
  }

  /** Fetch a notification batch's original facts in one query. */
  eventObservations(events: HeadroomEvent[]): Map<string, StoredObservation[]> {
    const ids = [...new Set(events.flatMap((event) => event.evidence_observation_ids))];
    const observations = this.prepared("SELECT * FROM observations WHERE id IN (SELECT value FROM json_each(?)) ORDER BY fetched_at ASC, id ASC")
      .all(JSON.stringify(ids)).map(observationFromRow);
    const byId = new Map(observations.map((observation) => [observation.id, observation]));
    return new Map(events.map((event) => [event.id, event.evidence_observation_ids.flatMap((id) => {
      const observation = byId.get(id);
      return observation ? [observation] : [];
    }).sort((a, b) => a.fetched_at.localeCompare(b.fetched_at) || a.id - b.id)]));
  }

  history(meterId: string, since: string): StoredObservation[] {
    return this.prepared("SELECT * FROM observations WHERE meter_id = ? AND fetched_at >= ? ORDER BY fetched_at ASC, id ASC").all(meterId, since).map(observationFromRow);
  }

  /** Whether this meter has ever reported a window at least `minutes` long.
   * latestPerWindow() has no row for a window a newer windowless failure replaced, so a caller
   * that must fail closed on a missing window uses this to tell "failed
   * right now" apart from "this meter has no such window". */
  hasReportedWindow(meterId: string, minutes: number): boolean {
    return this.prepared("SELECT 1 FROM observations WHERE meter_id = ? AND CAST(json_extract(window_json, '$.minutes') AS INTEGER) >= ? LIMIT 1")
      .get(meterId, minutes) !== undefined;
  }

  /** One reading per meter and duration (fixed and rolling share a slot).
   * Fetch time wins over insertion order. A vendor-confirmed not_enforced
   * replaces old usage just like fresh, while stale replays cannot. */
  latestPerWindow(meterId?: string): StoredObservation[] {
    // Invalidate on local or external writes, and after 30 s for clock-dependent rules.
    const key = meterId === undefined ? JSON.stringify([this.prepared("SELECT total_changes()").get(), this.prepared("PRAGMA data_version").get()]) : undefined;
    if (key && this.latestCache?.key === key && Date.now() - this.latestCache.at < 30_000) return structuredClone(this.latestCache.rows);
    // Seek the next distinct meter and duration, skipping the history between keys.
    // Only three rows can win: the newest manual (older ones are superseded),
    // newest fresh/not_enforced vendor or paste, and newest fallback (including
    // a failure, which can gain priority only when newest overall).
    const filter = meterId === undefined
      ? "SELECT MIN(meter_id) FROM observations UNION ALL SELECT (SELECT MIN(meter_id) FROM observations WHERE meter_id > m) FROM meters WHERE m IS NOT NULL"
      : "SELECT ?";
    const eligible = "COALESCE(json_extract(metadata_json, '$.exhausted_ignored'), 0) = 0";
    const rows = this.prepared(`WITH RECURSIVE meters(m) AS (${filter}),
    windows(m, duration) AS (
      SELECT m, (SELECT ${WINDOW_DURATION} FROM observations WHERE meter_id = m AND ${eligible} ORDER BY ${WINDOW_DURATION} LIMIT 1) FROM meters
      UNION ALL
      SELECT m, (SELECT ${WINDOW_DURATION} FROM observations WHERE meter_id = m AND ${eligible} AND ${WINDOW_DURATION} > duration ORDER BY ${WINDOW_DURATION} LIMIT 1)
      FROM windows WHERE duration IS NOT NULL
    ), classes(priority) AS (VALUES (0),(1),(2)), candidates AS MATERIALIZED (
      SELECT (SELECT id FROM observations WHERE meter_id = m AND ${eligible} AND ${WINDOW_DURATION} = duration
        AND ${WINDOW_CLASS} = priority ORDER BY fetched_at DESC, id DESC LIMIT 1) AS candidate
      FROM windows CROSS JOIN classes WHERE duration IS NOT NULL
    ), ranked AS (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY meter_id, ${WINDOW_DURATION}
        -- Promote only the newest windowed failure. A superseded manual
        -- or a cleared/expired one followed by failure loses priority.
        ORDER BY (CASE WHEN (freshness = 'fresh' OR freshness = 'not_enforced' OR (freshness = 'failed' AND json_extract(window_json, '$.minutes') IS NOT NULL
                           -- ...but only while no newer row of any freshness exists for the window.
                           AND NOT EXISTS (
                             SELECT 1 FROM observations AS newer_any
                             WHERE newer_any.meter_id = observations.meter_id
                               AND COALESCE(CAST(json_extract(newer_any.window_json, '$.minutes') AS TEXT), 'none') = COALESCE(CAST(json_extract(observations.window_json, '$.minutes') AS TEXT), 'none')
                               AND (newer_any.fetched_at, newer_any.id) > (observations.fetched_at, observations.id)
                           )))
                         AND NOT (source = 'manual' AND (
                           EXISTS (
                             SELECT 1 FROM observations AS newer_manual
                             WHERE newer_manual.meter_id = observations.meter_id
                               AND COALESCE(CAST(json_extract(newer_manual.window_json, '$.minutes') AS TEXT), 'none') = COALESCE(CAST(json_extract(observations.window_json, '$.minutes') AS TEXT), 'none')
                               AND newer_manual.source = 'manual'
                               AND (newer_manual.fetched_at, newer_manual.id) > (observations.fetched_at, observations.id)
                           )
                           OR ((COALESCE(json_extract(metadata_json, '$.manual_cleared'), 0) = 1 OR (resets_at IS NOT NULL AND julianday(resets_at) <= julianday('now')))
                             AND EXISTS (
                               SELECT 1 FROM observations AS newer_failed
                               WHERE newer_failed.meter_id = observations.meter_id
                                 AND COALESCE(CAST(json_extract(newer_failed.window_json, '$.minutes') AS TEXT), 'none') = COALESCE(CAST(json_extract(observations.window_json, '$.minutes') AS TEXT), 'none')
                                 AND newer_failed.freshness = 'failed'
                                 AND (newer_failed.fetched_at, newer_failed.id) > (observations.fetched_at, observations.id)
                             ))
                         ))
                      THEN 0 ELSE 1 END), fetched_at DESC, id DESC
      ) AS row_number
      FROM observations WHERE id IN (SELECT candidate FROM candidates)
    ) SELECT current.* FROM ranked JOIN observations AS current ON current.id = ranked.id
      WHERE ranked.row_number = 1
        AND NOT EXISTS (
          SELECT 1 FROM observations AS retired
          WHERE retired.meter_id = current.meter_id
            AND COALESCE(CAST(json_extract(retired.window_json, '$.minutes') AS TEXT), 'none') = COALESCE(CAST(json_extract(current.window_json, '$.minutes') AS TEXT), 'none')
            AND json_extract(retired.metadata_json, '$.retired') = 1
            AND (retired.fetched_at, retired.id) >= (current.fetched_at, current.id)
        )
        -- A transport/auth failure has no vendor window. It replaces an older
        -- successful read for the whole meter; an older failure (or empty stale
        -- placeholder) must not add a '-' window beside a newer response. This
        -- supersession is scoped to the SAME window as the failure (a failed 5h window must
        -- not be hidden by a fresh weekly one, and vice versa) unless the
        -- failure itself is windowless, in which case it represents the whole
        -- meter and is superseded by any newer reading regardless of window.
        AND NOT EXISTS (
          SELECT 1 FROM observations AS peer
          WHERE peer.meter_id = current.meter_id
            AND (peer.freshness = 'failed') = (current.freshness <> 'failed' AND NOT (current.freshness = 'stale' AND COALESCE(current.window_json, 'null') = 'null' AND COALESCE(current.quantity_json, 'null') = 'null'))
            AND (
              current.window_json IS NULL OR current.window_json = 'null' OR peer.window_json IS NULL OR peer.window_json = 'null'
              OR COALESCE(CAST(json_extract(peer.window_json, '$.minutes') AS TEXT), 'none') = COALESCE(CAST(json_extract(current.window_json, '$.minutes') AS TEXT), 'none')
            )
            AND (peer.fetched_at, peer.id) > (current.fetched_at, current.id)
            -- A pasted reading stays authoritative for an hour. A live manual
            -- banked-reset entry stays authoritative until it is cleared,
            -- superseded, or expires: a later failed vendor poll must never
            -- erase the one operator fact it cannot read itself.
            AND NOT (peer.freshness = 'failed' AND (
              (current.source = 'paste' AND current.fetched_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-60 minutes'))
              OR (current.source = 'manual'
                AND COALESCE(json_extract(current.metadata_json, '$.manual_cleared'), 0) = 0
                AND (current.resets_at IS NULL OR julianday(current.resets_at) > julianday('now')))
            ))
        )
      ORDER BY current.meter_id ASC, current.fetched_at DESC, current.id DESC`)
      .all(...(meterId === undefined ? [] : [meterId]))
      .map(observationFromRow)
      .map((current) => {
        // The raw suspect remains auditable in history, but every status and
        // routing reader gets the last vendor identity that survived a poll.
        const state = this.vendorWindowSuspect(current);
        if (!state || state.suspect_id !== current.id) return current;
        const earlier = this.observationById(state.baseline_id);
        return earlier ? { ...earlier, metadata: { ...earlier.metadata, vendor_window_held: true } } : current;
      });
    if (key) this.latestCache = { key, at: Date.now(), rows: structuredClone(rows) };
    return rows;
  }

  /**
   * Every meter lane the store has ever attempted for a principal, with the
   * newest accepted reading (null when it never had one) and its first
   * recorded attempt. "Accepted" is exactly `isAcceptedLaneReading`, the same
   * predicate status uses: held vendor readings, exhausted synthetics and
   * unusable shapes do not count. Manual and pasted rows are operator facts,
   * not a lane the vendor is expected to keep answering. Legacy
   * `<principal>:<principal>:<meter>` ids fold into the canonical lane. A
   * windowless failure only forms its own lane (window_minutes 0) when the
   * meter has no windowed lane. A lane retired after its last accepted
   * reading (or after its first attempt, if it never had one) is dropped.
   * Feeds the stale-lane canary.
   *
   * Seek the first attempt in each group. Advance the window, then
   * the meter, then the principal, skipping intervening history.
   */
  laneLastAccepted(): LaneRecord[] {
    const first = (where: string) => `(SELECT id FROM observations WHERE source NOT IN ('manual', 'paste') AND ${where}
      ORDER BY principal_id, meter_id, window_json, fetched_at LIMIT 1)`;
    const groups = this.prepared(`WITH RECURSIVE lanes AS (
      SELECT principal_id, meter_id, window_json, fetched_at AS first_at FROM observations WHERE id = ${first("principal_id = (SELECT MIN(principal_id) FROM observations WHERE source NOT IN ('manual', 'paste'))")}
      UNION ALL
      SELECT o.principal_id, o.meter_id, o.window_json, o.fetched_at FROM lanes l CROSS JOIN observations o
      WHERE o.id = COALESCE(
        ${first("principal_id = l.principal_id AND meter_id = l.meter_id AND window_json > COALESCE(l.window_json, '')")},
        ${first("principal_id = l.principal_id AND meter_id > l.meter_id")},
        ${first("principal_id > l.principal_id")})
    ) SELECT * FROM lanes`).all() as Array<{ principal_id: string; meter_id: string; window_json: string | null; first_at: string }>;
    const lanes = new Map<string, LaneRecord & { windowless: boolean }>();
    for (const group of groups) {
      let minutes: number | null = null;
      if (group.window_json) { try { const parsed = Number((JSON.parse(group.window_json) as { minutes?: unknown }).minutes); if (Number.isFinite(parsed) && parsed > 0) minutes = Math.trunc(parsed); } catch { /* unreadable window: treat as windowless */ } }
      const meter = canonicalMeterId(group.principal_id, group.meter_id);
      const key = `${meter}|${minutes ?? 0}`;
      const lane = lanes.get(key);
      if (lane) {
        if (!lane.meter_ids.includes(group.meter_id)) lane.meter_ids.push(group.meter_id);
        if (group.first_at < lane.first_attempt_at) lane.first_attempt_at = group.first_at;
      } else lanes.set(key, { principal_id: group.principal_id, meter_id: meter, window_minutes: minutes ?? 0, last_accepted_at: null, first_attempt_at: group.first_at, meter_ids: [group.meter_id], windowless: minutes === null });
    }
    const windowedMeters = new Set([...lanes.values()].filter((lane) => !lane.windowless).map((lane) => lane.meter_id));
    const retired = new Map<string, string>();
    for (const row of this.prepared(`SELECT principal_id, meter_id, CAST(json_extract(window_json, '$.minutes') AS INTEGER) AS window_minutes, fetched_at AS at
      FROM observations WHERE metadata_json LIKE '%retired%' AND json_extract(metadata_json, '$.retired') = 1 AND json_extract(window_json, '$.minutes') IS NOT NULL`).all() as Array<{ principal_id: string; meter_id: string; window_minutes: number; at: string }>) {
      const key = `${canonicalMeterId(row.principal_id, row.meter_id)}|${row.window_minutes}`;
      if (!retired.has(key) || retired.get(key)! < row.at) retired.set(key, row.at);
    }
    const result: LaneRecord[] = [];
    for (const [key, lane] of lanes) {
      if (lane.windowless && windowedMeters.has(lane.meter_id)) continue;
      const { windowless: _windowless, ...record } = lane;
      record.last_accepted_at = this.newestAcceptedAt(record);
      const retiredAt = retired.get(key);
      if (retiredAt !== undefined && retiredAt >= (record.last_accepted_at ?? record.first_attempt_at)) continue;
      result.push(record);
    }
    return result;
  }

  /** Walks the lane's windowed fresh/not_enforced rows newest first and
   * returns the first one status would accept. Stops at that row, so a
   * healthy lane costs one indexed page. */
  private newestAcceptedAt(lane: Pick<LaneRecord, "meter_ids" | "window_minutes">): string | null {
    // A windowless lane (window_minutes 0) is a count window such as Codex
    // credits: a window object with no minutes.
    const windowless = lane.window_minutes <= 0;
    const placeholders = lane.meter_ids.map(() => "?").join(",");
    const statement = this.prepared(`SELECT * FROM observations WHERE meter_id IN (${placeholders}) AND (freshness IN ('fresh', 'not_enforced') OR (freshness = 'failed' AND metadata_json LIKE '%blocked_by_weekly%')) AND source NOT IN ('manual', 'paste')
      AND ${windowless ? "json_extract(window_json, '$.minutes') IS NULL AND window_json IS NOT NULL" : "CAST(json_extract(window_json, '$.minutes') AS INTEGER) = ?"} AND (fetched_at, id) < (?, ?)
      ORDER BY fetched_at DESC, id DESC LIMIT 50`);
    let cursorAt = "￿"; let cursorId = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = statement.all(...lane.meter_ids, ...(windowless ? [] : [lane.window_minutes]), cursorAt, cursorId) as Row[];
      for (const row of rows) { const observation = observationFromRow(row); if (isAcceptedLaneReading(observation)) return observation.fetched_at; }
      if (rows.length < 50) return null;
      const last = rows[rows.length - 1]; cursorAt = String(last.fetched_at); cursorId = Number(last.id);
    }
  }

  /** Every reading of one lane at or after `since`, newest first: the lane's
   * own windowed rows plus its meter's windowless failures, which speak for
   * the whole meter. Indexed by (meter_id, fetched_at). */
  laneReadingsSince(lane: Pick<LaneRecord, "meter_ids" | "window_minutes">, since: string): Observation[] {
    const placeholders = lane.meter_ids.map(() => "?").join(",");
    return (this.prepared(`SELECT * FROM observations WHERE meter_id IN (${placeholders}) AND fetched_at >= ? AND source NOT IN ('manual', 'paste')
      AND (window_json IS NULL OR json_extract(window_json, '$.minutes') IS NULL OR CAST(json_extract(window_json, '$.minutes') AS INTEGER) = ?) ORDER BY fetched_at DESC, id DESC`).all(...lane.meter_ids, since, lane.window_minutes) as Row[]).map(observationFromRow);
  }

  /** The reason on the newest failed poll of this lane's meter after `since`, if any. */
  laneLastFailureReason(meterIds: string | string[], since: string): string | undefined {
    const ids = Array.isArray(meterIds) ? meterIds : [meterIds];
    const row = this.prepared(`SELECT reason FROM observations WHERE meter_id IN (${ids.map(() => "?").join(",")}) AND freshness = 'failed' AND fetched_at > ? ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(...ids, since) as { reason?: string | null } | undefined;
    return row?.reason ?? undefined;
  }

  /** Compatibility helper for callers that explicitly need one newest row. */
  latest(meterId: string): StoredObservation | undefined {
    const row = this.prepared("SELECT * FROM observations WHERE meter_id = ? ORDER BY fetched_at DESC, id DESC LIMIT 1").get(meterId);
    return row ? observationFromRow(row) : undefined;
  }

  events(since: string): HeadroomEvent[] { return this.prepared("SELECT * FROM events WHERE created_at >= ? ORDER BY created_at ASC").all(since).map(eventFromRow); }

  /** One stored event by its durable ID. Notification compatibility uses this
   * to reconstruct the deterministic delivery ID older builds used. */
  eventById(eventId: string): HeadroomEvent | undefined {
    const row = this.prepared("SELECT * FROM events WHERE id = ?").get(eventId);
    return row ? eventFromRow(row) : undefined;
  }
  recordModelCatalog(principalId: string, vendor: string, models: readonly { id: string; name?: string | null }[], now = new Date(), options: { retireMissing?: boolean; fetchedAt?: string } = {}): { seeded: boolean; added: string[]; retired: string[] } { return this.modelStore.recordModelCatalog(principalId, vendor, models, now, options); }
  knownModels(principalId?: string): KnownModel[] { return this.modelStore.knownModels(principalId); }
  initializeNotificationEvents(): void { return this.notifyStore.initializeNotificationEvents(); }
  enqueueNotificationEvents(enqueue: (events: HeadroomEvent[] | undefined) => number, initializeOnly = false): number { return this.notifyStore.enqueueNotificationEvents(enqueue, initializeOnly); }

  /** Free-form daemon-owned key/value state, backed by the same daemon_state
   * table the Claude probe hashes and the MCP backoff already use. The
   * notifier keeps its initialization state here. */
  daemonState(key: string): string | undefined {
    const row = this.prepared("SELECT value FROM daemon_state WHERE key = ?").get(key);
    return row ? String(row.value) : undefined;
  }

  setDaemonState(key: string, value: string): void {
    this.prepared("INSERT INTO daemon_state (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
  sourceHealthPending(): Array<{ key: string; value: string }> { return this.notifyStore.sourceHealthPending(); }
  sourceHealthOutage(eventId: string): SourceHealthOutage | undefined { return this.notifyStore.sourceHealthOutage(eventId); }
  sourceHealthOpenOutage(eventId: string): SourceHealthOutage | undefined { return this.notifyStore.sourceHealthOpenOutage(eventId); }
  sourceHealthOutagesRecoveredBy(recoveryEventId: string): SourceHealthOutage[] { return this.notifyStore.sourceHealthOutagesRecoveredBy(recoveryEventId); }

  /** Atomically reserves an interval before a caller starts asynchronous
   * work. Keeping the reservation after a failed read prevents overlapping
   * polls (or separate CLI processes) from repeatedly retrying a bad source.
   * A backwards wall-clock step (an NTP correction, a manual clock change)
   * makes `now - previousAt` negative rather than merely small -- treated as
   * an already-expired interval (the stored timestamp can no longer be
   * trusted as recent), not as "not due until the clock catches back up to
   * the old future-dated claim", which would otherwise suppress the next
   * poll or maintenance pass for as long as the clock had jumped back. */
  claimDaemonInterval(key: string, now: Date, intervalMs: number): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.daemonState(key);
      const previousAt = previous ? Date.parse(previous) : Number.NaN;
      const elapsedMs = now.getTime() - previousAt;
      if (Number.isFinite(previousAt) && elapsedMs >= 0 && elapsedMs < intervalMs) {
        this.db.exec("COMMIT");
        return false;
      }
      this.setDaemonState(key, now.toISOString());
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }
  windowKey(meterId: string, windowMinutes: number | null | undefined, resetsAt: string | null | undefined): string { return this.notifyStore.windowKey(meterId, windowMinutes, resetsAt); }
  notifyEnqueue(eventId: string, channel: string, text: string, at: string): void { return this.notifyStore.notifyEnqueue(eventId, channel, text, at); }
  notifySuppress(eventId: string, channel: string, text: string, detail: string, at: string): void { return this.notifyStore.notifySuppress(eventId, channel, text, detail, at); }
  notifySentSince(channel: string, deliveryIdentity: string, since: string): boolean { return this.notifyStore.notifySentSince(channel, deliveryIdentity, since); }
  notifyLastSentForWindow(channel: string, meter: string, windowKey: string): NotifyDelivery | undefined { return this.notifyStore.notifyLastSentForWindow(channel, meter, windowKey); }
  notifyDelivery(eventId: string, channel: string): NotifyDelivery | undefined { return this.notifyStore.notifyDelivery(eventId, channel); }
  notifyPending(channel: string, maxAttempts = 3, limit = 100): NotifyDelivery[] { return this.notifyStore.notifyPending(channel, maxAttempts, limit); }
  notifyDelivered(ids: number[], at: string): void { return this.notifyStore.notifyDelivered(ids, at); }
  notifyAttemptFailed(ids: number[], detail: string, at: string, maxAttempts = 3): void { return this.notifyStore.notifyAttemptFailed(ids, detail, at, maxAttempts); }
  notifyLedger(limit = 20): NotifyDelivery[] { return this.notifyStore.notifyLedger(limit); }

  startLease(owner: string, meterId: string, expectedPercent: number | null, ttlMs: number, note: string | null, now = new Date(), actionClass: string | null = null): Lease {
    return this.leaseStore.startLease(owner, meterId, expectedPercent, ttlMs, note, now, actionClass);
  }

  admitAndStartLeases<T extends { allowed: boolean }>(
    evaluate: () => T,
    owner: string,
    meterIds: string[] | ((decision: T) => string[]),
    expectedPercent: number | null,
    ttlMs: number,
    note: string | null,
    now = new Date(),
    actionClass: string | null = null,
  ): { decision: T; leases: Lease[] } {
    return this.leaseStore.admitAndStartLeases(evaluate, owner, meterIds, expectedPercent, ttlMs, note, now, actionClass);
  }

  endLease(id: string, owner: string, force = false, now = new Date()): Lease { return this.leaseStore.endLease(id, owner, force, now); }
  leases(meterId?: string, activeOnly = false, now = new Date()): Lease[] { return this.leaseStore.leases(meterId, activeOnly, now); }
  heartbeatBeat(owner: string, intervalMs: number, resumeSentence: string | null | undefined, now = new Date()): Heartbeat { return this.timerStore.heartbeatBeat(owner, intervalMs, resumeSentence, now); }
  heartbeatStop(owner: string): boolean { return this.timerStore.heartbeatStop(owner); }
  heartbeats(): Heartbeat[] { return this.timerStore.heartbeats(); }
  checkHeartbeatLapses(now = new Date()): void { return this.timerStore.checkHeartbeatLapses(now); }
  heartbeatLapsed(owner: string): boolean { return this.timerStore.heartbeatLapsed(owner); }
  setTimer(owner: string, name: string, at: string, action: string, ifMissed: "notify" | "drop", now = new Date()): Timer { return this.timerStore.setTimer(owner, name, at, action, ifMissed, now); }
  timers(owner?: string): Timer[] { return this.timerStore.timers(owner); }
  dueTimers(now = new Date(), claimStaleMs = TIMER_CLAIM_STALE_MS): DueTimer[] { return this.timerStore.dueTimers(now, claimStaleMs); }
  claimTimer(owner: string, name: string, now = new Date(), claimStaleMs = TIMER_CLAIM_STALE_MS, expectedDeliveryId?: number | null): ClaimedTimer | undefined { return this.timerStore.claimTimer(owner, name, now, claimStaleMs, expectedDeliveryId); }
  confirmTimerDelivered(owner: string, name: string, claimToken: string, now = new Date()): boolean { return this.timerStore.confirmTimerDelivered(owner, name, claimToken, now); }
  releaseTimerClaim(owner: string, name: string, claimToken: string, now = new Date(), maxAttempts = MAX_TIMER_DELIVERY_ATTEMPTS): { attempts: number; permanentlyFailed: boolean } | undefined { return this.timerStore.releaseTimerClaim(owner, name, claimToken, now, maxAttempts); }
  reclaimStaleTimerClaims(): number { return this.timerStore.reclaimStaleTimerClaims(); }
  clearTimer(owner: string, name: string, now = new Date()): boolean { return this.timerStore.clearTimer(owner, name, now); }
  nextMaintenanceDeadline(): Date | undefined { return this.timerStore.nextMaintenanceDeadline(); }

  spendByOwner(options: { meter?: string; owner?: string; since?: string } = {}): SpendRow[] { return this.leaseStore.spendByOwner(options); }

  /**
   * Latest reset evidence for each current meter/window. An ordinary
   * scheduled reset stays limited to about one window's own duration, same
   * as always; an unscheduled one (issue #20 -- metadata.unscheduled, see
   * classifyUsageDrop) is visible for a flat UNSCHEDULED_RESET_HOURS
   * regardless of the window's own duration, since the whole point of an
   * unscheduled reset is that it broke the "roughly one window" assumption
   * a short window's own bound would otherwise hide it behind within hours.
   * The returned value is a plain ISO string for a scheduled reset, or that
   * string plus resets.ts's marker for an unscheduled one -- see
   * resets.ts's encodeResetSeen/decodeResetSeen for why the flag rides
   * inside the string instead of widening this method's own Map<string,
   * string> return type.
   */
  resetSeenFor(observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now = new Date()): Map<string, string> {
    const output = new Map<string, string>();
    for (const observation of observations) {
      const minutes = observation.window?.minutes;
      if (!minutes) continue;
      const found = this.latestApplicableResetSeen(observation.meter_id, minutes, observation.resets_at, now);
      if (found) output.set(`${observation.meter_id}:${minutes}`, encodeResetSeen(found.at, found.unscheduled));
    }
    return output;
  }

  /** The newest reset_seen event for this meter+window that is still within
   * ITS OWN applicable visibility window: a flat UNSCHEDULED_RESET_HOURS for
   * one flagged metadata.unscheduled, or the ordinary bound (about one
   * window's own duration back from resets_at) for a plain scheduled one.
   * Walks newest first so a scheduled event too old for its own short bound
   * does not hide an older-but-still-visible unscheduled one underneath it
   * -- the two rules have different lookback lengths, so "the single newest
   * row" and "the newest row that is actually still visible" are not always
   * the same row. */
  private latestApplicableResetSeen(meterId: string, minutes: number, resetsAt: string | null | undefined, now: Date): { at: string; unscheduled: boolean } | undefined {
    const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    const boundedStart = Number.isFinite(reset) ? reset - minutes * 60_000 : now.getTime() - minutes * 60_000;
    const flatStart = now.getTime() - UNSCHEDULED_RESET_HOURS * 3_600_000;
    const since = new Date(Math.min(boundedStart, flatStart)).toISOString();
    const rows = this.prepared(`SELECT e.created_at AS created_at, e.metadata_json AS metadata_json FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.kind = 'reset_seen' AND e.meter_id = ?
        AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
        AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) <= julianday(?)
      ORDER BY e.created_at DESC LIMIT 50`).all(meterId, minutes, since, now.toISOString());
    for (const row of rows) {
      const at = String(row.created_at);
      const unscheduled = parseJson<{ unscheduled?: boolean }>(row.metadata_json, {}).unscheduled === true;
      const cutoff = unscheduled ? flatStart : boundedStart;
      if (Date.parse(at) >= cutoff) return { at, unscheduled };
    }
    return undefined;
  }

  /** Latest free-reset evidence for each current meter/window, limited to
   * that window -- unaffected by issue #20's unscheduled marker, which only
   * ever applies to reset_seen (see classifyUsageDrop's own doc comment). */
  freeResetUsedFor(observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now = new Date()): Map<string, string> {
    return this.eventEvidenceFor("free_reset_used", observations, now);
  }

  private eventEvidenceFor(kind: "reset_seen" | "free_reset_used", observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now: Date): Map<string, string> {
    const output = new Map<string, string>();
    for (const observation of observations) {
      const minutes = observation.window?.minutes;
      if (!minutes) continue;
      const reset = observation.resets_at ? Date.parse(observation.resets_at) : Number.NaN;
      const start = Number.isFinite(reset) ? reset - minutes * 60_000 : now.getTime() - minutes * 60_000;
      // julianday() rather than a plain string range: an event's created_at is
      // an observation's fetched_at verbatim, which is not guaranteed to carry
      // milliseconds, and ISO timestamps only sort lexicographically when every
      // value shares the same precision.
      const row = this.prepared(`SELECT e.created_at FROM events e
        JOIN json_each(e.evidence_observation_ids) evidence
        JOIN observations o ON o.id = evidence.value
        WHERE e.kind = ? AND e.meter_id = ?
          AND CAST(json_extract(o.window_json, '$.minutes') AS INTEGER) = ?
          AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) <= julianday(?)
        ORDER BY e.created_at DESC LIMIT 1`).get(kind, observation.meter_id, minutes, new Date(start).toISOString(), now.toISOString());
      if (row?.created_at && typeof row.created_at === "string") output.set(`${observation.meter_id}:${minutes}`, row.created_at);
    }
    return output;
  }

  /**
   * The most recent unscheduled reset, or free reset whose window is still running
   * (metadata.unscheduled, issue #20), for each of the given meters within the last
   * UNSCHEDULED_RESET_HOURS -- what orchestrator-reads.ts's gate/plan/fill build their
   * own `notices` from. One row per meter: budgeting is per meter, so only the newest
   * is named. `windowMinutes` limits it to one window.
   */
  recentUnscheduledResets(meterIds: string[], now = new Date(), windowMinutes: number | null = null): Array<{ meter_id: string; created_at: string }> {
    if (!meterIds.length) return [];
    const since = new Date(now.getTime() - UNSCHEDULED_RESET_HOURS * 3_600_000).toISOString();
    const placeholders = meterIds.map(() => "?").join(",");
    const rows = this.prepared(`SELECT meter_id, MAX(created_at) AS created_at FROM events
      WHERE kind IN ('reset_seen', 'free_reset_used') AND meter_id IN (${placeholders})
        AND julianday(created_at) >= julianday(?)
        AND json_extract(metadata_json, '$.unscheduled') = 1 AND (kind = 'reset_seen' OR julianday(json_extract(metadata_json, '$.resets_at')) > julianday(?))
        AND json_extract(metadata_json, '$.window_minutes') IS COALESCE(?, json_extract(metadata_json, '$.window_minutes'))
      GROUP BY meter_id ORDER BY meter_id ASC`).all(...meterIds, since, now.toISOString(), windowMinutes);
    return rows.map((row) => ({ meter_id: String(row.meter_id), created_at: String(row.created_at) }));
  }

  audit(caller: string, action: string, meterOrPrincipal: string | null, outcome: string): void {
    if (this.readOnly) return;
    this.prepared("INSERT INTO audit (caller,action,meter_or_principal,outcome,at) VALUES (?,?,?,?,?)").run(caller, action, meterOrPrincipal, outcome, new Date().toISOString());
  }

  /**
   * A Claude principal whose Keychain probe was denied or timed out (or whose
   * probe binary was rebuilt, see setProbeBinaryHash) is marked here so the
   * daemon stops attempting that principal's probe -- which would otherwise
   * pop a fresh macOS Keychain dialog on every poll -- until the operator
   * explicitly runs `headroom keychain grant`, which clears the marker.
   */
  keychainGrantNeeded(principalId: string): boolean {
    return this.prepared("SELECT 1 FROM keychain_grants WHERE principal_id = ?").get(principalId) !== undefined;
  }

  keychainGrantReason(principalId: string): string | undefined {
    const row = this.prepared("SELECT reason FROM keychain_grants WHERE principal_id = ?").get(principalId);
    return row ? String(row.reason) : undefined;
  }

  setKeychainGrantNeeded(principalId: string, reason: string, now = new Date()): void {
    this.prepared("INSERT INTO keychain_grants (principal_id, reason, set_at) VALUES (?,?,?) ON CONFLICT(principal_id) DO UPDATE SET reason = excluded.reason, set_at = excluded.set_at")
      .run(principalId, reason, now.toISOString());
  }

  clearKeychainGrantNeeded(principalId: string): void {
    this.prepared("DELETE FROM keychain_grants WHERE principal_id = ?").run(principalId);
  }

  keychainGrantsNeeded(): Array<{ principal_id: string; reason: string; set_at: string }> {
    return this.prepared("SELECT * FROM keychain_grants ORDER BY principal_id ASC").all()
      .map((row) => ({ principal_id: String(row.principal_id), reason: String(row.reason), set_at: String(row.set_at) }));
  }

  /** The Claude Keychain probe binary's last-known sha256, used to detect a
   * rebuild (a new binary) so every Claude principal is marked as needing a
   * fresh grant instead of the daemon silently re-probing with the new
   * binary and popping one dialog per principal per poll. */
  probeBinaryHash(): string | undefined {
    const row = this.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_binary_sha256'").get();
    return row ? String(row.value) : undefined;
  }

  setProbeBinaryHash(hash: string): void {
    this.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_binary_sha256', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(hash);
  }

  /** The most recent probe binary hash that actually proved itself: recorded
   * after a successful `headroom keychain grant` or a poll that got a real
   * vendor response through it. See syncClaudeGrantState for how this
   * exempts a first-ever sync (no probeBinaryHash yet) from being treated as
   * grant-needed when it is really the same already-trusted binary. */
  probeGrantedHash(): string | undefined {
    const row = this.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_granted_sha256'").get();
    return row ? String(row.value) : undefined;
  }

  setProbeGrantedHash(hash: string): void {
    this.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_granted_sha256', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(hash);
  }

  /** The probe's designated requirement at the last sync, which is what
   * macOS keys the Keychain ACL on -- see claude.ts's probeSigningIdentity
   * and syncClaudeGrantState. Empty (stored as "") means the probe was
   * ad-hoc signed and has no stable identity to compare against, which is
   * deliberately distinct from "never recorded". */
  probeSigningIdentity(): string | undefined {
    const row = this.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_signing_identity'").get();
    if (!row) return undefined;
    const value = String(row.value);
    return value ? value : undefined;
  }

  setProbeSigningIdentity(identity: string): void {
    this.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_signing_identity', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(identity);
  }

  /** The exact probe binary path this Headroom home has ever been granted
   * under, set once by the first successful `headroom keychain grant` (or the
   * first poll that got a real vendor response) and never changed after
   * that on its own. A machine that has both a packaged install and a repo
   * checkout (or two different global installs) can have more than one
   * `headroom-claude-probe` candidate on disk at once; without this pin, the
   * adapter's own resolution order (see claude.ts's keychainHelper) could
   * silently start using a different one than the operator actually granted,
   * which would look identical to a plain probe failure. Once pinned, every
   * probe call uses exactly this path -- see claude.ts's claudeProbe -- and
   * a resolvable-but-different candidate is reported (by doctor) rather than
   * silently substituted. */
  probePath(): string | undefined {
    const row = this.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_path'").get();
    return row ? String(row.value) : undefined;
  }

  setProbePath(path: string): void {
    this.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_path', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(path);
  }

  /**
   * Shared backoff state for a poll path that has no daemon scheduler to
   * enforce it in memory (MCP's direct, no-daemon fallback: see mcp.ts's
   * directStatus). Backed by the same on-disk daemon_state table every other
   * caller of the same database already sees, so repeated MCP tool calls
   * within a poll interval -- or across separate MCP client processes
   * sharing one HEADROOM_HOME -- share one throttle instead of each hammering
   * the vendor independently.
   */
  directPollBackoff(): { lastPollAt: number; until: number; failures: number } {
    const row = this.prepared("SELECT value FROM daemon_state WHERE key = 'mcp_direct_poll_backoff'").get();
    if (!row) return { lastPollAt: 0, until: 0, failures: 0 };
    try {
      const parsed = JSON.parse(String(row.value)) as { lastPollAt?: number; until?: number; failures?: number };
      return { lastPollAt: Number(parsed.lastPollAt) || 0, until: Number(parsed.until) || 0, failures: Number(parsed.failures) || 0 };
    } catch { return { lastPollAt: 0, until: 0, failures: 0 }; }
  }

  setDirectPollBackoff(state: { lastPollAt: number; until: number; failures: number }): void {
    this.prepared("INSERT INTO daemon_state (key, value) VALUES ('mcp_direct_poll_backoff', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(state));
  }

  spendLedgerRows(options: { since?: string; until?: string; meter?: string } = {}): SpendLedgerRow[] { return this.leaseStore.spendLedgerRows(options); }

  /**
   * The newest FRESH reading of each given meter and window from the last 7
   * days, keyed by `${meter_id}:${minutes}` (matching burnRateFor()'s own
   * key scheme) -- so a caller whose live read of that same window just came
   * back failed or stale can still show its last real number and how old it
   * is. `pace.ts`'s withLastKnown() is the pure step that attaches this to
   * an observation; this method is only the read.
   *
   * A windowless observation (`window: null`, what a Keychain grant or
   * transport failure produces -- the failure speaks for the whole meter,
   * not one window of it) is keyed `${meter_id}:none` instead, and its
   * reading is looked up across every window of that meter rather than one:
   * the tightest window (smallest minutes, i.e. the nearest reset) that
   * still has a fresh reading in range wins, and the reading carries
   * `window_minutes` so a caller knows which window it describes.
   *
   * Local pools (window kind `state`) and credit counts (kind `count`) are
   * skipped throughout: neither carries a used percent, so there is nothing
   * here for either to show. A meter and window with nothing fresh in range
   * is simply absent from the returned map -- the caller's null.
   */
  lastKnownFor(observations: Array<Pick<Observation, "meter_id" | "window">>, now = new Date()): Map<string, LastKnownReading> {
    const output = new Map<string, LastKnownReading>();
    const seen = new Set<string>();
    const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const readingFrom = (row: Row | undefined): { reading: Omit<LastKnownReading, "window_minutes">; windowMinutes: number | null } | undefined => {
      if (!row) return undefined;
      const stored = observationFromRow(row);
      if (stored.quantity?.unit !== "percent") return undefined;
      const observedMs = Date.parse(stored.observed_at);
      if (!Number.isFinite(observedMs)) return undefined;
      return {
        reading: {
          used_percent: stored.quantity.used, resets_at: stored.resets_at, observed_at: stored.observed_at,
          age_seconds: Math.max(0, Math.round((now.getTime() - observedMs) / 1000)),
        },
        windowMinutes: stored.window?.minutes ?? null,
      };
    };
    for (const observation of observations) {
      const window = observation.window;
      if (window === null) {
        const key = `${observation.meter_id}:none`;
        if (seen.has(key)) continue;
        seen.add(key);
        const row = this.prepared(`SELECT * FROM observations WHERE meter_id = ?
          AND window_json IS NOT NULL AND window_json <> 'null'
          AND json_extract(window_json, '$.kind') NOT IN ('state', 'count')
          AND freshness = 'fresh' AND fetched_at >= ?
          ORDER BY CAST(json_extract(window_json, '$.minutes') AS INTEGER) ASC, fetched_at DESC, id DESC LIMIT 1`)
          .get(observation.meter_id, since);
        const found = readingFrom(row);
        if (!found) continue;
        output.set(key, { ...found.reading, window_minutes: found.windowMinutes });
        continue;
      }
      const minutes = window.minutes;
      const kind = window.kind;
      if (!minutes || kind === "state" || kind === "count") continue;
      const key = `${observation.meter_id}:${minutes}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const match = windowSqlMatch(window);
      const row = this.prepared(`SELECT * FROM observations WHERE meter_id = ? AND ${match.sql}
        AND freshness = 'fresh' AND fetched_at >= ? ORDER BY fetched_at DESC, id DESC LIMIT 1`)
        .get(observation.meter_id, ...match.params, since);
      const found = readingFrom(row);
      if (!found) continue;
      output.set(key, found.reading);
    }
    return output;
  }
}
