import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { SANDBOX_HINT, unresponsiveMessage, WRITE_HEALTH_TIMEOUT_MS } from "../access.js";
import { daemonRequest } from "../daemon-client.js";
import { socketPath, socketPathProblem } from "../daemon-socket.js";
import { AccountsMissingError, accountsPath, readAccounts, readAccountsOrEmpty } from "../registry.js";
import { disabledPrincipalForMeter, disabledPrincipalReason, type Account, type Observation } from "../types.js";

export function since(value: string | undefined): string {
  const match = /^(\d+)(m|h|d)$/.exec(value ?? "24h");
  if (!match) throw new Error("--since must be like 15m, 24h, or 7d");
  const multiplier = match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000;
  return new Date(Date.now() - Number(match[1]) * multiplier).toISOString();
}

/** Only fall back to SQLite when no daemon socket exists. A socket which cannot
 * answer health is an operational problem, not permission to race its writer.
 * Every booking path (lease start and end, `can --lease`, and every other command not listed in requestDaemonReadThrough's own
 * doc comment) keeps calling this, unchanged. */
/** An overlong socket path means no daemon can run, so the request falls back
 * to a direct read as before; say once on stderr why, never as an error. */
let socketHintShown = false;
function clientSocketPath(): string {
  const path = socketPath();
  if (!socketHintShown && socketPathProblem(path)) {
    socketHintShown = true;
    process.stderr.write("(daemon socket path is too long for this platform; set HEADROOM_HOME to a shorter directory, see headroom doctor)\n");
  }
  return path;
}

export async function requestDaemon(method: string, params: Record<string, unknown> = {}): Promise<unknown | undefined> {
  const request = await daemonRequest(clientSocketPath(), method, params, WRITE_HEALTH_TIMEOUT_MS);
  if (request.status === "available") return request.result;
  if (request.status === "unresponsive") throw new Error(unresponsiveMessage(request.denied));
  return undefined;
}

/** The three ways a read-only command's daemon request can come back:
 * answered live, no daemon at all (the existing no-daemon direct-read
 * fallback still applies), or a daemon that exists but would not answer
 * health even after one retry -- servable from the store's own last-written
 * rows, read-only, no poll, no write. */
export type DaemonReadOutcome = { kind: "available"; result: unknown } | { kind: "absent" } | { kind: "cache" };

/**
 * The read-only counterpart of `requestDaemon`, for exactly the commands
 * that can still answer usefully from stored rows when a live daemon is slow:
 * `status` (including bare `headroom`), `history`, `events`, `rate`, `gate`,
 * `plan`, `fill`, `lease list`, and `can` without `--lease`. Retries the health check once (a poll's own
 * synchronous write occasionally still runs past a single 2s budget under
 * host load -- see store.ts's `insertPoll`) before treating the daemon as
 * unresponsive; only then does the caller open `HeadroomStore.openReadOnly()`
 * and serve whatever is already stored, clearly flagged. Every write or
 * booking path (lease start and end, `can --lease`) must
 * keep calling `requestDaemon` instead: this never changes what a fail-closed
 * caller decides, only what a read-only caller may still answer from.
 */
export async function requestDaemonReadThrough(method: string, params: Record<string, unknown> = {}): Promise<DaemonReadOutcome> {
  const request = await daemonRequest(clientSocketPath(), method, params, 2_000, 30_000, undefined, 2);
  if (request.status === "available") return { kind: "available", result: request.result };
  if (request.status === "unresponsive") { daemonDenied = request.denied === true; return { kind: "cache" }; }
  return { kind: "absent" };
}

/** Mirrors `directReadNotice()`'s stderr-only convention: a script reading
 * only stdout never has to special-case this, and a human at a terminal
 * still sees it regardless of --json or the human-table view. */
let daemonDenied = false;
export function cacheReadNotice(): void {
  process.stderr.write(daemonDenied ? `(served from cache, not a fresh read. ${SANDBOX_HINT})\n` : "(served from cache; daemon busy, not a fresh read)\n");
}

export function directReadNotice(): void { process.stderr.write("(direct read, no daemon)\n"); }

/** `heartbeat` and `timer set` both write a row a daemon is meant to act on
 * later (lapse-checking a heartbeat, firing a timer): with no daemon
 * running, that row is stored but nothing will ever notice it lapse or come
 * due until one starts. directReadNotice()'s generic "(direct read, no
 * daemon)" does not say that, so these two writes get their own explicit
 * warning instead of silently looking like they succeeded end to end. */
export function undeliveredWithoutDaemonWarning(kind: "heartbeat" | "timer"): void {
  process.stderr.write(`(no daemon running -- this ${kind} is stored but nothing will ${kind === "heartbeat" ? "watch for a lapse" : "deliver it when due"} until a daemon starts)\n`);
}

export function ttl(value: string | undefined, flag = "--ttl"): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(value ?? "30m");
  if (!match) throw new Error(`${flag} must be like 5s, 30m, 2h, or 1d`);
  const multiplier = match[2] === "s" ? 1000 : match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000;
  return Number(match[1]) * multiplier;
}

export { option } from "./options.js";

export function allowanceOption(value: string | undefined): "pro_rata" | "fill" | undefined {
  if (value === undefined) return undefined;
  if (value === "pro_rata" || value === "fill") return value;
  throw new Error("--allowance must be pro_rata or fill");
}

export function boundedNumberOption(value: string | undefined, flag: string, minimum: number, maximum: number, exclusiveMinimum = false): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed > maximum || (exclusiveMinimum ? parsed <= minimum : parsed < minimum)) {
    const range = maximum < Infinity ? `${minimum} through ${maximum}` : `greater than ${minimum}`;
    throw new Error(`${flag} must be ${exclusiveMinimum ? `greater than ${minimum}` : range}`);
  }
  return parsed;
}

// Registry reads for the disabled-principal check use readAccountsOrEmpty(),
// never a blanket swallowing .catch(): a missing accounts.toml (before the
// first `accounts discover`) is a normal, well-defined "no accounts
// configured" state, but a malformed or otherwise unreadable file must still
// fail closed (propagate, which every caller below either lets reach
// runCli's own error handling or folds into its own existing failure shape)
// rather than silently reporting "nothing disabled" and risking admission of
// a parked principal's stored capacity.
/** Like disabledMeterReason, but for an action class's resolved list of
 * meters: names which specific meter is disabled (never just meters[0]),
 * since a decision built from this must report the actual deciding meter. */
export async function disabledMeterInList(meters: string[]): Promise<{ meter: string; reason: string } | undefined> {
  const accounts = await readAccountsOrEmpty();
  const meter = meters.find((item) => disabledPrincipalForMeter(accounts, item) !== undefined);
  return meter ? { meter, reason: disabledPrincipalReason(disabledPrincipalForMeter(accounts, meter)!) } : undefined;
}

/** A genuine JSON-RPC error reply is the FULL envelope (`{jsonrpc, id,
 * error}`) -- daemon-client.ts's rpc() only ever hands that whole object back on an
 * error; on success it hands back just `reply.result`. A domain-level
 * success result that happens to carry its own plain "error" field (e.g.
 * plan's `{meter, error: "..."}`) never has a top-level `jsonrpc`, so
 * checking for `error` alone used to mistake that domain shape for an RPC
 * failure and discard its real message behind a generic fallback. */
export function unwrapRpc(value: unknown): unknown {
  if (value && typeof value === "object" && "jsonrpc" in value && "error" in value) {
    const error = (value as { error?: { message?: unknown } }).error;
    throw new Error(typeof error?.message === "string" ? error.message : "Daemon request failed");
  }
  return value;
}

/**
 * `heartbeats` and `timer_list` are additive RPCs a pre-0.2.0 daemon has
 * never heard of: it answers both with a plain JSON-RPC `-32601 Method not
 * found`, which plain `unwrapRpc` (correctly) turns into a thrown error for
 * every other RPC. For exactly these two optional, additive reads that would
 * break `status`/`observe` against an otherwise perfectly healthy older
 * daemon over nothing worse than "it predates this feature" -- so `-32601`
 * here is treated the same as "no heartbeats/timers registered", an empty
 * array, while every other error (a genuine handler failure, a different
 * JSON-RPC code, anything else) still propagates exactly like unwrapRpc's
 * own callers expect. A non-error reply that is not an array is likewise
 * never folded into "none registered": it is a protocol error (a malformed
 * or otherwise unexpected reply shape), not a compatibility gap, so this
 * throws on it too rather than returning it as-is for a caller to
 * (possibly) silently discard. */
export function unwrapAdditiveRpc(value: unknown): unknown[] {
  if (value && typeof value === "object" && "jsonrpc" in value && "error" in value) {
    const error = (value as { error?: { code?: unknown } }).error;
    if (error && typeof error === "object" && error.code === -32601) return [];
  }
  const unwrapped = unwrapRpc(value);
  if (!Array.isArray(unwrapped)) throw new Error("Daemon reply was not an array");
  return unwrapped;
}

export function statusObservations(value: unknown): Observation[] {
  if (Array.isArray(value)) return value as Observation[]; // pre-#73 daemon
  if (value && typeof value === "object" && Array.isArray((value as { observations?: unknown }).observations)) return (value as { observations: Observation[] }).observations;
  throw new Error("Daemon status response is invalid");
}

export function readStdinText(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function sameMissingFile(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return basename(left) === basename(right)
      && realpathSync.native(dirname(left)) === realpathSync.native(dirname(right));
  } catch { return false; }
}

export const NO_ACCOUNTS_MESSAGE = "No accounts configured yet. Run `headroom accounts discover` (or `headroom setup`) to find your Claude and Codex logins.";

/** Nothing is configured, so there is no capacity to report or grant. Carries
 * its own exit code: 2 for the decision commands (can, gate, route: "no",
 * never a fake yes), 1 for the reading commands. */
export class NoAccountsConfiguredError extends Error {
  constructor(readonly exitCode: number) { super(NO_ACCOUNTS_MESSAGE); this.name = "NoAccountsConfiguredError"; }
}

/** Throws when accounts.toml is absent or lists no account. Any other read
 * failure (malformed file, unsafe path) is left for the command's own read to
 * report, so it still fails closed with its own message. */
export async function requireConfiguredAccounts(exitCode: number): Promise<void> {
  let accounts: Account[];
  try { accounts = await readAccounts(); }
  catch (error: unknown) { if (isAccountsMissingError(error)) throw new NoAccountsConfiguredError(exitCode); return; }
  if (!accounts.length) throw new NoAccountsConfiguredError(exitCode);
}

/** True only for the exact ENOENT a fresh install produces the first time any
 * command reads accounts.toml -- never for a symlink/permission failure or an
 * ENOENT on some other path, which must still surface as a real error. */
export function isAccountsMissingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof AccountsMissingError) return true;
  const errno = error as NodeJS.ErrnoException;
  if (errno.code !== "ENOENT" || typeof errno.path !== "string") return false;
  // Compare through the directory's real path: Windows may report a short
  // (8.3) form of the temp directory, and both forms name the same file.
  return sameMissingFile(errno.path, accountsPath());
}
