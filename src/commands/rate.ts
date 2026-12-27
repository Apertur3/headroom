import { disabledMeterReason } from "../mcp.js";
import { type RateLine, rateLines } from "../orchestrator-reads.js";
import { parseGateNeed } from "../pacing.js";
import { readAccountsOrEmpty } from "../registry.js";
import { formatResetsIn } from "../resets.js";
import { clean } from "../security.js";
import { formatRatePercent } from "../status-view.js";
import { HeadroomStore } from "../store.js";
import { isAccountEnabled, type SpendRow } from "../types.js";
import { option } from "./options.js";
import { cacheReadNotice, directReadNotice, requestDaemon, requestDaemonReadThrough, since, ttl, unwrapRpc } from "./shared.js";

/** --window accepts a duration string (10m, 1h); --minutes takes a bare
 * number. Both set the same lookback; --window is the more ergonomic form
 * for a short burst-detection read like `rate --window 10m`. */
function rateLookbackMinutes(argv: string[]): number {
  const windowValue = option(argv, "--window");
  if (windowValue !== undefined) return ttl(windowValue, "--window") / 60_000;
  const minutesValue = option(argv, "--minutes");
  const minutes = minutesValue === undefined ? 30 : Number(minutesValue);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--minutes must be a positive number");
  return minutes;
}

export async function rate(argv: string[]): Promise<number> {
  const meter = option(argv, "--meter");
  const owner = option(argv, "--owner");
  const minutes = rateLookbackMinutes(argv);
  const need = option(argv, "--need");
  if (need) parseGateNeed(`${need}:0`);
  const asJson = argv.includes("--json");
  const disabled = meter ? await disabledMeterReason(meter) : undefined;
  const enabledPrincipalIds = meter ? undefined : new Set((await readAccountsOrEmpty()).filter(isAccountEnabled).map((account) => account.name));
  let lines: RateLine[];
  if (disabled) {
    // Same synthetic-line shape rateLines() already uses for any other
    // meter it cannot read at all (meterUnknownReason) -- a bare RateLine[]
    // array, exit 0 -- rather than a one-off object/exit-code just for this
    // refusal.
    lines = [{ meter: meter!, window_minutes: null, used_percent: null, burn_percent_per_hour: null, empty_in_seconds: null, resets_at: null, reason: disabled }];
  } else {
    const outcome = await requestDaemonReadThrough("rate", { meter, minutes, owner, need });
    if (outcome.kind === "available") { lines = (unwrapRpc(outcome.result) as RateLine[]).filter((line) => !enabledPrincipalIds || enabledPrincipalIds.has(line.meter.split(":", 1)[0])); }
    else if (outcome.kind === "cache") {
      cacheReadNotice();
      const store = await HeadroomStore.openReadOnly();
      try { lines = rateLines(store, meter, minutes, new Date(), owner, need, { enabledPrincipalIds }); }
      finally { store.close(); }
    } else {
      directReadNotice();
      const store = await HeadroomStore.open();
      try { lines = rateLines(store, meter, minutes, new Date(), owner, need, { enabledPrincipalIds }); store.audit("cli", "rate", meter ?? null, "ok"); }
      finally { store.close(); }
    }
  }
  if (asJson) { console.log(JSON.stringify(lines)); return 0; }
  if (!lines.length) { console.log(meter ? `no readings for ${meter}` : "no readings"); return 0; }
  for (const line of lines) {
    if (line.reason !== undefined) { console.log(`${line.meter}  UNKNOWN (${line.reason})`); continue; }
    const windowLabel = line.window_minutes === 300 ? "5h" : line.window_minutes === 10_080 ? "wk" : line.window_minutes ? `${line.window_minutes}m` : "-";
    const usedText = line.used_percent === null ? "?" : `${Math.round(line.used_percent)}%`;
    if (line.burn_percent_per_hour === null) { console.log(`${line.meter}  ${windowLabel} ${usedText}  burn unknown (need 2+ fresh samples in the last ${minutes}m)${attributedSegment(line)}`); continue; }
    const stall = line.empty_in_seconds === null ? "not projected to empty before reset" : `stall in ${formatResetsIn(line.empty_in_seconds)}`;
    console.log(`${line.meter}  ${windowLabel} ${usedText}  burn ${formatRatePercent(line.burn_percent_per_hour)}, ${stall}${attributedSegment(line)}`);
  }
  return 0;
}

export const SPEND_HELP = "Usage: headroom spend [--meter <meter_id>] [--owner <name>] [--since 24h] [--json]";

/** The " attributed to X ..%" tail `rate --owner` adds to a burn line. Empty
 * for a plain `rate`, so the existing one-line-per-window shape is unchanged
 * for every caller that did not ask for an owner. */
function attributedSegment(line: RateLine): string {
  if (line.attributed_owner === undefined) return "";
  return `, attributed to ${line.attributed_owner} ${(line.attributed_percent ?? 0).toFixed(2)}% (confidence ${(line.attributed_confidence ?? 0).toFixed(2)})`;
}

function windowLabelFor(minutes: number | null): string {
  return minutes === 300 ? "5h" : minutes === 10_080 ? "wk" : minutes ? `${minutes}m` : "-";
}

export function spendLines(rows: SpendRow[]): string[] {
  return rows.map((row) => clean(`${row.meter_id}  ${windowLabelFor(row.window_minutes)}  ${row.owner}  ${row.attributed_percent.toFixed(2)}%  confidence ${row.confidence.toFixed(2)} (n=${row.samples})`));
}

/**
 * `headroom spend`: who moved the shared meter. The ledger books every poll's
 * delta against whoever held a lease at that moment, so this is the read that
 * turns one account's single total into a per-orchestrator answer. An
 * `unattributed` row is movement that happened with no lease open at all --
 * real spend whose owner simply cannot be known, shown rather than hidden.
 */
export async function spend(argv: string[]): Promise<number> {
  const meter = option(argv, "--meter");
  const owner = option(argv, "--owner");
  const sinceIso = since(option(argv, "--since"));
  const asJson = argv.includes("--json");
  const request = await requestDaemon("spend", { meter, owner, since: sinceIso });
  let rows: SpendRow[];
  if (request !== undefined) { rows = unwrapRpc(request) as SpendRow[]; }
  else {
    directReadNotice();
    const store = await HeadroomStore.open();
    try { rows = store.spendByOwner({ meter, owner, since: sinceIso }); store.audit("cli", "spend", meter ?? owner ?? null, "ok"); }
    finally { store.close(); }
  }
  if (asJson) { console.log(JSON.stringify(rows)); return 0; }
  if (!rows.length) { console.log(`no attributed spend since ${sinceIso}`); return 0; }
  for (const line of spendLines(rows)) console.log(line);
  return 0;
}
