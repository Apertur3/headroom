/** A prepaid or free API credit with no balance endpoint (for example a monthly
 * promotional grant). The operator reads the balance off the vendor console once
 * and writes it to a small JSON file; this adapter subtracts whatever a local
 * spend log recorded after that reading. It needs no key and calls no service.
 *
 * File (`location` of the account):
 *   { "balance_usd": 199.99, "as_of": "<ISO instant>", "expires": "<ISO instant>",
 *     "grant_usd": 200, "spend_logs": [{ "name": "one", "path": "~/costs.tsv", "share_usd": 100, "optional": true }] }
 * Each log is tab-separated with a header holding `time` (local time) and
 * `cost_usd`; several logs share one grant and are shown as a split. Spend made
 * outside the logs is invisible, so the balance is an upper bound: "at least this
 * much is left" is the honest reading. A log that is missing or has an unreadable
 * row fails the reading instead of quietly handing spent dollars back, except a
 * log marked `optional` that does not exist yet (once it exists it must read). */
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseCreditExpiry } from "../credits.js";
import { assertSafeAncestry, expandHome } from "../paths.js";
import { readBoundedRegularFile } from "../security.js";
import type { Observation, ProviderAccount } from "../types.js";

const SOURCE = "native:api-credit";
const GRANT_MAX_BYTES = 64 * 1024;
const LOG_MAX_BYTES = 4 * 1024 * 1024;
const HOUR_MS = 3_600_000;

interface SpendLog { name: string; path: string; share?: number; optional: boolean; sharedFolder: boolean }
interface Grant { balance: number; asOf: number; expires: string; limit: number; logs: SpendLog[] }

/** A fixed message per failure: a bad file is never quoted back, because the
 * reason is stored and shown. */
class CreditFileError extends Error {}

function failed(account: ProviderAccount, reason: string, now: Date): Observation {
  const at = now.toISOString();
  // The same count window a good reading uses, so a failure supersedes the last good row instead of hiding the meter.
  return { principal_id: account.name, meter_id: `${account.name}:usd`, window: { kind: "count", minutes: null, enforcement: "hard" }, quantity: null, resets_at: null, observed_at: at, fetched_at: at, source: SOURCE, truth: "estimated", freshness: "failed", confidence: 0, adapter_version: "native-ts", upstream_schema_version: "api-credit-1", reason };
}

function parseGrant(text: string): Grant {
  let value: Record<string, unknown>;
  try { value = JSON.parse(text) as Record<string, unknown>; } catch { throw new CreditFileError("balance file is not valid JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CreditFileError("balance file must be a JSON object");
  const number = (key: string): number => { const item = value[key]; if (typeof item !== "number" || !Number.isFinite(item) || item < 0) throw new CreditFileError(`${key} must be a number of at least 0`); return item; };
  const instant = (key: string): string => { try { return parseCreditExpiry(String(value[key])); } catch { throw new CreditFileError(`${key} must be a real date: YYYY-MM-DD or an ISO instant`); } };
  const balance = number("balance_usd");
  const limit = value.grant_usd === undefined ? balance : number("grant_usd");
  if (value.spend_log !== undefined) throw new CreditFileError("spend_log was replaced by spend_logs: a list of {name, path}");
  const raw = value.spend_logs === undefined ? [] : value.spend_logs;
  if (!Array.isArray(raw)) throw new CreditFileError("spend_logs must be a list");
  const logs = raw.map((entry: unknown): SpendLog => {
    const item = entry as Record<string, unknown> | null;
    if (!item || typeof item.name !== "string" || !item.name || typeof item.path !== "string" || !item.path || (item.share_usd !== undefined && (typeof item.share_usd !== "number" || !Number.isFinite(item.share_usd) || item.share_usd < 0))) throw new CreditFileError("each spend log needs a name and a path");
    return { name: item.name.slice(0, 40).replace(/[^\w .-]/g, "_"), path: expandHome(item.path), ...(typeof item.share_usd === "number" ? { share: item.share_usd } : {}), optional: item.optional === true, sharedFolder: item.shared_folder === true };
  });
  return { balance, asOf: Date.parse(instant("as_of")), expires: instant("expires"), limit: Math.max(limit, balance), logs };
}

/** The instant a zone-less "YYYY-MM-DD HH:MM:SS" local timestamp means; NaN for anything else, including a
 * date that does not exist. When the clock repeats an hour, the later of the two instants is taken:
 * counting a charge twice is safe for an upper bound, missing one is not. */
function localInstant(text: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text);
  if (!match) return Number.NaN;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const same = (date: Date): boolean => date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day && date.getHours() === hour && date.getMinutes() === minute && date.getSeconds() === second;
  const first = new Date(year, month - 1, day, hour, minute, second);
  if (!same(first)) return Number.NaN;
  const later = new Date(first.getTime() + (new Date(first.getTime() + 3 * HOUR_MS).getTimezoneOffset() - first.getTimezoneOffset()) * 60_000);
  return same(later) ? later.getTime() : first.getTime();
}

/** Sum of `cost_usd` for rows dated after `since`. Blank lines are skipped; any other row that cannot be
 * read throws, because skipping it would hand its dollars back. */
export function loggedSpend(text: string, since: number): number {
  const [header, ...rows] = text.split(/\r?\n/);
  const columns = (header ?? "").split("\t");
  const time = columns.indexOf("time"); const cost = columns.indexOf("cost_usd");
  if (time < 0 || cost < 0) throw new CreditFileError("spend log needs time and cost_usd columns");
  let total = 0;
  rows.forEach((row, index) => {
    if (!row.trim()) return;
    const cells = row.split("\t");
    const at = localInstant(cells[time] ?? "");
    const amount = /^\d+(?:\.\d+)?$/.test(cells[cost] ?? "") ? Number(cells[cost]) : Number.NaN;
    if (!Number.isFinite(at) || !Number.isFinite(amount)) throw new CreditFileError(`spend log row ${index + 2} has no readable time or cost_usd`);
    if (at > since) total += amount;
  });
  return Math.round(total * 1e6) / 1e6;
}

/** `guardFolder` holds the folder chain to the same bar as Headroom's own home: nothing above it group or
 * world writable. It is the default for every file. A spend log on an external drive (group writable by
 * default on macOS) can be allowed with `"shared_folder": true` on that log: the operator accepts that
 * another user of the drive could swap the file, which can only change a displayed balance. */
async function safeRead(path: string, maxBytes: number, what: string, guardFolder = true): Promise<{ text: string; id: string }> {
  // A missing folder (an unmounted drive) is not "file not found": an optional log must not read as zero spend then.
  const folder = await realpath(dirname(path)).catch(() => undefined);
  if (folder === undefined) throw new CreditFileError(`${what} folder is missing (is the drive mounted?)`);
  try {
    // Read through the resolved folder, so a symlinked parent cannot point the open somewhere the checks never saw.
    const resolved = join(folder, basename(path));
    if (guardFolder) await assertSafeAncestry(dirname(resolved));
    const text = await readBoundedRegularFile(resolved, maxBytes);
    // The file's own identity (device and inode), so a hard link, a case spelling or a Unicode spelling of one file is one file.
    const info = await stat(resolved, { bigint: true });
    return { text, id: info.ino === 0n ? resolved.toLowerCase() : `${info.dev}:${info.ino}` };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new CreditFileError(code === "ENOENT" ? `${what} not found` : `${what} is not a plain readable file in a safe folder${what.startsWith("spend log") ? ' (a log on an external drive needs "shared_folder": true)' : ""}`);
  }
}

/** The whole reading gets a deadline: a log on an unmounted or sleeping drive, or a file swapped for a pipe,
 * can block an open indefinitely, and the daemon publishes nothing from a poll until every adapter returns. */
const inflight = new Set<string>();
const MAX_READS = 2;

export async function observeApiCredit(account: ProviderAccount, now = new Date(), timeoutMs = 15_000, read = readCredit): Promise<Observation[]> {
  // One read per account at a time, never a second behind a stuck one: a stuck open holds one of Node's four fs
  // worker threads, so stacking retries could starve every other file read in the daemon. When the drive answers
  // (or fails) the read ends and the next poll starts fresh; a drive that never answers needs a daemon restart.
  // At most two reads run at once across all accounts, so stuck drives can never take all four workers.
  if (inflight.has(account.name) || inflight.size >= MAX_READS) return [failed(account, "the previous API credit read is still running (is the drive mounted? restart Headroom if it never answers)", now)];
  const reading = read(account, now);
  inflight.add(account.name);
  void reading.then(() => undefined, () => undefined).finally(() => inflight.delete(account.name));
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<Observation[]>((resolveDeadline) => { timer = setTimeout(() => resolveDeadline([failed(account, "API credit files took too long to read (is the drive mounted?)", now)]), timeoutMs); });
  try { return await Promise.race([reading, deadline]); } finally { clearTimeout(timer); }
}

async function sameDrive(a: string, b: string): Promise<boolean> {
  try { return (await stat(a)).dev === (await stat(b)).dev; } catch { return false; }
}

async function readCredit(account: ProviderAccount, now: Date): Promise<Observation[]> {
  try {
    const grant = parseGrant((await safeRead(account.location, GRANT_MAX_BYTES, "balance file")).text);
    const split = [];
    const seen = new Set<string>();
    for (const log of grant.logs) {
      // "Does not exist yet" is only believable on the balance file's own drive: on another drive it could be an unmounted
      // one whose empty mount point is left behind, and that would hand the spent dollars back.
      if (log.optional && !(await sameDrive(dirname(log.path), dirname(account.location)))) throw new CreditFileError(`optional spend log ${log.name} must be on the same drive as the balance file`);
      const read = await safeRead(log.path, LOG_MAX_BYTES, `spend log ${log.name}`, !log.sharedFolder).catch((error: unknown) => { if (log.optional && error instanceof CreditFileError && error.message.endsWith("not found")) return undefined; throw error; });
      // The same file under two names (a spelling, a hard link) would count its charges twice, so files are compared by identity.
      if (read && seen.has(read.id)) throw new CreditFileError("each spend log needs its own file");
      if (read) seen.add(read.id);
      split.push({ name: log.name, spent_usd: read === undefined ? 0 : loggedSpend(read.text, grant.asOf), ...(log.share === undefined ? {} : { share_usd: log.share }) });
    }
    const spent = split.reduce((sum, item) => sum + item.spent_usd, 0);
    const remaining = Math.max(0, Math.round((grant.balance - spent) * 100) / 100);
    const at = now.toISOString();
    return [{ principal_id: account.name, meter_id: `${account.name}:usd`, window: { kind: "count", minutes: null, enforcement: "hard" }, quantity: { used: Math.round((grant.limit - remaining) * 100) / 100, limit: grant.limit, remaining, unit: "usd" }, resets_at: grant.expires, observed_at: at, fetched_at: at, source: SOURCE, truth: "estimated", freshness: "fresh", confidence: 0.8, adapter_version: "native-ts", upstream_schema_version: "api-credit-1", ...(split.length ? { metadata: { spend_split: split } } : {}) }];
  } catch (error: unknown) {
    return [failed(account, error instanceof CreditFileError ? error.message : "API credit reading failed", now)];
  }
}
