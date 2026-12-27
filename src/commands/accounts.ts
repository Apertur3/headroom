import { seedExampleConfig } from "../config.js";
import { accountsPath, accountsToml, discoverAccounts, readAccounts, setAccountEnabled, writeDiscoveredAccounts } from "../registry.js";

async function discover(): Promise<number> {
  const discovered = await discoverAccounts();
  await writeDiscoveredAccounts(discovered);
  const accounts = await readAccounts();
  console.log(accountsToml(accounts));
  console.log(`Wrote ${accountsPath()} (${accounts.length} account${accounts.length === 1 ? "" : "s"}). Next: headroom doctor`);
  for (const line of await seedExampleConfig()) console.log(line);
  return 0;
}

export async function accounts(argv: string[]): Promise<number> {
  const action = argv[0];
  if (action === "discover") return discover();
  if ((action !== "enable" && action !== "disable") || !argv[1] || argv.length !== 2) throw new Error("Usage: headroom accounts <discover|enable|disable> [<name>]");
  await setAccountEnabled(argv[1], action === "enable");
  console.log(`${argv[1]} ${action}d`);
  return 0;
}
