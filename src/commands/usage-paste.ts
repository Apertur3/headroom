import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { clipboardCommand, observationsFromUsagePaste, parseUsagePanel, resolveClaudePrincipal } from "../adapters/claude-usage-paste.js";
import { readAccounts } from "../registry.js";
import { formatOverdueReset, resetsIn, withResetsIn } from "../resets.js";
import { safeError } from "../security.js";
import { formatReset, label } from "../status-view.js";
import { HeadroomStore } from "../store.js";
import { disabledPrincipalForMeter, disabledPrincipalReason, type Observation } from "../types.js";
import { option } from "./options.js";
import { readStdinText } from "./shared.js";

export const USAGE_PASTE_HELP = "Usage: headroom usage (--paste | --clipboard) [--principal <id>] [--json]";

/** Whether a bare command name resolves on PATH, checked without running a
 * shell so nothing in the environment can turn a probe into an execution. */
function commandOnPath(name: string): boolean {
  return (process.env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && existsSync(join(dir, name)));
}

function readClipboardText(): Promise<string> {
  const { command, args } = clipboardCommand(process.platform, commandOnPath);
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 1024 * 1024, timeout: 10_000 }, (error, stdout) => {
      if (error) reject(new Error(`could not read the clipboard with ${command}: ${safeError(error)}`));
      else resolve(stdout);
    });
  });
}

/** One printed line per ingested window: the meter, the window, the vendor's
 * own percentage, and the reset both as a clock time and as a countdown. */
export function usagePasteLine(observation: Observation, now = new Date()): string {
  const used = observation.quantity?.used ?? 0;
  const remaining = resetsIn(observation.resets_at, now);
  const overdue = formatOverdueReset(remaining);
  const reset = observation.resets_at
    ? overdue ? `↻ ${overdue}` : `resets ${formatReset(observation.resets_at)}${remaining.resets_in ? ` (in ${remaining.resets_in})` : ""}`
    : "no reset in the panel";
  return `ingested ${observation.meter_id} ${label(observation)} ${Math.round(used)}% used, ${reset}`;
}

/**
 * `headroom usage --paste` (stdin) or `--clipboard`: reads Claude Code's own
 * `/usage` panel as text and stores it as observations, so a figure only the
 * human can see becomes a machine reading within a minute. This is the answer
 * to a blocked meter: the account-wide probe can be denied, or a scoped
 * weekly bar can sit near its cap while the account-wide window still looks
 * free, and an orchestrator dispatching on the account meter alone would walk
 * straight into it. The rows go through the same store insert as a polled
 * reading, so events, pace states, `gate`, `can`, `rate` and `route` see them
 * immediately; the next successful poll supersedes them by being newer.
 */
export async function usagePaste(argv: string[]): Promise<number> {
  const allowed = new Set(["--paste", "--clipboard", "--json", "--principal"]);
  for (let index = 0; index < argv.length; index += 1) {
    if (!allowed.has(argv[index])) throw new Error(USAGE_PASTE_HELP);
    if (argv[index] === "--principal") index += 1;
  }
  const fromClipboard = argv.includes("--clipboard");
  if (fromClipboard === argv.includes("--paste")) throw new Error(USAGE_PASTE_HELP);
  const accounts = await readAccounts();
  const principal = resolveClaudePrincipal(accounts, option(argv, "--principal"));
  const disabled = disabledPrincipalForMeter(accounts, `${principal}:all`);
  // A write, not a read with its own "UNKNOWN" convention: refuse it the
  // same way any other usage_paste rejection would (an ordinary thrown
  // Error, exit 1) rather than inventing a one-off object/exit 2.
  if (disabled) throw new Error(disabledPrincipalReason(disabled));
  const text = fromClipboard ? await readClipboardText() : await readStdinText();
  const now = new Date();
  const panel = parseUsagePanel(text, now);
  for (const line of panel.unparsed) console.error(`warning: could not read "${line}"`);
  if (!panel.windows.length) {
    console.error('no usage window in the pasted text; expected a line like "Current session" or "Current week (all models)" with a percent');
    return 1;
  }
  const store = await HeadroomStore.open();
  let stored;
  try {
    stored = store.insertAll(observationsFromUsagePaste(panel.windows, principal, now));
    store.audit("cli", "usage_paste", principal, "ok");
  } finally { store.close(); }
  if (argv.includes("--json")) { console.log(JSON.stringify(withResetsIn(stored, now))); return 0; }
  for (const item of stored) console.log(usagePasteLine(item, now));
  return 0;
}
