import { realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { sep } from "node:path";
import { headroomHome } from "./paths.js";
import { safeError } from "./security.js";
import { HeadroomStore } from "./store.js";

/**
 * An agent's sandbox (Codex workspace-write, for one) lets a process read
 * Headroom's folder but not write to it, and refuses its connection to the
 * daemon. That says nothing about quota, so it must never read as a refusal.
 */
const DENIED = new Set(["EPERM", "EACCES", "EROFS"]);
const SQLITE_READONLY = 8;

export const SANDBOX_HINT = "This shell may not write to Headroom's folder or reach its daemon, most likely because it runs in a sandbox. This is not a quota refusal. Run the same headroom command outside the sandbox (Codex: sandbox_permissions \"require_escalated\").";

export const UNBOOKED_NOTICE = `Launching without a booking: other agents cannot see this job. ${SANDBOX_HINT} A job that needs the network will fail in there too.`;

/** A write waits out a busy daemon (a poll under load holds it for seconds)
 * instead of failing the agent that asked. */
export const WRITE_HEALTH_TIMEOUT_MS = 10_000;

export function unresponsiveMessage(denied?: true): string {
  return denied ? SANDBOX_HINT : `Headroom daemon socket is present but health did not respond within ${WRITE_HEALTH_TIMEOUT_MS / 1_000}s`;
}

export function accessDenied(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  return DENIED.has(String(code)) || (typeof errcode === "number" && (errcode & 0xff) === SQLITE_READONLY);
}

/** True for a denied write inside Headroom's own folder, not for any other file a command touches. */
export function headroomAccessDenied(error: unknown): boolean {
  if (!accessDenied(error)) return false;
  const path = (error as { path?: unknown }).path;
  if (typeof path !== "string") return true;
  const homes = [headroomHome()];
  try { homes.push(realpathSync(homes[0])); } catch { /* the plain path is all there is to compare */ }
  return homes.some((home) => path === home || path.startsWith(home + sep));
}

/** Whether the system itself refuses the connection, as opposed to a daemon that is slow to answer. */
export function connectDenied(path: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const finish = (value: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(false));
    socket.once("error", (error) => finish(accessDenied(error)));
  });
}

/** Opens the store for a quota decision. Where it cannot be written, the
 * stored readings still answer the question; only bookkeeping is lost. A
 * daemon that is there but busy (`daemonBusy`) keeps being the only writer. */
export async function openStoreForDecision(daemonBusy = false): Promise<{ store: HeadroomStore; writable: boolean }> {
  if (daemonBusy) return { store: await HeadroomStore.openReadOnly(), writable: false };
  try { return { store: await HeadroomStore.open(), writable: true }; }
  catch (error) { if (!accessDenied(error)) throw error; }
  try { return { store: await HeadroomStore.openReadOnly(), writable: false }; }
  catch { throw new Error(SANDBOX_HINT); }
}

/** An error as a person or agent should read it: a denied write names the sandbox. */
export function describeError(error: unknown): string {
  return headroomAccessDenied(error) ? `${SANDBOX_HINT} (${safeError(error)})` : safeError(error);
}
