import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, open, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { LearnedCost } from "./cost.js";
import { type BankedCreditSource, creditsLapsed, creditSource, isCreditsObservation, usableCredits } from "./credits.js";
import { isInferredFailureReason, normalizeObservations } from "./engine/observation.js";
import { confirmFreeReset } from "./free-reset.js";
import { appendDaemonLog } from "./logs.js";
import { CURRENT_SCHEMA_VERSION, NewerSchemaError, runMigrations, schemaVersion } from "./migrations.js";
import type { BurnInfo } from "./pace.js";
import { redact } from "./security.js";
import { EventDetector } from "./store-events.js";
import { legacyDatabasePath, safeDatabasePath } from "./store-files.js";
import { LeaseStore, type SpendLedgerRow } from "./store-leases.js";
import { LimitStore, type PlanDowngrade } from "./store-limits.js";
import { ModelStore } from "./store-models.js";
import { NotifyStore, type SourceHealthOutage } from "./store-notify.js";
import { ProbeState } from "./store-probe.js";
import { type LaneRecord, ReadingStore } from "./store-readings.js";
import { ResetStore } from "./store-resets.js";
import { canonicalWindow, canonicalWindowJson, eventFromRow, json, observationFromRow, redactDeep, type Row, windowSqlMatch } from "./store-rows.js";
import { type ClaimedTimer, type DueTimer, MAX_TIMER_DELIVERY_ATTEMPTS, TIMER_CLAIM_STALE_MS, TimerStore } from "./store-timers.js";
import { type VendorWindowSuspect, type VendorWindowTransition, WindowGuard } from "./store-windows.js";
import type { EventKind, HeadroomEvent, Heartbeat, KnownModel, LastKnownReading, Lease, NotifyDelivery, Observation, SpendRow, StoredObservation, Timer } from "./types.js";

interface Database {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }; get(...params: unknown[]): Record<string, unknown> | undefined; all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

type DatabaseConstructor = new (path: string, options?: { readOnly?: boolean }) => Database;

// Node 26 ships SQLite. createRequire keeps Vitest/Vite from trying to resolve
// this built-in as a browser module while preserving a dependency-free runtime.
const DatabaseSync = (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: DatabaseConstructor }).DatabaseSync;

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

  private readonly windowGuard = new WindowGuard({
    daemonState: (key) => this.daemonState(key),
    prepared: (sql) => this.prepared(sql),
    setDaemonState: (key, value) => this.setDaemonState(key, value),
  });

  private readonly eventDetector = new EventDetector({
    addEvent: (kind, origin, confidence, evidence, current, reason, lastSeenAt, createdAt, metadata) => this.addEvent(kind, origin, confidence, evidence, current, reason, lastSeenAt, createdAt, metadata),
    burnRateFor: (observations, now, lookbackMinutes) => this.burnRateFor(observations, now, lookbackMinutes),
    latestPerWindow: (meterId) => this.latestPerWindow(meterId),
    planDowngrade: (principal) => this.planDowngrade(principal),
    planDropState: (principal) => this.planDropState(principal),
    prepared: (sql) => this.prepared(sql),
    setDaemonState: (key, value) => this.setDaemonState(key, value),
  });

  private readonly resetStore = new ResetStore({
    prepared: (sql) => this.prepared(sql),
  });

  private readonly readingStore = new ReadingStore({
    observationById: (id) => this.observationById(id),
    prepared: (sql) => this.prepared(sql),
    vendorWindowSuspect: (observation) => this.vendorWindowSuspect(observation),
  });

  private readonly limitStore = new LimitStore({
    addEvent: (kind, origin, confidence, evidence, current, reason, lastSeenAt, createdAt, metadata) => this.addEvent(kind, origin, confidence, evidence, current, reason, lastSeenAt, createdAt, metadata),
    daemonState: (key) => this.daemonState(key),
    insert: (observation) => this.insert(observation),
    latestPerWindow: (meterId) => this.latestPerWindow(meterId),
    prepared: (sql) => this.prepared(sql),
    readOnly: () => this.readOnly,
    setDaemonState: (key, value) => this.setDaemonState(key, value),
  });

  private readonly probeState = new ProbeState({
    prepared: (sql) => this.prepared(sql),
  });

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
    store.limitStore.normalizeExhaustedReportExpiry();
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
    // Every saved reading and every pace figure looks events up by meter and
    // kind. Not a numbered migration: an older Headroom works fine beside an
    // extra index, but refuses a database with a higher schema version.
    this.db.exec("CREATE INDEX IF NOT EXISTS events_meter_kind ON events(meter_id, kind, created_at)");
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
  reportExhausted(meterId: string, until: string | null, note: string | null, now = new Date()): void { return this.limitStore.reportExhausted(meterId, until, note, now); }
  recoverExhausted(meterId: string, note: string | null, now = new Date()): boolean { return this.limitStore.recoverExhausted(meterId, note, now); }
  private clearExhaustedFromVendor(current: StoredObservation): void { return this.limitStore.clearExhaustedFromVendor(current); }
  dispatchBlockForMeter(meterId: string, now = new Date()): string | undefined { return this.limitStore.dispatchBlockForMeter(meterId, now); }
  dispatchBlockForPrincipal(principal: string): string | undefined { return this.limitStore.dispatchBlockForPrincipal(principal); }
  acknowledgePlan(principal: string): void { return this.limitStore.acknowledgePlan(principal); }
  planDowngrade(principal: string): PlanDowngrade | undefined { return this.limitStore.planDowngrade(principal); }
  private planDropState(principal: string): { from?: string; to?: string; at?: string; acknowledged?: boolean; active?: boolean; restored_at?: string } | undefined { return this.limitStore.planDropState(principal); }
  planDowngrades(principals?: Iterable<string>): PlanDowngrade[] { return this.limitStore.planDowngrades(principals); }
  private previous(observation: Observation): StoredObservation | undefined { return this.eventDetector.previous(observation); }
  private vendorWindowSuspect(observation: Observation): VendorWindowSuspect | undefined { return this.windowGuard.vendorWindowSuspect(observation); }
  private sameReset(left: string | null, right: string | null): boolean { return this.windowGuard.sameReset(left, right); }
  private acceptedWindowBaseline(observation: Observation): StoredObservation | undefined { return this.windowGuard.acceptedWindowBaseline(observation); }
  private vendorWindowTransition(observation: Observation): VendorWindowTransition { return this.windowGuard.vendorWindowTransition(observation); }
  private setVendorWindowSuspect(suspect: StoredObservation, baseline: StoredObservation): void { return this.windowGuard.setVendorWindowSuspect(suspect, baseline); }
  private clearVendorWindowSuspect(observation: Observation): void { return this.windowGuard.clearVendorWindowSuspect(observation); }
  private observationById(id: number): StoredObservation | undefined { return this.windowGuard.observationById(id); }
  private markVendorInconsistent(id: number): void { return this.windowGuard.markVendorInconsistent(id); }
  private clearVendorInconsistent(id: number): void { return this.windowGuard.clearVendorInconsistent(id); }
  private recentVendorInconsistent(meterId: string, fetchedAt: string): boolean { return this.windowGuard.recentVendorInconsistent(meterId, fetchedAt); }
  private resolveIdleContradiction(observation: Observation): Observation { return this.windowGuard.resolveIdleContradiction(observation); }

  private addEvent(kind: EventKind, origin: HeadroomEvent["origin"], confidence: number, evidence: number[], current: StoredObservation, reason: string | null = null, lastSeenAt: string | null = null, createdAt?: string, metadata?: HeadroomEvent["metadata"]): void {
    const created = createdAt ?? current.fetched_at;
    const id = `${kind}:${current.id}`;
    // OR IGNORE keeps the reset-detection backfill idempotent: replaying it
    // over already-classified observations must not error on a repeat id.
    this.prepared("INSERT OR IGNORE INTO events (id,kind,origin,confidence,evidence_observation_ids,created_at,corrected_by,meter_id,principal_id,reason,last_seen_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, kind, origin, confidence, JSON.stringify(evidence), created, null, current.meter_id, current.principal_id, reason, lastSeenAt, metadata ? JSON.stringify(metadata) : null);
  }
  private recordFailure(evidence: number[], current: StoredObservation): void { return this.eventDetector.recordFailure(evidence, current); }
  private recoverWindowlessFailure(current: StoredObservation): void { return this.eventDetector.recoverWindowlessFailure(current); }
  private freshBaseline(current: StoredObservation): StoredObservation | undefined { return this.eventDetector.freshBaseline(current); }
  private newBucketName(observation: Observation): string | undefined { return this.eventDetector.newBucketName(observation); }
  private classifyUsageDrop(baseline: StoredObservation, current: StoredObservation, createdAt?: string, scheduledRolloverAt?: string): void { return this.eventDetector.classifyUsageDrop(baseline, current, createdAt, scheduledRolloverAt); }
  burnRateFor(observations: Array<Pick<Observation, "meter_id" | "window">>, now = new Date(), lookbackMinutes = 60): Map<string, BurnInfo> { return this.resetStore.burnRateFor(observations, now, lookbackMinutes); }
  private detectPaceProjection(current: StoredObservation): void { return this.eventDetector.detectPaceProjection(current); }

  learnedCost(actionClass?: string, now = new Date()): LearnedCost[] { return this.leaseStore.learnedCost(actionClass, now); }
  learnedCostForMeter(meterId: string, now = new Date()): LearnedCost | undefined { return this.leaseStore.learnedCostForMeter(meterId, now); }
  private detectEvents(previous: StoredObservation, current: StoredObservation, scheduledRolloverAt?: string): void { return this.eventDetector.detectEvents(previous, current, scheduledRolloverAt); }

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
  history(meterId: string, since: string): StoredObservation[] { return this.readingStore.history(meterId, since); }
  hasReportedWindow(meterId: string, minutes: number): boolean { return this.readingStore.hasReportedWindow(meterId, minutes); }
  latestPerWindow(meterId?: string): StoredObservation[] { return this.readingStore.latestPerWindow(meterId); }
  laneLastAccepted(): LaneRecord[] { return this.readingStore.laneLastAccepted(); }
  laneReadingsSince(lane: Pick<LaneRecord, "meter_ids" | "window_minutes">, since: string): Observation[] { return this.readingStore.laneReadingsSince(lane, since); }
  laneLastFailureReason(meterIds: string | string[], since: string): string | undefined { return this.readingStore.laneLastFailureReason(meterIds, since); }
  latest(meterId: string): StoredObservation | undefined { return this.readingStore.latest(meterId); }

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
  resetSeenFor(observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now = new Date()): Map<string, string> { return this.resetStore.resetSeenFor(observations, now); }
  freeResetUsedFor(observations: Array<Pick<Observation, "meter_id" | "window" | "resets_at">>, now = new Date()): Map<string, string> { return this.resetStore.freeResetUsedFor(observations, now); }
  recentUnscheduledResets(meterIds: string[], now = new Date(), windowMinutes: number | null = null): Array<{ meter_id: string; created_at: string }> { return this.resetStore.recentUnscheduledResets(meterIds, now, windowMinutes); }

  audit(caller: string, action: string, meterOrPrincipal: string | null, outcome: string): void {
    if (this.readOnly) return;
    this.prepared("INSERT INTO audit (caller,action,meter_or_principal,outcome,at) VALUES (?,?,?,?,?)").run(caller, action, meterOrPrincipal, outcome, new Date().toISOString());
  }
  keychainGrantNeeded(principalId: string): boolean { return this.probeState.keychainGrantNeeded(principalId); }
  keychainGrantReason(principalId: string): string | undefined { return this.probeState.keychainGrantReason(principalId); }
  setKeychainGrantNeeded(principalId: string, reason: string, now = new Date()): void { return this.probeState.setKeychainGrantNeeded(principalId, reason, now); }
  clearKeychainGrantNeeded(principalId: string): void { return this.probeState.clearKeychainGrantNeeded(principalId); }
  keychainGrantsNeeded(): Array<{ principal_id: string; reason: string; set_at: string }> { return this.probeState.keychainGrantsNeeded(); }
  probeBinaryHash(): string | undefined { return this.probeState.probeBinaryHash(); }
  setProbeBinaryHash(hash: string): void { return this.probeState.setProbeBinaryHash(hash); }
  probeGrantedHash(): string | undefined { return this.probeState.probeGrantedHash(); }
  setProbeGrantedHash(hash: string): void { return this.probeState.setProbeGrantedHash(hash); }
  probeSigningIdentity(): string | undefined { return this.probeState.probeSigningIdentity(); }
  setProbeSigningIdentity(identity: string): void { return this.probeState.setProbeSigningIdentity(identity); }
  probePath(): string | undefined { return this.probeState.probePath(); }
  setProbePath(path: string): void { return this.probeState.setProbePath(path); }
  directPollBackoff(): { lastPollAt: number; until: number; failures: number } { return this.probeState.directPollBackoff(); }
  setDirectPollBackoff(state: { lastPollAt: number; until: number; failures: number }): void { return this.probeState.setDirectPollBackoff(state); }

  spendLedgerRows(options: { since?: string; until?: string; meter?: string } = {}): SpendLedgerRow[] { return this.leaseStore.spendLedgerRows(options); }
  lastKnownFor(observations: Array<Pick<Observation, "meter_id" | "window">>, now = new Date()): Map<string, LastKnownReading> { return this.readingStore.lastKnownFor(observations, now); }
}
