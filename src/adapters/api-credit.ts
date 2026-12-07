/** A prepaid or free API credit with no balance endpoint (for example a monthly
 * promotional grant). The operator reads the balance off the vendor console once
 * and writes it to a small JSON file; this adapter subtracts whatever a local
 * spend log recorded after that reading. It needs no key and calls no service.
 *
 * File (`location` of the account):
 *   { "balance_usd": 199.99, "as_of": "<ISO instant>", "expires": "<ISO instant>",
 *     "grant_usd": 200, "spend_log": "~/path/costs.tsv" }
 * The log is tab-separated with a header holding `time` (local time) and
 * `cost_usd`. Spend made outside that log is invisible, so the balance is an
 * upper bound: "at least this much is left" is the honest reading. */
import { lstat, readFile } from "node:fs/promises";
import { expandHome } from "../paths.js";
import { redact } from "../security.js";
import type { Observation, ProviderAccount } from "../types.js";

const SOURCE = "native:api-credit";
const MAX_FILE_BYTES = 8 * 1024 * 1024;

interface Grant { balance: number; asOf: number; expires: number; limit: number; spendLog?: string }

function failed(account: ProviderAccount, reason: string, now: Date): Observation {
  const at = now.toISOString();
  return { principal_id: account.name, meter_id: `${account.name}:credits`, window: null, quantity: null, resets_at: null, observed_at: at, fetched_at: at, source: SOURCE, truth: "estimated", freshness: "failed", confidence: 0, adapter_version: "native-ts", upstream_schema_version: "api-credit-1", reason: redact(reason) };
}

function parseGrant(text: string): Grant {
  const value = JSON.parse(text) as Record<string, unknown>;
  const number = (key: string): number => { const item = value[key]; if (typeof item !== "number" || !Number.isFinite(item) || item < 0) throw new Error(`${key} must be a number of at least 0`); return item; };
  const instant = (key: string): number => { const item = typeof value[key] === "string" ? Date.parse(value[key] as string) : Number.NaN; if (!Number.isFinite(item)) throw new Error(`${key} must be an ISO instant`); return item; };
  const balance = number("balance_usd");
  const limit = value.grant_usd === undefined ? balance : number("grant_usd");
  return { balance, asOf: instant("as_of"), expires: instant("expires"), limit: Math.max(limit, balance), ...(typeof value.spend_log === "string" && value.spend_log ? { spendLog: expandHome(value.spend_log) } : {}) };
}

/** Sum of `cost_usd` for rows dated after `since`. A missing log is no spend; an
 * unreadable row is skipped rather than guessed. */
export function loggedSpend(text: string, since: number): number {
  const [header, ...rows] = text.split(/\r?\n/);
  const columns = (header ?? "").split("\t");
  const time = columns.indexOf("time"); const cost = columns.indexOf("cost_usd");
  if (time < 0 || cost < 0) throw new Error("spend log needs time and cost_usd columns");
  let total = 0;
  for (const row of rows) {
    const cells = row.split("\t");
    // "2026-12-07 20:57:35" has no zone: it is this machine's local time.
    const at = Date.parse((cells[time] ?? "").replace(" ", "T"));
    const amount = Number(cells[cost]);
    if (Number.isFinite(at) && at > since && Number.isFinite(amount) && amount > 0) total += amount;
  }
  return Math.round(total * 1e6) / 1e6;
}

async function readSpend(path: string | undefined, since: number): Promise<number> {
  if (!path) return 0;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("spend log is not a regular file under 8 MiB");
    return loggedSpend(await readFile(path, "utf8"), since);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

export async function observeApiCredit(account: ProviderAccount, now = new Date()): Promise<Observation[]> {
  try {
    const grant = parseGrant(await readFile(account.location, "utf8"));
    const remaining = Math.max(0, Math.round((grant.balance - await readSpend(grant.spendLog, grant.asOf)) * 100) / 100);
    const at = now.toISOString();
    return [{ principal_id: account.name, meter_id: `${account.name}:credits`, window: { kind: "count", minutes: null, enforcement: "hard" }, quantity: { used: Math.round((grant.limit - remaining) * 100) / 100, limit: grant.limit, remaining, unit: "credits" }, resets_at: new Date(grant.expires).toISOString(), observed_at: at, fetched_at: at, source: SOURCE, truth: "estimated", freshness: "fresh", confidence: 0.8, adapter_version: "native-ts", upstream_schema_version: "api-credit-1", metadata: { currency: "USD" } }];
  } catch (error: unknown) {
    return [failed(account, `API credit file unreadable: ${error instanceof Error ? error.message : String(error)}`, now)];
  }
}
