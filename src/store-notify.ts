import { eventFromRow, parseJson, type Row, sameSemanticWindow, type StoreStatement, string, windowSqlMatch } from "./store-rows.js";
import type { HeadroomEvent, NotifyDelivery, Observation } from "./types.js";

export const NOTIFY_DISCOVERY_READY = "notify_discovery_ready";

export const UNDISCOVERED_EVENT = "COALESCE(json_extract(metadata_json, '$._notify_seen'), 0) = 0";

/** The durable facts notification hysteresis needs for one source outage.
 * `last_seen_at` advances only when the collector persisted another failed
 * observation for this exact store event. */
export interface SourceHealthOutage {
  event_id: string;
  meter_id: string;
  window: Observation["window"];
  created_at: string;
  last_seen_at: string;
}

export function notifyFromRow(row: Row): NotifyDelivery {
  return { id: Number(row.id), event_id: String(row.event_id), channel: String(row.channel), status: row.status as NotifyDelivery["status"], attempts: Number(row.attempts), text: String(row.text), detail: string(row.detail), created_at: String(row.created_at), updated_at: String(row.updated_at) };
}

/** What NotifyStore needs from the store that owns the database connection. */
interface NotifyStoreContext {
  daemonState(key: string): string | undefined;
  exec(sql: string): void;
  prepared(sql: string): StoreStatement;
  setDaemonState(key: string, value: string): void;
}

/** The delivery ledger, and the source outages it reports. */
export class NotifyStore {
  constructor(private readonly ctx: NotifyStoreContext) {}

  /** Bootstrap before the daemon's first poll, without credentials or network.
   * Existing events are history; new events from that first poll are eligible.
   * Repeated initialization must not consume undiscovered events. */
  initializeNotificationEvents(): void {
    if (this.ctx.daemonState(NOTIFY_DISCOVERY_READY) !== undefined) return;
    this.enqueueNotificationEvents(() => 0, true);
  }

  /** Discover inserted facts independently of vendor clocks. A private marker
   * survives deletion and VACUUM (events has no INTEGER PRIMARY KEY, so rowid
   * is not durable). Marking and ledger enqueue share one transaction. This
   * scans event metadata, like the prior timestamp-in-metadata query did.
   * The callback is synchronous; transport runs only after commit. Undefined
   * means first use, when historical backlog is intentionally skipped. */
  enqueueNotificationEvents(enqueue: (events: HeadroomEvent[] | undefined) => number, initializeOnly = false): number {
    this.ctx.exec("BEGIN IMMEDIATE");
    try {
      const initialized = this.ctx.daemonState(NOTIFY_DISCOVERY_READY) !== undefined;
      if (initializeOnly && initialized) { this.ctx.exec("COMMIT"); return 0; }
      const events = initialized ? this.ctx.prepared(`SELECT * FROM events WHERE ${UNDISCOVERED_EVENT} ORDER BY rowid`).all().map(eventFromRow) : undefined;
      const queued = enqueue(events);
      if (!Number.isFinite(queued)) throw new Error("notification enqueue callback must return a synchronous count");
      this.ctx.prepared(`UPDATE events SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$._notify_seen', 1) WHERE ${UNDISCOVERED_EVENT}`).run();
      this.ctx.setDaemonState(NOTIFY_DISCOVERY_READY, "true");
      this.ctx.exec("COMMIT");
      return queued;
    } catch (error) {
      try { this.ctx.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  /** Every persisted `source_health:` marker (notify.ts's source-health
   * hysteresis, keyed by outage event and its semantic window), for the notifier's per-poll sweep. Mirrors
   * planDowngrades()'s own daemon_state prefix scan. This is notify-layer-only
   * state: the events table remains the complete, undamped truth record of
   * every source_failed/source_recovered transition regardless of what the
   * notifier has decided to hold back so far. */
  sourceHealthPending(): Array<{ key: string; value: string }> {
    return this.ctx.prepared("SELECT key, value FROM daemon_state WHERE key LIKE 'source_health:%'").all()
      .map((row) => ({ key: String(row.key), value: String(row.value) }))
      .filter((row) => row.value !== "");
  }

  /** The failed observation that opened one source outage. A source_failed
   * event has one opening observation; later failed polls extend only its
   * `last_seen_at`, keeping this a stable outage identity. */
  sourceHealthOutage(eventId: string): SourceHealthOutage | undefined {
    const row = this.ctx.prepared(`SELECT e.id AS event_id, e.meter_id, e.created_at, e.last_seen_at, o.window_json
      FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.id = ? AND e.kind = 'source_failed'
      ORDER BY o.id ASC LIMIT 1`).get(eventId);
    if (!row || typeof row.event_id !== "string" || typeof row.meter_id !== "string" || typeof row.created_at !== "string") return undefined;
    return {
      event_id: row.event_id,
      meter_id: row.meter_id,
      window: row.window_json ? parseJson<Observation["window"]>(row.window_json, null) : null,
      created_at: row.created_at,
      last_seen_at: typeof row.last_seen_at === "string" ? row.last_seen_at : row.created_at,
    };
  }

  private sourceHealthOutageClosedBefore(outage: SourceHealthOutage, before?: string): boolean {
    const ending = before ? "AND e.created_at < ?" : "";
    if (!outage.window) {
      // This mirrors recoverWindowlessFailure(): a whole-meter outage closes
      // on the next genuine source-recovered transition, regardless of the
      // window that finally answered.
      const row = this.ctx.prepared(`SELECT 1 FROM events e WHERE e.meter_id = ? AND e.kind = 'source_recovered'
        AND e.created_at > ? ${ending} LIMIT 1`).get(outage.meter_id, outage.created_at, ...(before ? [before] : []));
      return Boolean(row);
    }
    const match = windowSqlMatch(outage.window, "o.window_json");
    const row = this.ctx.prepared(`SELECT 1 FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.meter_id = ? AND e.kind = 'source_recovered' AND e.created_at > ? ${ending}
        AND o.freshness = 'fresh' AND ${match.sql}
      LIMIT 1`).get(outage.meter_id, outage.created_at, ...(before ? [before] : []), ...match.params);
    return Boolean(row);
  }

  /** The matching source outage only while it remains open. This is scoped by
   * the failure's own semantic window: a newer fresh weekly row cannot hide
   * an open failed 5h row, and vice versa. */
  sourceHealthOpenOutage(eventId: string): SourceHealthOutage | undefined {
    const outage = this.sourceHealthOutage(eventId);
    return outage && !this.sourceHealthOutageClosedBefore(outage) ? outage : undefined;
  }

  /** Every source failure that the supplied recovery closes. This also finds
   * failures delivered before source-health state existed, so an upgraded
   * daemon can still deliver their legitimate recovery per channel. */
  sourceHealthOutagesRecoveredBy(recoveryEventId: string): SourceHealthOutage[] {
    const recovery = this.ctx.prepared(`SELECT e.meter_id, e.created_at, o.window_json
      FROM events e
      JOIN json_each(e.evidence_observation_ids) evidence
      JOIN observations o ON o.id = evidence.value
      WHERE e.id = ? AND e.kind = 'source_recovered' AND o.freshness = 'fresh'
      ORDER BY o.id DESC LIMIT 1`).get(recoveryEventId);
    if (!recovery || typeof recovery.meter_id !== "string" || typeof recovery.created_at !== "string") return [];
    const recoveryMeter = recovery.meter_id;
    const recoveryCreated = recovery.created_at;
    const window = recovery.window_json ? parseJson<Observation["window"]>(recovery.window_json, null) : null;
    const candidates = this.ctx.prepared("SELECT id FROM events WHERE meter_id = ? AND kind = 'source_failed' AND created_at < ? ORDER BY created_at ASC, id ASC")
      .all(recoveryMeter, recoveryCreated)
      .flatMap((row) => typeof row.id === "string" ? [row.id] : [])
      .map((id) => this.sourceHealthOutage(id))
      .filter((outage): outage is SourceHealthOutage => Boolean(outage))
      .filter((outage) => !outage.window || sameSemanticWindow(outage.window, window));
    return candidates.filter((outage) => !this.sourceHealthOutageClosedBefore(outage, recoveryCreated));
  }

  /**
   * A vendor reset instant is presentation data, not a reliable identity:
   * some endpoints calculate it relative to each read. Keep one canonical,
   * minute-granular instant for the active meter/window in durable daemon
   * state. A nearby report is the same window; a report more than five
   * minutes away starts the next one.
   */
  windowKey(meterId: string, windowMinutes: number | null | undefined, resetsAt: string | null | undefined): string {
    const minutes = windowMinutes ?? 0;
    if (!resetsAt || !Number.isFinite(Date.parse(resetsAt))) return `${meterId}:${minutes}:unknown`;
    const stateKey = `window_key:${meterId}:${minutes}`;
    const reported = Math.floor(Date.parse(resetsAt) / 60_000) * 60_000;
    const prior = this.ctx.daemonState(stateKey);
    const priorAt = prior ? Date.parse(prior) : Number.NaN;
    const canonical = Number.isFinite(priorAt) && Math.abs(reported - priorAt) <= 5 * 60_000
      ? priorAt : reported;
    const iso = new Date(canonical).toISOString();
    if (iso !== prior) this.ctx.setDaemonState(stateKey, iso);
    return `${meterId}:${minutes}:${iso}`;
  }

  /**
   * Notification delivery ledger (src/notify.ts). One row per event per
   * channel, so an event that was already delivered is never delivered twice
   * however often the daemon re-reads it: the (event_id, channel) uniqueness
   * constraint, not the caller, is what makes that true.
   */
  notifyEnqueue(eventId: string, channel: string, text: string, at: string): void {
    this.ctx.prepared("INSERT OR IGNORE INTO notify_ledger (event_id,channel,status,attempts,text,detail,created_at,updated_at) VALUES (?,?,'pending',0,?,NULL,?,?)")
      .run(eventId, channel, text, at, at);
  }

  /** A visible audit row for a notification that the delivery safety net
   * deliberately held back. */
  notifySuppress(eventId: string, channel: string, text: string, detail: string, at: string): void {
    this.ctx.prepared("INSERT OR IGNORE INTO notify_ledger (event_id,channel,status,attempts,text,detail,created_at,updated_at) VALUES (?,?,'suppressed',0,?,?,?,?)")
      .run(eventId, channel, text, detail, at, at);
  }

  /** The payload contains the stable semantic delivery identity. Keeping this
   * lookup in the store makes the six-hour guard independent of event IDs. */
  notifySentSince(channel: string, deliveryIdentity: string, since: string): boolean {
    const rows = this.ctx.prepared("SELECT text FROM notify_ledger WHERE channel = ? AND status = 'sent' AND updated_at >= ?").all(channel, since);
    return rows.some((row) => {
      try { return (JSON.parse(String(row.text)) as { delivery_identity?: unknown }).delivery_identity === deliveryIdentity; }
      catch { return false; }
    });
  }

  /** The latest delivered rendered message for exactly one meter/window.
   * Payload fields are intentionally inspected here instead of adding another
   * schema column, so older ledgers stay readable during upgrades. */
  notifyLastSentForWindow(channel: string, meter: string, windowKey: string): NotifyDelivery | undefined {
    const rows = this.ctx.prepared("SELECT * FROM notify_ledger WHERE channel = ? AND status = 'sent' ORDER BY updated_at DESC, id DESC").all(channel);
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row.text)) as { meter?: unknown; window_key?: unknown };
        if (payload.meter === meter && payload.window_key === windowKey) return notifyFromRow(row);
      } catch { /* Legacy plain-text rows have no window scope. */ }
    }
    return undefined;
  }

  /** Lookup for a deterministic notification identity. Projection delivery
   * uses this ledger state to allow one plain alert and one escalation. */
  notifyDelivery(eventId: string, channel: string): NotifyDelivery | undefined {
    const row = this.ctx.prepared("SELECT * FROM notify_ledger WHERE event_id = ? AND channel = ?").get(eventId, channel);
    return row ? notifyFromRow(row) : undefined;
  }

  /** Queued rows for one channel, oldest first: a single new event, or every
   * event a quiet-hours window held back, which the caller sends as one
   * batched message. */
  notifyPending(channel: string, maxAttempts = 3, limit = 100): NotifyDelivery[] {
    return this.ctx.prepared("SELECT * FROM notify_ledger WHERE channel = ? AND status = 'pending' AND attempts < ? ORDER BY created_at ASC, id ASC LIMIT ?")
      .all(channel, maxAttempts, limit).map(notifyFromRow);
  }

  notifyDelivered(ids: number[], at: string): void {
    if (!ids.length) return;
    this.ctx.prepared(`UPDATE notify_ledger SET status = 'sent', detail = NULL, updated_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(at, ...ids);
  }

  /** One failed attempt for each row: the attempt counter carries the retry
   * budget, and a row that exhausts it stops being pending so the next poll
   * does not pick it up again. */
  notifyAttemptFailed(ids: number[], detail: string, at: string, maxAttempts = 3): void {
    if (!ids.length) return;
    const placeholders = ids.map(() => "?").join(",");
    this.ctx.prepared(`UPDATE notify_ledger SET attempts = attempts + 1, detail = ?, updated_at = ?,
      status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE status END WHERE id IN (${placeholders})`).run(detail, at, maxAttempts, ...ids);
  }

  notifyLedger(limit = 20): NotifyDelivery[] {
    return this.ctx.prepared("SELECT * FROM notify_ledger ORDER BY updated_at DESC, id DESC LIMIT ?").all(limit).map(notifyFromRow);
  }
}
