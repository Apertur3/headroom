import { HeadroomStore } from "../store.js";
import { cacheReadNotice, directReadNotice, requestDaemonReadThrough, since, unwrapRpc } from "./shared.js";

export async function history(argv: string[]): Promise<number> {
  const meter = argv[0];
  if (!meter) throw new Error("Usage: headroom history <meter> [--since 24h]");
  // Unlike can/gate/plan/fill, history cannot create capacity -- it is a
  // read of what was already stored. A disabled principal's history remains
  // readable (docs/vendors.md), so there is no disabled guard here.
  const at = argv.indexOf("--since");
  const sinceValue = since(at >= 0 ? argv[at + 1] : undefined);
  const outcome = await requestDaemonReadThrough("history", { meter, since: sinceValue });
  if (outcome.kind === "available") { console.log(JSON.stringify(unwrapRpc(outcome.result))); return 0; }
  if (outcome.kind === "cache") {
    cacheReadNotice();
    const store = await HeadroomStore.openReadOnly();
    try { console.log(JSON.stringify(store.history(meter, sinceValue))); return 0; }
    finally { store.close(); }
  }
  directReadNotice();
  const store = await HeadroomStore.open();
  try {
    const items = store.history(meter, sinceValue);
    store.audit("cli", "history", meter, "ok");
    console.log(JSON.stringify(items));
    return 0;
  } finally { store.close(); }
}
