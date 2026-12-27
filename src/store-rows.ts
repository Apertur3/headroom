import { redact } from "./security.js";
import type { EventKind, HeadroomEvent, Observation, StoredObservation } from "./types.js";

/** Applies redact() to every string leaf of a value, so a metadata object
 * carrying a leaked secret in one of its string fields is scrubbed the same
 * way a plain error string would be. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactDeep(item)]));
  return value;
}

export type Row = Record<string, unknown>;

export function string(value: unknown): string | null { return typeof value === "string" ? value : null; }

export function json(value: unknown): string | null { return value === undefined ? null : JSON.stringify(value); }

export function parseJson<T>(value: unknown, fallback: T): T { try { return typeof value === "string" ? JSON.parse(value) as T : fallback; } catch { return fallback; } }

/** Folds the legacy `<principal>:<principal>:<meter>` id an earlier engine
 * emitted into the canonical `<principal>:<meter>`. */
export function canonicalMeterId(principal: string, meterId: string): string {
  const doubled = `${principal}:${principal}:`;
  return meterId.startsWith(doubled) ? meterId.slice(principal.length + 1) : meterId;
}

export function canonicalWindow(window: Observation["window"] | undefined | null): Observation["window"] | null {
  if (!window) return null;
  return {
    kind: window.kind,
    minutes: window.minutes ?? null,
    enforcement: window.enforcement,
  };
}

export function canonicalWindowJson(window: Observation["window"] | undefined | null): string | null {
  const canonical = canonicalWindow(window);
  return canonical ? JSON.stringify(canonical) : null;
}

export function sameSemanticWindow(
  a: Observation["window"] | undefined | null,
  b: Observation["window"] | undefined | null
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && (a.minutes ?? null) === (b.minutes ?? null) && a.enforcement === b.enforcement;
}

export function windowSqlMatch(
  window: Observation["window"] | undefined | null,
  column = "window_json"
): { sql: string; params: unknown[] } {
  if (!window) {
    return {
      sql: `(${column} IS NULL OR ${column} = 'null')`,
      params: [],
    };
  }
  return {
    sql: `(${column} IS NOT NULL AND ${column} <> 'null' AND json_extract(${column}, '$.kind') = ? AND CAST(json_extract(${column}, '$.minutes') AS INTEGER) IS ? AND json_extract(${column}, '$.enforcement') = ?)`,
    params: [window.kind, window.minutes ?? null, window.enforcement],
  };
}

export function observationFromRow(row: Row): StoredObservation {
  const quantity = row.quantity_json ? parseJson<Observation["quantity"]>(row.quantity_json, null) : null;
  const rawWindow = row.window_json ? parseJson<Observation["window"]>(row.window_json, null) : null;
  const window = canonicalWindow(rawWindow);
  return {
    id: Number(row.id), principal_id: String(row.principal_id), meter_id: String(row.meter_id), window, quantity,
    resets_at: string(row.resets_at), observed_at: String(row.observed_at), fetched_at: String(row.fetched_at),
    source: String(row.source), truth: row.truth as Observation["truth"], freshness: row.freshness as Observation["freshness"],
    confidence: Number(row.confidence), adapter_version: String(row.adapter_version), upstream_schema_version: String(row.upstream_schema_version),
    reason: string(row.reason), metadata: parseJson<Observation["metadata"]>(row.metadata_json, undefined),
  };
}

export function eventFromRow(row: Row): HeadroomEvent {
  const metadata = row.metadata_json ? parseJson<(HeadroomEvent["metadata"] & { _notify_seen?: number }) | undefined>(row.metadata_json, undefined) : undefined;
  if (metadata) delete metadata._notify_seen;
  return { id: String(row.id), kind: row.kind as EventKind, origin: row.origin as HeadroomEvent["origin"], confidence: Number(row.confidence), evidence_observation_ids: parseJson<number[]>(row.evidence_observation_ids, []), created_at: String(row.created_at), corrected_by: string(row.corrected_by), meter_id: string(row.meter_id), principal_id: string(row.principal_id), reason: string(row.reason), last_seen_at: string(row.last_seen_at), metadata: metadata && Object.keys(metadata).length ? metadata : undefined };
}

/** A prepared statement, as the parts of the store use it. */
export interface StoreStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Row | undefined;
  all(...params: unknown[]): Row[];
}
