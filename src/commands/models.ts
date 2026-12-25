import { formatReset } from "../status-view.js";
import { HeadroomStore } from "../store.js";
import type { KnownModel } from "../types.js";
import { directReadNotice, requestDaemon, unwrapRpc } from "./shared.js";

export const MODELS_HELP = "Usage: headroom models [--principal <id>] [--json|--agent]";

export async function models(argv: string[]): Promise<number> {
  let principal: string | undefined;
  let json = false;
  let agent = false;
  for (let index = 0; index < argv.length; index += 1) {
    switch (argv[index]) {
      case "--principal": {
        const value = argv[index + 1];
        if (principal !== undefined || !value || value.startsWith("-")) throw new Error(MODELS_HELP);
        principal = value;
        index += 1;
        break;
      }
      case "--json":
        if (json) throw new Error(MODELS_HELP);
        json = true;
        break;
      case "--agent":
        if (agent) throw new Error(MODELS_HELP);
        agent = true;
        break;
      default: throw new Error(MODELS_HELP);
    }
  }
  if (json && agent) throw new Error(MODELS_HELP);
  const request = await requestDaemon("models", principal ? { principal } : {});
  if (request !== undefined) { printModelsOutput(unwrapRpc(request) as KnownModel[], json, agent); return 0; }
  directReadNotice();
  const store = await HeadroomStore.open();
  try {
    const items = store.knownModels(principal);
    store.audit("cli", "models", principal ?? null, "ok");
    printModelsOutput(items, json, agent);
    return 0;
  } finally { store.close(); }
}

/** The default output is always a JSON array, empty allowed -- same
 * contract as `printEventsOutput`. `--agent` is a dense, one-line-per-model
 * plain-text form (no header, no padding) for a token-frugal orchestrator
 * read; with neither flag this prints a human table instead. */
export function printModelsOutput(items: KnownModel[], json: boolean, agent: boolean): void {
  if (json) { console.log(JSON.stringify(items)); return; }
  if (!items.length) { console.log(agent ? "no known models" : "No known models yet. A list appears after the first poll of a codex or claude principal."); return; }
  for (const item of items) {
    const status = item.retired_at ? `retired ${formatReset(item.retired_at)}` : `first seen ${formatReset(item.first_seen_at)}`;
    if (agent) { console.log(`${item.principal_id} ${item.model_id} ${status}`); continue; }
    const name = item.model_name ? ` "${item.model_name}"` : "";
    console.log(`${item.principal_id}  ${item.model_id}${name}  (${item.vendor}, ${status})`);
  }
}
