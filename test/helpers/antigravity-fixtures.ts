/**
 * Loads `observe --record` files from test/fixtures/antigravity/ and turns one
 * recorded quota summary into the payload the lane classifier receives.
 * engine/Tests/HeadroomEngineTests/AntigravityLaneFactsTests.swift reads the
 * same recorded files.
 */
import { readFile } from "node:fs/promises";
import type { AntigravityMeter, AntigravityPayload } from "../../src/antigravity-lanes.js";

export interface RecordBucket {
  bucket_id: string; group: string; name: string; disabled: boolean;
  remaining_fraction: number | null; usage_known: boolean; reset_time: string | null; reset_description: string | null;
}
export interface RecordModel { label: string; model_id: string; remaining_fraction: number | null; reset_time: string | null }
export interface RecordPrincipal {
  principal: string; vendor: string; payload_kind: string; source: "local" | "remote" | null; account: string;
  buckets: RecordBucket[]; model_quotas: RecordModel[]; error: string | null; extraction_errors: string[];
}
export interface RecordFile { schema: number; recorded_at: string; principals: RecordPrincipal[]; _comment?: string }

export async function loadRecord(name: string): Promise<RecordFile> {
  return JSON.parse(await readFile(new URL(`../fixtures/antigravity/${name}`, import.meta.url), "utf8")) as RecordFile;
}

/** The source's error text for each recorder error code. */
export const ENGINE_ERROR_TEXT: Record<string, string> = {
  timed_out: "Antigravity quota request timed out.",
  not_running: "Antigravity language server not detected. Launch Antigravity and retry.",
  authentication_required: "Antigravity CLI is signed out. Run agy in a terminal to sign in, then retry.",
  api_error: "Antigravity API error",
};

function bucketLane(bucketId: string): { meter: AntigravityMeter; minutes: 300 | 10_080 } | undefined {
  const meter: AntigravityMeter | undefined = bucketId.startsWith("gemini") ? "gemini" : /^(3p|cg)-/.test(bucketId) ? "claude-gpt" : undefined;
  const minutes = bucketId.endsWith("-5h") ? 300 : bucketId.endsWith("-weekly") ? 10_080 : undefined;
  return meter && minutes ? { meter, minutes } : undefined;
}

/** The classifier payload for a recorded quota summary or failed read. */
export function payloadFromRecord(record: RecordPrincipal): AntigravityPayload {
  if (record.error) return { kind: "error", error: ENGINE_ERROR_TEXT[record.error] ?? "Antigravity quota read failed" };
  return { kind: "quota_summary", buckets: record.buckets.flatMap((bucket) => {
    const lane = bucketLane(bucket.bucket_id);
    if (!lane) return [];
    const usageKnown = bucket.usage_known && bucket.remaining_fraction !== null;
    return [{ ...lane, remaining: usageKnown ? bucket.remaining_fraction : null, usageKnown, disabled: bucket.disabled, resetsAt: usageKnown ? bucket.reset_time : null }];
  }) };
}
