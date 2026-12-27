import { spawn } from "node:child_process";
import { describeError, openStoreForDecision, UNBOOKED_NOTICE } from "../access.js";
import { readPolicy, readRouting } from "../config.js";
import { checkHostHealth, hostGuardRefusal, hostGuardWarning, readHostGuardPolicy } from "../host-health.js";
import { withContract } from "../json-contract.js";
import { gateFor } from "../orchestrator-reads.js";
import { type GateNeed, parseGateNeed } from "../pacing.js";
import type { CanDecision } from "../policy.js";
import { clean, safeError } from "../security.js";
import { HeadroomStore } from "../store.js";
import type { Lease } from "../types.js";
import { option } from "./options.js";
import { allowanceOption, boundedNumberOption, disabledMeterInList, ttl } from "./shared.js";

function vendorResetFromOutput(text: string): string | null {
  const explicit = /HEADROOM_EXHAUSTED_UNTIL=([^\s]+)/.exec(text)?.[1];
  if (explicit && Number.isFinite(Date.parse(explicit))) return new Date(explicit).toISOString();
  const codex = /You've hit your usage limit[\s\S]{0,240}?try again at ([^\n\r]+)/i.exec(text)?.[1];
  const claude = /(?:rate limit|usage limit reached)[\s\S]{0,160}?resets at ([^\n\r]+)/i.exec(text)?.[1];
  const value = codex ?? claude;
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function vendorLimitSeen(text: string): boolean {
  return /You've hit your usage limit|\brate limit\b|usage limit reached|HEADROOM_EXHAUSTED_UNTIL=/i.test(text);
}

/** A child can print its own usage-limit documentation or echo a prompt that
 * happens to contain these words. Treat a match as evidence only when the
 * command failed, and then only from stderr or the final output lines where a
 * CLI conventionally prints its terminal error. */
export function vendorLimitEvidence(exitCode: number, stdout: string, stderr: string): string | undefined {
  if (exitCode === 0) return undefined;
  if (vendorLimitSeen(stderr)) return stderr;
  const tail = stdout.trimEnd().split(/\r?\n/).slice(-12).join("\n");
  return vendorLimitSeen(tail) ? tail : undefined;
}

/** Releases a finished job's booking and records a vendor limit it hit. The
 * job is already over, so a failure here is reported and never replaces the
 * job's own result; an unreleased booking expires by its own ttl. */
async function finishRun(leases: Lease[], owner: string, meter: string, evidence?: string): Promise<void> {
  const failed: string[] = [];
  const attempt = (what: string, work: () => void): void => { try { work(); } catch (error) { failed.push(`${what}: ${describeError(error)}`); } };
  if (!leases.length && !evidence) return;
  try {
    const store = await HeadroomStore.open();
    try {
      for (const lease of leases) attempt(`booking ${lease.id} not released (it expires ${lease.expires_at})`, () => { store.endLease(lease.id, owner, true); });
      if (evidence) attempt(`vendor limit on ${meter} not recorded`, () => store.reportExhausted(meter, vendorResetFromOutput(evidence), "vendor reports the limit reached"));
    } finally { store.close(); }
  } catch (error) {
    failed.push(`${[...(leases.length ? ["booking not released (it expires by itself)"] : []), ...(evidence ? [`vendor limit on ${meter} not recorded`] : [])].join(", ")}: ${describeError(error)}`);
  }
  for (const line of failed) console.error(`headroom: ${line}`);
}

export async function run(argv: string[]): Promise<number> {
  const separator = argv.indexOf("--");
  const command = separator >= 0 ? argv.slice(separator + 1) : [];
  const flags = separator >= 0 ? argv.slice(0, separator) : argv;
  const meter = option(flags, "--meter");
  const owner = option(flags, "--owner");
  const actionClass = option(flags, "--class");
  const allowance = allowanceOption(option(flags, "--allowance"));
  const capPercent = boundedNumberOption(option(flags, "--cap"), "--cap", 0, 100);
  const durationMinutes = boundedNumberOption(option(flags, "--duration"), "--duration", 0, Infinity, true);
  if (!owner || !command.length || (!meter && !actionClass)) throw new Error("Usage: headroom run --meter <meter> --need <window>:<points> [--need ...] --owner <name> [--class <action-class>] [--cap <N>] [--duration <minutes>] [--allowance pro_rata|fill] [--ttl 3h] -- <command> [args...]");
  const needs: GateNeed[] = [];
  for (let index = 0; index < flags.length; index += 1) if (flags[index] === "--need") needs.push(parseGateNeed(flags[index + 1] ?? ""));
  // Host guard runs before anything else in this command, including opening
  // the store: a refusal here must never leak a lease, and checking before
  // even the gate/admission logic keeps that ordering trivially true rather
  // than relying on a later rollback.
  const hostGuardPolicy = await readHostGuardPolicy();
  const host = await checkHostHealth(hostGuardPolicy);
  const refusal = hostGuardRefusal(host, hostGuardPolicy.mode);
  if (refusal) {
    if (flags.includes("--json")) console.log(JSON.stringify(withContract({ host, gate: null, lease_id: null })));
    else console.error(refusal);
    return 2;
  }
  const warning = hostGuardWarning(host, hostGuardPolicy.mode);
  if (warning) console.error(warning);
  const policy = await readPolicy();
  const { store, writable } = await openStoreForDecision();
  let leases: Lease[] = [];
  let limitMeter = "";
  try {
    let target: string | string[] = meter ?? [];
    let actionDurationMinutes: number | undefined;
    const routing = actionClass ? await readRouting() : undefined;
    if (actionClass) actionDurationMinutes = routing?.costs[actionClass]?.duration_minutes;
    if (!meter && actionClass) {
      const meters = routing?.consumes[actionClass];
      if (!meters?.length) throw new Error(`Unknown action class: ${actionClass}`);
      target = meters;
      const learned = store.learnedCost(actionClass)[0];
      if (!needs.length && learned) needs.push({ window: "5h", points: learned.median_percent });
      if (!needs.length) {
        const reason = `No learned cost for ${actionClass}; provide --need`;
        const decision: CanDecision = { allowed: false, meter: meters[0], state: "UNKNOWN", reason, meters: meters.map((meter) => ({ meter, state: "UNKNOWN", reason })) };
        if (flags.includes("--json")) console.log(JSON.stringify(withContract({ host, gate: decision, lease_id: null })));
        else console.error(reason);
        return 2;
      }
    }
    if (!needs.length) throw new Error("--need is required unless --class has a learned cost");
    const disabled = await disabledMeterInList(Array.isArray(target) ? target : [target]);
    if (disabled) {
      // Same CanDecision shape `run --json`'s "quota gate refuses" outcome
      // already documents (docs/json-contract.md), including `host` -- not a
      // one-off object that drops it.
      const targetMeters = Array.isArray(target) ? target : [target];
      const decision: CanDecision = { allowed: false, meter: disabled.meter, state: "UNKNOWN", reason: disabled.reason, meters: targetMeters.map((item) => ({ meter: item, state: "UNKNOWN", reason: disabled.reason })) };
      if (flags.includes("--json")) console.log(JSON.stringify(withContract({ host, gate: decision, lease_id: null })));
      else console.log(`${targetMeters.join(", ")}  UNKNOWN (${disabled.reason})`);
      return 2;
    }
    const now = new Date();
    // Gate and reservation are one admission. A previous implementation
    // checked first and inserted the lease later, so two CLI processes could
    // both see the same capacity. This also includes the caller's existing
    // open leases: a single owner must not bypass shared-account protection by
    // launching several jobs in parallel.
    const decide = (): ReturnType<typeof gateFor> => gateFor(store, needs, target, policy.freeze_reserve_pct, false, now, { owner, actionClass, includeOwnerReservations: true, pacing: policy.pacing, allowance: allowance ?? policy.allowance, capPercent, durationMinutes: durationMinutes ?? actionDurationMinutes, staleness_minutes: policy.staleness_minutes, reserves: policy.reserve, reserveMeta: policy.reserve_meta, policyMtime: policy.policy_mtime });
    // A store this process may not write still answers the quota question. The
    // job then runs without a booking, said out loud, rather than not at all.
    const admitted = !writable ? { decision: decide(), leases: [] } : store.admitAndStartLeases(
      decide,
      owner,
      Array.isArray(target) ? target : [target],
      needs.reduce((sum, need) => sum + need.points, 0),
      ttl(option(flags, "--ttl") ?? "3h"),
      "run",
      now,
      actionClass ?? null,
    );
    const decision = admitted.decision;
    if (!decision.allowed) {
      if (flags.includes("--json")) console.log(JSON.stringify(withContract({ gate: decision, lease_id: null, host })));
      else console.error(decision.reason);
      return 2;
    }
    leases = admitted.leases;
    limitMeter = leases[0]?.meter_id ?? (Array.isArray(target) ? target[0] : target);
    if (!writable) { decision.notices.push(UNBOOKED_NOTICE); if (flags.includes("--json")) console.error(UNBOOKED_NOTICE); }
    if (!flags.includes("--json")) decision.notices.forEach((notice) => console.error(clean(notice))); else console.log(JSON.stringify(withContract({ gate: decision, lease_id: leases[0]?.id ?? null, host })));
  } finally { store.close(); }
  let child: ReturnType<typeof spawn>;
  try { child = spawn(command[0], command.slice(1), { stdio: ["inherit", "pipe", "pipe"], env: process.env }); }
  catch (error) {
    await finishRun(leases, owner, limitMeter);
    console.error(`failed to start ${command[0]}: ${safeError(error)}`);
    return 1;
  }
  let stdout = "";
  let stderr = "";
  const appendDiagnosticTail = (current: string, chunk: Buffer): string => `${current}${chunk.toString()}`.slice(-64 * 1024);
  child.stdout?.on("data", (chunk: Buffer) => { stdout = appendDiagnosticTail(stdout, chunk); process.stdout.write(chunk); });
  child.stderr?.on("data", (chunk: Buffer) => { stderr = appendDiagnosticTail(stderr, chunk); process.stderr.write(chunk); });
  const forward = (signal: NodeJS.Signals): void => { if (!child.killed) child.kill(signal); };
  const onInt = (): void => forward("SIGINT"); const onTerm = (): void => forward("SIGTERM");
  process.once("SIGINT", onInt); process.once("SIGTERM", onTerm);
  let launchError: Error | undefined;
  const code = await new Promise<number>((resolve) => {
    child.once("error", (error) => { launchError = error; });
    // close follows exit only after stdout/stderr close, so the bounded tails
    // below include the child's final diagnostic line before limit evidence
    // is inspected and the reservation is released.
    child.once("close", (value, signal) => resolve(launchError ? 1 : value ?? (signal === "SIGINT" ? 130 : 143)));
  });
  process.removeListener("SIGINT", onInt); process.removeListener("SIGTERM", onTerm);
  await finishRun(leases, owner, limitMeter, vendorLimitEvidence(code, stdout, stderr));
  if (launchError) console.error(`failed to start ${command[0]}: ${safeError(launchError)}`);
  return code;
}
