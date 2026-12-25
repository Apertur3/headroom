import { parseTimerAt } from "../heartbeat.js";
import { normalizeDaemonTimers, withContract } from "../json-contract.js";
import { clean } from "../security.js";
import { HeadroomStore } from "../store.js";
import type { Timer } from "../types.js";
import { directReadNotice, option, requestDaemon, undeliveredWithoutDaemonWarning, unwrapRpc } from "./shared.js";

export const TIMER_HELP = [
  "Usage: headroom timer <set|list|clear>",
  "  set:   headroom timer set --owner <name> --name <id> --at <ISO|+duration> --action \"<text>\" [--if-missed notify|drop]",
  "  list:  headroom timer list [--owner <name>] [--json]",
  "  clear: headroom timer clear --owner <name> --name <id>",
].join("\n");

function printTimers(items: Timer[]): void {
  if (!items.length) { console.log("no pending timers"); return; }
  for (const item of items) console.log(clean(`${item.owner}/${item.name}  at ${item.at}  if-missed ${item.if_missed}  ${item.action}`));
}

/**
 * `headroom timer`: a named wake-up the daemon fires (as one inbox entry to
 * its owner, never executed -- see src/heartbeat.ts's fireDueTimers) once
 * `--at` is due. `list` shows only pending timers (never fired, never
 * cleared); a fired or cleared one stays in the store for history but drops
 * out of this view, same as leases()'s activeOnly default.
 */
export async function timer(argv: string[]): Promise<number> {
  if (argv[0] === "set") {
    const owner = option(argv, "--owner");
    const name = option(argv, "--name");
    const atRaw = option(argv, "--at");
    const action = option(argv, "--action");
    const ifMissedRaw = option(argv, "--if-missed");
    if (!owner || !name || !atRaw || !action) throw new Error(TIMER_HELP);
    if (ifMissedRaw !== undefined && ifMissedRaw !== "notify" && ifMissedRaw !== "drop") throw new Error("--if-missed must be notify or drop");
    const ifMissed = ifMissedRaw === "drop" ? "drop" : "notify";
    const at = parseTimerAt(atRaw);
    const params = { owner, name, at, action, if_missed: ifMissed };
    const request = await requestDaemon("timer_set", params);
    if (request !== undefined) { const item = unwrapRpc(request) as Timer; console.log(`set ${item.owner}/${item.name} at ${item.at}`); return 0; }
    const store = await HeadroomStore.open();
    // The warning fires only once the write itself has actually succeeded
    // (after setTimer, not before it): printing it up front would claim
    // "this is stored" even for a call setTimer's own validation goes on to
    // reject (an invalid owner, an oversized action).
    try { const item = store.setTimer(owner, name, at, action, ifMissed, new Date()); store.audit("cli", "timer_set", `${owner}:${name}`, "ok"); undeliveredWithoutDaemonWarning("timer"); console.log(`set ${item.owner}/${item.name} at ${item.at}`); return 0; } finally { store.close(); }
  }
  if (argv[0] === "clear") {
    const owner = option(argv, "--owner");
    const name = option(argv, "--name");
    if (!owner || !name) throw new Error(TIMER_HELP);
    const params = { owner, name };
    const request = await requestDaemon("timer_clear", params);
    if (request !== undefined) { const result = unwrapRpc(request) as { cleared: boolean }; console.log(result.cleared ? `cleared ${owner}/${name}` : `no timer ${owner}/${name}`); return 0; }
    directReadNotice();
    const store = await HeadroomStore.open();
    try { const cleared = store.clearTimer(owner, name); store.audit("cli", "timer_clear", `${owner}:${name}`, "ok"); console.log(cleared ? `cleared ${owner}/${name}` : `no timer ${owner}/${name}`); return 0; } finally { store.close(); }
  }
  if (argv[0] === "list") {
    const owner = option(argv, "--owner");
    const asJson = argv.includes("--json");
    const request = await requestDaemon("timer_list", { owner });
    if (request !== undefined) {
      const items = normalizeDaemonTimers(unwrapRpc(request)) as unknown as Timer[];
      if (asJson) { console.log(JSON.stringify(withContract({ timers: items }))); return 0; }
      printTimers(items);
      return 0;
    }
    directReadNotice();
    const store = await HeadroomStore.open();
    try {
      const items = store.timers(owner);
      store.audit("cli", "timer_list", owner ?? null, "ok");
      if (asJson) { console.log(JSON.stringify(withContract({ timers: items }))); return 0; }
      printTimers(items);
      return 0;
    } finally { store.close(); }
  }
  throw new Error(TIMER_HELP);
}
