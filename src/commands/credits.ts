import { parseCreditExpiry } from "../credits.js";
import { withContract } from "../json-contract.js";
import { readAccountsOrEmpty } from "../registry.js";
import { HeadroomStore, type CreditBalance } from "../store.js";
import { disabledPrincipalReason, isAccountEnabled } from "../types.js";
import { option } from "./options.js";
import { requestDaemon, unwrapRpc } from "./shared.js";

function printCredits(items: CreditBalance[]): void {
  if (!items.length) { console.log("no credits meters"); return; }
  for (const item of items) {
    const expiry = item.expires_at ? ` ${item.expires_at}` : "";
    console.log(`${item.meter}  ${item.lapsed ? `${item.available} expired${expiry}` : `${item.available} available${expiry}`}  source ${item.source}`);
  }
}

async function configuredCreditPrincipal(principal: string): Promise<void> {
  const account = (await readAccountsOrEmpty()).find((item) => item.name === principal);
  if (!account) throw new Error(`unknown principal: ${principal}`);
  if (!isAccountEnabled(account)) throw new Error(disabledPrincipalReason(account.name));
}

/** A manual credits write goes through the daemon when it owns the database,
 * so status's cached read sees it immediately; otherwise it uses the same
 * store method directly. Both paths return the one current balance shape. */
export async function credits(argv: string[]): Promise<number> {
  const command = argv[0];
  const asJson = argv.includes("--json");
  if (!command || command === "--json") {
    if (argv.some((value) => value !== "--json")) throw new Error("Usage: headroom credits [--json]");
    const enabledPrincipalIds = new Set((await readAccountsOrEmpty()).filter(isAccountEnabled).map((account) => account.name));
    const request = await requestDaemon("credits");
    let items: CreditBalance[];
    if (request !== undefined) items = unwrapRpc(request) as CreditBalance[];
    else {
      const store = await HeadroomStore.open();
      try { items = store.credits(); store.audit("cli", "credits", null, "ok"); }
      finally { store.close(); }
    }
    items = items.filter((item) => enabledPrincipalIds.has(item.meter.split(":", 1)[0]));
    if (asJson) console.log(JSON.stringify(withContract({ credits: items })));
    else printCredits(items);
    return 0;
  }
  if (command !== "set" && command !== "clear") throw new Error("Usage: headroom credits <set|clear> --principal <name> [--available <n> --expires <YYYY-MM-DD or ISO instant>] [--json]");
  const principal = option(argv, "--principal");
  if (!principal) throw new Error("--principal is required");
  await configuredCreditPrincipal(principal);
  let result: CreditBalance;
  if (command === "set") {
    const rawAvailable = option(argv, "--available");
    const rawExpiry = option(argv, "--expires");
    const available = rawAvailable === undefined ? Number.NaN : Number(rawAvailable);
    if (!Number.isFinite(available) || available < 0 || !Number.isInteger(available)) throw new Error("--available must be a non-negative whole number");
    if (!rawExpiry) throw new Error("--expires is required");
    const expires = parseCreditExpiry(rawExpiry);
    const request = await requestDaemon("credits_set", { principal, available, expires });
    if (request !== undefined) result = unwrapRpc(request) as CreditBalance;
    else {
      const store = await HeadroomStore.open();
      try { store.recordManualCredits(principal, available, expires); result = store.credits().find((item) => item.meter === `${principal}:credits`)!; store.audit("cli", "credits_set", principal, "ok"); }
      finally { store.close(); }
    }
  } else {
    const request = await requestDaemon("credits_clear", { principal });
    if (request !== undefined) result = unwrapRpc(request) as CreditBalance;
    else {
      const store = await HeadroomStore.open();
      try { store.clearManualCredits(principal); result = store.credits().find((item) => item.meter === `${principal}:credits`)!; store.audit("cli", "credits_clear", principal, "ok"); }
      finally { store.close(); }
    }
  }
  if (asJson) console.log(JSON.stringify(withContract({ credit: result })));
  else printCredits([result]);
  return 0;
}
