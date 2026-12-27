import { HeadroomStore } from "../store.js";
import { option } from "./options.js";

export async function report(argv: string[]): Promise<number> {
  const meter = option(argv, "--meter");
  const exhausted = argv.includes("--exhausted");
  const recovered = argv.includes("--recovered");
  if (!meter || exhausted === recovered) throw new Error("Usage: headroom report --meter <meter_id> (--exhausted [--until <iso or vendor date>] | --recovered) [--note <text>]");
  if (recovered && option(argv, "--until")) throw new Error("--until only applies to --exhausted");
  if (recovered) {
    const store = await HeadroomStore.open();
    let cleared: boolean;
    try { cleared = store.recoverExhausted(meter, option(argv, "--note") ?? null); store.audit("cli", "report_recovered", meter, cleared ? "ok" : "already_clear"); }
    finally { store.close(); }
    console.log(cleared ? `${meter} exhausted report cleared` : `${meter} has no active exhausted report`);
    return 0;
  }
  const rawUntil = option(argv, "--until");
  const until = rawUntil && Number.isFinite(Date.parse(rawUntil)) ? new Date(rawUntil).toISOString() : rawUntil ? (() => { throw new Error("--until must be an ISO timestamp or a vendor date"); })() : null;
  const store = await HeadroomStore.open();
  try { store.reportExhausted(meter, until, option(argv, "--note") ?? null); store.audit("cli", "report_exhausted", meter, "ok"); }
  finally { store.close(); }
  console.log(`${meter} exhausted${until ? `; resets ${until}` : ""}`);
  return 0;
}

export async function ack(argv: string[]): Promise<number> {
  if (argv[0] !== "plan" || !argv[1]) throw new Error("Usage: headroom ack plan <principal>");
  const store = await HeadroomStore.open();
  try { store.acknowledgePlan(argv[1]); store.audit("cli", "ack_plan", argv[1], "ok"); }
  finally { store.close(); }
  console.log(`acknowledged plan change for ${argv[1]}`);
  return 0;
}
