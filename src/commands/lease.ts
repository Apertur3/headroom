import { describeError, openStoreForDecision } from "../access.js";
import { leaseSpendText } from "../cost.js";
import { withContract } from "../json-contract.js";
import { disabledMeterReason } from "../mcp.js";
import { clean } from "../security.js";
import { HeadroomStore } from "../store.js";
import type { Lease } from "../types.js";
import { option } from "./options.js";
import { cacheReadNotice, directReadNotice, requestDaemon, requestDaemonReadThrough, ttl, unwrapRpc } from "./shared.js";

function printLeases(items: Lease[]): void {
  for (const item of items) console.log(clean(`${item.id}  ${item.owner}  ${item.meter_id}  expect ${item.expected_percent ?? "-"}%  spent ${leaseSpendText(item, 2)}  ${item.ended_at ? item.ended_reason ?? "ended" : `expires ${item.expires_at}`}${item.note ? `  ${item.note}` : ""}`));
}

export function endedLeaseMessage(lease: Lease): string { return clean(lease.already_ended ? `already ended ${lease.id} (owner ${lease.owner})` : `ended ${lease.id} (owner ${lease.owner})`); }

export async function lease(argv: string[]): Promise<number> {
  if (argv[0] === "start") {
    const owner = option(argv, "--owner"); const meter = option(argv, "--meter"); const expect = option(argv, "--expect"); const note = option(argv, "--note"); const actionClass = option(argv, "--class");
    if (!owner || !meter) throw new Error("Usage: headroom lease start --owner <name> --meter <meter_id> [--expect <percent>] [--ttl 30m] [--note ...] [--class <action-class>]");
    // A write, not a read with its own "UNKNOWN" convention: refusing it the
    // same way any other daemon-side lease_start rejection already would
    // (an Error that runCli turns into the ordinary exit-1 failure shape)
    // keeps this one refusal from inventing a second, undocumented shape.
    const disabled = await disabledMeterReason(meter);
    if (disabled) throw new Error(disabled);
    const expected = expect === undefined ? null : Number(expect);
    if (expected !== null && (!Number.isFinite(expected) || expected < 0 || expected > 100)) throw new Error("--expect must be 0 through 100");
    const params = { owner, meter_id: meter, expected_percent: expected, ttl_ms: ttl(option(argv, "--ttl")), note: note ?? null, action_class: actionClass ?? null };
    const request = await requestDaemon("lease_start", params);
    if (request !== undefined) { console.log((unwrapRpc(request) as Lease).id); return 0; }
    directReadNotice(); const store = await HeadroomStore.open(); try { const created = store.startLease(params.owner, params.meter_id, params.expected_percent, params.ttl_ms, params.note, new Date(), params.action_class); store.audit("cli", "lease_start", meter, "ok"); console.log(created.id); return 0; } finally { store.close(); }
  }
  if (argv[0] === "end") {
    const id = argv[1]; const owner = option(argv, "--owner"); if (!id) throw new Error("Usage: headroom lease end <id> [--owner <name>] [--force]");
    if (!owner) throw new Error("Usage: headroom lease end <id> --owner <name> [--force]");
    try {
      const params = { id, owner, force: argv.includes("--force") }; const request = await requestDaemon("lease_end", params);
      if (request !== undefined) { console.log(endedLeaseMessage(unwrapRpc(request) as Lease)); return 0; }
      directReadNotice(); const store = await HeadroomStore.open(); try { const ended = store.endLease(id, owner, params.force); store.audit("cli", params.force && ended.owner !== owner ? "lease_force_end" : "lease_end", params.force && ended.owner !== owner ? `${owner}->${ended.owner}` : ended.meter_id, "ok"); console.log(endedLeaseMessage(ended)); return 0; } finally { store.close(); }
    } catch (error) {
      // An owner mismatch is an expected refusal, not an opaque CLI failure.
      console.error(describeError(error));
      return 1;
    }
  }
  if (argv[0] === "list") {
    const asJson = argv.includes("--json");
    const request = await requestDaemonReadThrough("leases");
    if (request.kind === "available") {
      const items = unwrapRpc(request.result) as Lease[];
      if (asJson) { console.log(JSON.stringify(withContract({ leases: items }))); return 0; }
      printLeases(items);
      return 0;
    }
    if (request.kind === "cache") cacheReadNotice(); else directReadNotice();
    const { store } = await openStoreForDecision(request.kind === "cache"); try { const items = store.leases(); store.audit("cli", "leases", null, "ok"); if (asJson) { console.log(JSON.stringify(withContract({ leases: items }))); return 0; } printLeases(items); return 0; } finally { store.close(); }
  }
  throw new Error("Usage: headroom lease <start|end|list> [--json]");
}
