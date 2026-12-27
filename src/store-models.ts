import { type Row, type StoreStatement, string } from "./store-rows.js";
import type { HeadroomEvent, KnownModel, StoredObservation } from "./types.js";

/** Complete catalog reads required before an absent model is retired. */
export const MODEL_RETIREMENT_READS = 3;

export function knownModelFromRow(row: Row): KnownModel {
  return { principal_id: String(row.principal_id), vendor: String(row.vendor), model_id: String(row.model_id), model_name: string(row.model_name), first_seen_at: String(row.first_seen_at), last_seen_at: String(row.last_seen_at), retired_at: string(row.retired_at) };
}

/** What ModelStore needs from the store that owns the database connection. */
interface ModelStoreContext {
  daemonState(key: string): string | undefined;
  exec(sql: string): void;
  latestPerWindow(meterId?: string): StoredObservation[];
  prepared(sql: string): StoreStatement;
  setDaemonState(key: string, value: string): void;
}

/** Which models each account has been seen to offer. */
export class ModelStore {
  constructor(private readonly ctx: ModelStoreContext) {}

  /** The catalog never reports a model-to-meter mapping, so this remains a
   * deliberately conservative hint: only a current, fresh, official meter
   * can establish a dedicated bucket. A current generic meter supports the
   * usual shared-pool explanation; no current evidence remains unknown. */
  private modelMeterScope(principalId: string, modelId: string): "dedicated" | "shared" | "unknown" {
    const generic = new Set(["main", "spark", "credits", "capacity", "all", "gemini", "claude-gpt", "state"]);
    const buckets = this.ctx.latestPerWindow()
      .filter((observation) => observation.principal_id === principalId && observation.freshness === "fresh" && observation.truth === "official" && !observation.metadata?.vendor_window_held && !observation.metadata?.vendor_inconsistent)
      .map((observation) => observation.meter_id.split(":").slice(1).join(":").toLowerCase());
    const slug = modelId.toLowerCase();
    if (buckets.some((bucket) => bucket.length > 2 && !generic.has(bucket) && (slug.includes(bucket) || bucket.includes(slug)))) return "dedicated";
    if (buckets.some((bucket) => generic.has(bucket))) return "shared";
    return "unknown";
  }

  /** Writes one `model_available`/`model_retired` event directly (not
   * through `addEvent`, which requires a `StoredObservation` for its
   * `meter_id`/`fetched_at` -- a model-catalog fact has neither). The
   * deterministic id (`kind:principal:modelId`) makes this idempotent under
   * `INSERT OR IGNORE`, the same guarantee `addEvent` gives its own
   * observation-keyed ids. */
  private addModelEvent(kind: "model_available" | "model_retired", vendor: string, principalId: string, modelId: string, modelName: string | null, at: string): void {
    const metadata: NonNullable<HeadroomEvent["metadata"]> = { model_id: modelId, model_name: modelName, vendor };
    if (kind === "model_available") {
      const scope = this.modelMeterScope(principalId, modelId);
      if (scope === "dedicated") metadata.shares_pool = false;
      else if (scope === "shared") metadata.shares_pool = true;
    }
    this.ctx.prepared("INSERT OR IGNORE INTO events (id,kind,origin,confidence,evidence_observation_ids,created_at,corrected_by,meter_id,principal_id,reason,last_seen_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(`${kind}:${principalId}:${modelId}`, kind, "vendor_reported", 1, "[]", at, null, null, principalId, modelId, null, JSON.stringify(metadata));
  }

  /**
   * Folds one vendor model-catalog read into `known_models` and emits
   * `model_available`/`model_retired` events for what changed. The first
   * ever call for a principal (tracked by a durable marker, not row count)
   * seeds every id silently -- no events -- so turning this feature on never
   * produces a burst of "new model" notifications for models the operator
   * has already been using for months. Every later call diffs against that
   * seed: an id with no row yet is genuinely new (`first_seen_at` = now, one
   * `model_available` event); an id previously marked `retired_at` reappears
   * without a fresh event (the vendor listing it again is not, by itself, as
   * newsworthy as the very first sighting, and it keeps its original
   * `first_seen_at`); an id absent from three consecutive complete reads is
   * marked `retired_at` = now with one `model_retired` event (excluded from every default notify
   * preset -- see notify.ts's `PRESET_EVENTS`).
   */
  recordModelCatalog(principalId: string, vendor: string, models: readonly { id: string; name?: string | null }[], now = new Date(), options: { retireMissing?: boolean; fetchedAt?: string } = {}): { seeded: boolean; added: string[]; retired: string[] } {
    this.ctx.exec("BEGIN IMMEDIATE");
    try {
      const readKey = `model_catalog_read:${vendor}:${principalId}`;
      const previous = this.ctx.daemonState(readKey);
      if (options.fetchedAt && previous && Date.parse(previous) >= Date.parse(options.fetchedAt)) {
        this.ctx.exec("COMMIT");
        return { seeded: false, added: [], retired: [] };
      }
      const result = this.foldModelCatalog(principalId, vendor, models, now, options.retireMissing !== false);
      if (options.fetchedAt) this.ctx.setDaemonState(readKey, options.fetchedAt);
      this.ctx.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.ctx.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  /** Shared fold within the caller's write transaction. */
  private foldModelCatalog(principalId: string, vendor: string, models: readonly { id: string; name?: string | null }[], now: Date, retireMissing = true): { seeded: boolean; added: string[]; retired: string[] } {
    const at = now.toISOString();
    const initializedKey = `model_catalog_initialized:${principalId}`;
    const existingRows = this.ctx.prepared("SELECT * FROM known_models WHERE principal_id = ?").all(principalId).map(knownModelFromRow);
    const seeded = this.ctx.daemonState(initializedKey) === undefined;
    const existingById = new Map(existingRows.map((row) => [row.model_id, row]));
    const seenIds = new Set<string>();
    const unique = models.filter((model) => {
      if (seenIds.has(model.id)) return false;
      seenIds.add(model.id);
      return true;
    });
    const added: string[] = [];
    for (const model of unique) {
      const existing = existingById.get(model.id);
      if (!existing) {
        this.ctx.prepared("INSERT INTO known_models (principal_id, vendor, model_id, model_name, first_seen_at, last_seen_at, retired_at) VALUES (?,?,?,?,?,?,NULL)")
          .run(principalId, vendor, model.id, model.name ?? null, at, at);
        if (!seeded) {
          added.push(model.id);
          this.addModelEvent("model_available", vendor, principalId, model.id, model.name ?? null, at);
        }
        continue;
      }
      if (retireMissing) this.ctx.setDaemonState(`model_missing:${principalId}:${model.id}`, "0");
      this.ctx.prepared("UPDATE known_models SET last_seen_at = ?, retired_at = CASE WHEN ? THEN NULL ELSE retired_at END, model_name = COALESCE(?, model_name), vendor = ? WHERE principal_id = ? AND model_id = ?")
        .run(at, Number(retireMissing), model.name ?? null, vendor, principalId, model.id);
    }
    const retired: string[] = [];
    if (!seeded) for (const row of existingRows) {
      if (seenIds.has(row.model_id) || row.retired_at) continue;
      if (!retireMissing) continue;
      const key = `model_missing:${principalId}:${row.model_id}`;
      const misses = Number(this.ctx.daemonState(key) ?? 0) + 1;
      this.ctx.setDaemonState(key, String(misses));
      if (misses < MODEL_RETIREMENT_READS) continue;
      this.ctx.prepared("UPDATE known_models SET retired_at = ? WHERE principal_id = ? AND model_id = ?").run(at, principalId, row.model_id);
      retired.push(row.model_id);
      this.addModelEvent("model_retired", vendor, principalId, row.model_id, row.model_name, at);
    }
    // This must share the transaction with rows and events. In particular,
    // an authoritative initial empty catalog is still an initialized check.
    this.ctx.setDaemonState(initializedKey, at);
    return { seeded, added, retired };
  }

  /** Every model id Headroom has ever seen in a vendor's own catalog, newest
   * first_seen last. A retired id is kept (never deleted), so `headroom
   * models` can still show when a model disappeared. */
  knownModels(principalId?: string): KnownModel[] {
    const rows = principalId
      ? this.ctx.prepared("SELECT * FROM known_models WHERE principal_id = ? ORDER BY first_seen_at ASC, model_id ASC").all(principalId)
      : this.ctx.prepared("SELECT * FROM known_models ORDER BY principal_id ASC, first_seen_at ASC, model_id ASC").all();
    return rows.map(knownModelFromRow);
  }
}
