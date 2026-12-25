import { formatReset } from "../status-view.js";
import { HeadroomStore } from "../store.js";
import type { HeadroomEvent } from "../types.js";
import { cacheReadNotice, directReadNotice, requestDaemonReadThrough, since, unwrapRpc } from "./shared.js";

export async function events(argv: string[]): Promise<number> {
  const at = argv.indexOf("--since");
  const table = argv.includes("--table");
  const sinceValue = since(at >= 0 ? argv[at + 1] : undefined);
  const outcome = await requestDaemonReadThrough("events", { since: sinceValue });
  if (outcome.kind === "available") { printEventsOutput(unwrapRpc(outcome.result) as HeadroomEvent[], table); return 0; }
  if (outcome.kind === "cache") {
    cacheReadNotice();
    const store = await HeadroomStore.openReadOnly();
    try { printEventsOutput(store.events(sinceValue), table); return 0; }
    finally { store.close(); }
  }
  directReadNotice();
  const store = await HeadroomStore.open();
  try {
    const items = store.events(sinceValue);
    store.audit("cli", "events", null, "ok");
    printEventsOutput(items, table);
    return 0;
  } finally { store.close(); }
}

/** The default output is always a JSON array, empty allowed, so a scripted
 * caller never has to special-case a quiet period. --table is the only path
 * to the human-readable rendering. */
export function printEventsOutput(items: HeadroomEvent[], table: boolean): void {
  if (!table) { console.log(JSON.stringify(items)); return; }
  printEvents(items);
}

function printEvents(items: HeadroomEvent[]): void {
  for (const item of items) {
    const subject = item.meter_id ?? item.principal_id ?? "-";
    const event = item.kind === "reset_seen" ? `reset seen ${formatReset(item.created_at)}`
      : item.kind === "free_reset_used" || item.kind === "usage_dropped" ? `${item.kind === "usage_dropped" ? "usage dropped" : "free reset used"} ${formatReset(item.created_at)}${item.reason ? ` (${item.reason})` : ""}`
      : item.kind;
    console.log(`${subject}  ${event} (${item.origin}, ${Math.round(item.confidence * 100)}%)`);
  }
}
