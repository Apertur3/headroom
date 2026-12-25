import { validateDaemonHeartbeats, withContract } from "../json-contract.js";
import { clean } from "../security.js";
import { HeadroomStore } from "../store.js";
import type { Heartbeat } from "../types.js";
import { directReadNotice, option, requestDaemon, ttl, undeliveredWithoutDaemonWarning, unwrapRpc } from "./shared.js";

export const HEARTBEAT_HELP = "Usage: headroom heartbeat --owner <name> --every <duration> [--resume \"<sentence>\"] | headroom heartbeat --owner <name> --stop | headroom heartbeat list [--json]";

function printHeartbeats(items: Heartbeat[]): void {
  if (!items.length) { console.log("no registered heartbeats"); return; }
  for (const item of items) console.log(clean(`${item.owner}  every ${item.interval_ms}ms  last beat ${item.last_beat_at}${item.lapsed_since ? `  LAPSED since ${item.lapsed_since}` : ""}${item.resume_sentence ? `  resume: ${item.resume_sentence}` : ""}`));
}

/**
 * `headroom heartbeat`: an orchestrator's promise to beat at least every
 * `--every`, recorded in the daemon's own store -- the one process that
 * survives a crashed session. The daemon's own poll loop is what notices a
 * lapse; this command only ever records/refreshes/stops the promise or
 * lists it.
 */
export async function heartbeat(argv: string[]): Promise<number> {
  if (argv[0] === "list") {
    const asJson = argv.includes("--json");
    const request = await requestDaemon("heartbeats");
    if (request !== undefined) {
      const items = validateDaemonHeartbeats(unwrapRpc(request)) as unknown as Heartbeat[];
      if (asJson) { console.log(JSON.stringify(withContract({ heartbeats: items }))); return 0; }
      printHeartbeats(items);
      return 0;
    }
    directReadNotice();
    const store = await HeadroomStore.open();
    try {
      const items = store.heartbeats();
      store.audit("cli", "heartbeats", null, "ok");
      if (asJson) { console.log(JSON.stringify(withContract({ heartbeats: items }))); return 0; }
      printHeartbeats(items);
      return 0;
    } finally { store.close(); }
  }
  const owner = option(argv, "--owner");
  if (!owner) throw new Error(HEARTBEAT_HELP);
  if (argv.includes("--stop")) {
    const params = { owner };
    const request = await requestDaemon("heartbeat_stop", params);
    if (request !== undefined) { const result = unwrapRpc(request) as { stopped: boolean }; console.log(result.stopped ? `stopped ${owner}` : `no heartbeat registered for ${owner}`); return 0; }
    directReadNotice();
    const store = await HeadroomStore.open();
    try { const stopped = store.heartbeatStop(owner); store.audit("cli", "heartbeat_stop", owner, "ok"); console.log(stopped ? `stopped ${owner}` : `no heartbeat registered for ${owner}`); return 0; } finally { store.close(); }
  }
  const every = option(argv, "--every");
  if (!every) throw new Error(HEARTBEAT_HELP);
  const intervalMs = ttl(every, "--every");
  // undefined (the flag was not passed at all) keeps whatever resume
  // sentence a prior beat registered; store.heartbeatBeat treats an
  // explicit --resume "" the same as any other non-empty string (a plain
  // re-beat need not repeat one every time).
  const resumeSentence = option(argv, "--resume");
  const params = { owner, interval_ms: intervalMs, resume_sentence: resumeSentence };
  const request = await requestDaemon("heartbeat_beat", params);
  if (request !== undefined) { const item = unwrapRpc(request) as Heartbeat; console.log(`beat ${item.owner} (every ${item.interval_ms}ms)`); return 0; }
  const store = await HeadroomStore.open();
  // The warning fires only once the write itself has actually succeeded
  // (after heartbeatBeat, not before it): printing it up front would claim
  // "this is stored" even for a call heartbeatBeat's own validation goes on
  // to reject (a blank owner, a non-positive interval).
  try { const item = store.heartbeatBeat(owner, intervalMs, resumeSentence, new Date()); store.audit("cli", "heartbeat_beat", owner, "ok"); undeliveredWithoutDaemonWarning("heartbeat"); console.log(`beat ${item.owner} (every ${item.interval_ms}ms)`); return 0; } finally { store.close(); }
}
