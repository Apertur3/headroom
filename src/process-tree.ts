import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export type ExecFile = typeof execFileAsync;

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** Resident set size in kilobytes, as `ps` reports it. */
  rssKb: number;
  /** The executable's command name/path only -- never the full argv, which
   * on some platforms could otherwise leak into a log line. */
  command: string;
}

/**
 * Parses `ps -Ao pid=,ppid=,rss=,comm=` output, accepted by both BSD `ps`
 * (macOS) and procps `ps` (Linux), so one command line works on every POSIX
 * platform Headroom runs on. `comm` is last precisely because it is the
 * only field that can itself contain spaces (a binary path with a space in
 * it, as one of this file's own tests uses) -- the three fixed numeric
 * columns ahead of it are what make splitting the rest of the line as
 * "everything after the third number" unambiguous.
 *
 * Pure text parsing, deliberately platform-independent: it is exercised
 * directly (with fabricated `ps`-shaped input) even on a win32 test runner,
 * where nothing here ever actually shells out. Only listProcesses() itself
 * decides whether to invoke a real `ps`.
 */
export function parsePsOutput(stdout: string): ProcessEntry[] {
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!match) return [];
    return [{ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]), command: match[4] }];
  });
}

/**
 * List every process this user can see, with pid/parent/memory/command, by
 * shelling out to `ps` and handing its output to parsePsOutput() above.
 *
 * The real `ps` invocation is skipped on win32 (there is no `script`/agy
 * PTY tree to inspect there, and Windows `tasklist`'s output shape is
 * different enough not to bother unifying with this parser for a feature
 * that never runs on that platform) -- but only when the caller is relying
 * on the default, real `execFileAsync`. A caller that passes its own
 * `execImpl` (this file's own tests, on any platform including a win32 CI
 * runner) always gets a real call through to it and a real parse of
 * whatever it returns, so the platform-independent parsing logic above is
 * actually verified everywhere, not skipped on Windows along with the
 * `ps` call it has nothing to do with.
 */
export async function listProcesses(execImpl?: ExecFile): Promise<ProcessEntry[]> {
  if (process.platform === "win32" && !execImpl) return [];
  const runner = execImpl ?? execFileAsync;
  try {
    // A short timeout, not just a maxBuffer cap: this call also backs
    // host-health.ts's host-pressure probe, which must never block a `run`
    // dispatch decision on a hung or wedged `ps` -- an overloaded host is
    // exactly the condition most likely to make one hang.
    const { stdout } = await runner("ps", ["-Ao", "pid=,ppid=,rss=,comm="], { maxBuffer: 8 * 1024 * 1024, timeout: 2000, killSignal: "SIGKILL" });
    return parsePsOutput(stdout);
  } catch {
    // ps missing, refused (e.g. a locked-down sandbox), or timed out:
    // callers treat an empty list as "nothing found".
    return [];
  }
}

/** Matches the command name (comm, no path/args) of a leaked agy
 * process: the `agy` binary Antigravity's CLI ultimately execs. A live one
 * is always still parented by the `script` PTY wrapper (or an interactive
 * shell); once ppid is 1, its PTY owner is gone -- the leak shape of issue
 * #56. A bare `script` is deliberately not matched: a user's own `script`
 * session is legitimate and must never read as a leak. Shared by doctor.ts's antigravityOrphanCheck and
 * host-health.ts's host-pressure probe so both count exactly the same leak
 * instead of maintaining two patterns that could drift apart. */
export function isOrphanedAgentProcess(entry: ProcessEntry): boolean {
  return entry.ppid === 1 && /(^|[\\/])agy(\.exe)?$/.test(entry.command);
}

/** Options for every identity read from `ps`: bounded, and in the C locale,
 * so `lstart` (strftime's locale-dependent `%c`) reads the same whichever
 * locale the recording and the verifying process run under (a launchd daemon
 * gets none, a terminal often a Dutch or English one). */
function psIdentityOptions(): { timeout: number; killSignal: NodeJS.Signals; env: NodeJS.ProcessEnv } {
  return { timeout: 2_000, killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C" } };
}

let linuxBootId: string | undefined;
/** Linux, default path only: command and start time from ONE read of
 * /proc/<pid>/stat, so both describe the same process at the same instant.
 * The start time is the kernel's own `starttime` (clock ticks since boot,
 * fixed for the life of the process) qualified by the boot id. procps
 * `lstart` is not stable enough to compare: every `ps` call rebuilds it from
 * /proc/stat's `btime` (whole seconds, and moved by any clock step) plus that
 * tick count truncated to a second. `comm` here is the field procps prints
 * for `comm`. Undefined when the process is gone or cannot be read. */
function linuxProcSignature(pid: number): { command: string; startedAt: string } | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  let stat: string;
  try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return undefined; }
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")"); // comm itself may contain ')' or spaces
  if (open < 0 || close < open) return undefined;
  const command = stat.slice(open + 1, close);
  const ticks = stat.slice(close + 1).trim().split(/\s+/)[19]; // field 22; the slice starts at field 3
  if (!command || !ticks || !/^\d+$/.test(ticks)) return undefined;
  if (linuxBootId === undefined) {
    try { linuxBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { linuxBootId = ""; }
  }
  return { command, startedAt: `boot ${linuxBootId || "unknown"} tick ${ticks}` };
}

/** A stable identity for one running process: its command (no args) and its
 * exact start time. On Linux both come from /proc (see linuxProcSignature).
 * Elsewhere, and whenever a caller injects its own `execImpl` (a test's
 * process table), they come from `ps` in the C locale: two separate
 * invocations rather than one combined `-o comm=,lstart=` line, because
 * `lstart`'s own format ("Wed Sep 23 11:48:12 2026") and a command path can
 * each contain spaces, so nothing about a single combined line can tell where
 * one field ends and the other begins once both are unpredictable-width.
 * Used to prove pid reuse hasn't happened before ever killing a pid found
 * recorded earlier (see engine/group-run.ts) -- a live process whose
 * command or start time no longer matches what was recorded is never
 * touched, whatever else is running under that pid now. */
export async function processSignature(pid: number, execImpl?: ExecFile): Promise<{ command: string; startedAt: string } | undefined> {
  if (!execImpl && process.platform === "linux") return linuxProcSignature(pid);
  const runner = execImpl ?? execFileAsync;
  const field = async (keyword: "comm" | "lstart"): Promise<string | undefined> => {
    try {
      const { stdout } = await runner("ps", ["-o", `${keyword}=`, "-p", String(pid)], psIdentityOptions());
      const value = stdout.split("\n")[0]?.trim();
      return value ? value : undefined;
    } catch { return undefined; }
  };
  const [command, startedAt] = await Promise.all([field("comm"), field("lstart")]);
  return command && startedAt ? { command, startedAt } : undefined;
}

/** processSignature for synchronous contexts (a process 'exit' handler, or a
 * signal handler about to re-raise), each `ps` bounded by a short timeout.
 * Same sources, so the same values, as processSignature's default path. */
export function processSignatureSync(pid: number): { command: string; startedAt: string } | undefined {
  if (process.platform === "linux") return linuxProcSignature(pid);
  const field = (keyword: "comm" | "lstart"): string | undefined => {
    try {
      const stdout = execFileSync("ps", ["-o", `${keyword}=`, "-p", String(pid)], { encoding: "utf8", ...psIdentityOptions(), stdio: ["ignore", "pipe", "ignore"] });
      const value = stdout.split("\n")[0]?.trim();
      return value ? value : undefined;
    } catch { return undefined; }
  };
  const command = field("comm");
  const startedAt = command ? field("lstart") : undefined;
  return command && startedAt ? { command, startedAt } : undefined;
}

let ownGroupCache: { value: number | undefined } | undefined;
/** This process's own process group id, read once. Undefined on win32 or
 * when `ps` cannot tell. Group signals are never sent to it. */
export function ownProcessGroup(): number | undefined {
  if (ownGroupCache) return ownGroupCache.value;
  let value: number | undefined;
  if (process.platform !== "win32") {
    try {
      const stdout = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
      const parsed = Number(stdout.trim());
      value = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } catch { value = undefined; }
  }
  ownGroupCache = { value };
  return value;
}
