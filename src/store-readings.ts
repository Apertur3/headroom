import { WINDOW_CLASS, WINDOW_DURATION } from "./migrations.js";
import { isAcceptedLaneReading } from "./policy.js";
import { canonicalMeterId, observationFromRow, type Row, type StoreStatement, windowSqlMatch } from "./store-rows.js";
import type { VendorWindowSuspect } from "./store-windows.js";
import type { LastKnownReading, Observation, StoredObservation } from "./types.js";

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

/** What ReadingStore needs from the store that owns the database connection. */
interface ReadingStoreContext {
  observationById(id: number): StoredObservation | undefined;
  prepared(sql: string): StoreStatement;
  vendorWindowSuspect(observation: Observation): VendorWindowSuspect | undefined;
}

/** Which stored reading speaks for each window right now, and what came before it. */
export class ReadingStore {
  constructor(private readonly ctx: ReadingStoreContext) {}

  private latestCache?: { key: string; at: number; rows: StoredObservation[] };

  history(meterId: string, since: string): StoredObservation[] {
    return this.ctx.prepared("SELECT * FROM observations WHERE meter_id = ? AND fetched_at >= ? ORDER BY fetched_at ASC, id ASC").all(meterId, since).map(observationFromRow);
  }

  /** Whether this meter has ever reported a window at least `minutes` long.
   * latestPerWindow() has no row for a window a newer windowless failure replaced, so a caller
   * that must fail closed on a missing window uses this to tell "failed
   * right now" apart from "this meter has no such window". */
  hasReportedWindow(meterId: string, minutes: number): boolean {
    return this.ctx.prepared("SELECT 1 FROM observations WHERE meter_id = ? AND CAST(json_extract(window_json, '$.minutes') AS INTEGER) >= ? LIMIT 1")
      .get(meterId, minutes) !== undefined;
  }

  /** One reading per meter and duration (fixed and rolling share a slot).
   * Fetch time wins over insertion order. A vendor-confirmed not_enforced
   * replaces old usage just like fresh, while stale replays cannot. */
  latestPerWindow(meterId?: string): StoredObservation[] {
    // Invalidate on local or external writes, and after 30 s for clock-dependent rules.
    const key = meterId === undefined ? JSON.stringify([this.ctx.prepared("SELECT total_changes()").get(), this.ctx.prepared("PRAGMA data_version").get()]) : undefined;
    if (key && this.latestCache?.key === key && Date.now() - this.latestCache.at < 30_000) return structuredClone(this.latestCache.rows);
    // Seek the next distinct meter and duration, skipping the history between keys.
    // Only three rows can win: the newest manual (older ones are superseded),
    // newest fresh/not_enforced vendor or paste, and newest fallback (including
    // a failure, which can gain priority only when newest overall).
    const filter = meterId === undefined
      ? "SELECT MIN(meter_id) FROM observations UNION ALL SELECT (SELECT MIN(meter_id) FROM observations WHERE meter_id > m) FROM meters WHERE m IS NOT NULL"
      : "SELECT ?";
    const eligible = "COALESCE(json_extract(metadata_json, '$.exhausted_ignored'), 0) = 0";
    const rows = this.ctx.prepared(`WITH RECURSIVE meters(m) AS (${filter}),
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
        const state = this.ctx.vendorWindowSuspect(current);
        if (!state || state.suspect_id !== current.id) return current;
        const earlier = this.ctx.observationById(state.baseline_id);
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
    const groups = this.ctx.prepared(`WITH RECURSIVE lanes AS (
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
    for (const row of this.ctx.prepared(`SELECT principal_id, meter_id, CAST(json_extract(window_json, '$.minutes') AS INTEGER) AS window_minutes, fetched_at AS at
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
    const statement = this.ctx.prepared(`SELECT * FROM observations WHERE meter_id IN (${placeholders}) AND (freshness IN ('fresh', 'not_enforced') OR (freshness = 'failed' AND metadata_json LIKE '%blocked_by_weekly%')) AND source NOT IN ('manual', 'paste')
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
    return (this.ctx.prepared(`SELECT * FROM observations WHERE meter_id IN (${placeholders}) AND fetched_at >= ? AND source NOT IN ('manual', 'paste')
      AND (window_json IS NULL OR json_extract(window_json, '$.minutes') IS NULL OR CAST(json_extract(window_json, '$.minutes') AS INTEGER) = ?) ORDER BY fetched_at DESC, id DESC`).all(...lane.meter_ids, since, lane.window_minutes) as Row[]).map(observationFromRow);
  }

  /** The reason on the newest failed poll of this lane's meter after `since`, if any. */
  laneLastFailureReason(meterIds: string | string[], since: string): string | undefined {
    const ids = Array.isArray(meterIds) ? meterIds : [meterIds];
    const row = this.ctx.prepared(`SELECT reason FROM observations WHERE meter_id IN (${ids.map(() => "?").join(",")}) AND freshness = 'failed' AND fetched_at > ? ORDER BY fetched_at DESC, id DESC LIMIT 1`).get(...ids, since) as { reason?: string | null } | undefined;
    return row?.reason ?? undefined;
  }

  /** Compatibility helper for callers that explicitly need one newest row. */
  latest(meterId: string): StoredObservation | undefined {
    const row = this.ctx.prepared("SELECT * FROM observations WHERE meter_id = ? ORDER BY fetched_at DESC, id DESC LIMIT 1").get(meterId);
    return row ? observationFromRow(row) : undefined;
  }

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
        const row = this.ctx.prepared(`SELECT * FROM observations WHERE meter_id = ?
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
      const row = this.ctx.prepared(`SELECT * FROM observations WHERE meter_id = ? AND ${match.sql}
        AND freshness = 'fresh' AND fetched_at >= ? ORDER BY fetched_at DESC, id DESC LIMIT 1`)
        .get(observation.meter_id, ...match.params, since);
      const found = readingFrom(row);
      if (!found) continue;
      output.set(key, found.reading);
    }
    return output;
  }
}
