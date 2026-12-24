import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { antigravityLaneObservations, classifyAntigravityLanes, type AntigravityBucket, type AntigravityPayload } from "../antigravity-lanes.js";
import { executablePath } from "../paths.js";
import type { Observation, ProviderAccount } from "../types.js";
import { failedAntigravityObservations } from "./antigravity.js";

const SOURCE = "native:agy-usage";
type AgyRunner = (file: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{ stdout: string }>;
const execAgy = promisify(execFile);
const runAgy: AgyRunner = async (file, args, options) => execAgy(file === "agy" ? file : await executablePath(file), args, options);

/** Service managers commonly omit the interactive shell PATH. Registry wins,
 * then well-known local installs, then the inherited PATH fallback. */
export function resolveAgyBinary(registryPath?: string, home = homedir(), path = process.env.PATH, platform = process.platform): string {
  if (registryPath?.trim()) return registryPath;
  const local = join(home, ".local", "bin", platform === "win32" ? "agy.exe" : "agy");
  const homebrew = platform === "win32" ? undefined : "/opt/homebrew/bin/agy";
  const separator = platform === "win32" ? ";" : ":";
  const name = platform === "win32" ? "agy.exe" : "agy";
  const onPath = (path ?? "").split(separator).filter(Boolean).map((directory) => join(directory, name)).find((candidate) => existsSync(candidate));
  const candidates = [local, ...(homebrew ? [homebrew] : []), ...(onPath ? [onPath] : [])];
  return candidates.find((candidate) => existsSync(candidate)) ?? "agy";
}

export function parseAgyUsageOutput(text: string): AntigravityPayload {
  const buckets: AntigravityBucket[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [group, label, value = "", reset = ""] = line.split("\t").map((column) => column.trim());
    const meter = group === "Gemini Models" ? "gemini" : group === "Claude and GPT models" ? "claude-gpt" : null;
    const minutes = label === "Weekly Limit Remaining" ? 10_080 : label === "Five Hour Limit Remaining" ? 300 : null;
    if (!meter || !minutes) continue;
    const percent = /^(\d+)%$/.exec(value);
    const remaining = percent && Number(percent[1]) <= 100 ? Number(percent[1]) / 100 : null;
    if (remaining === null && value !== "" && value !== "disabled") continue;
    const resetsAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(reset)
      && Number.isFinite(Date.parse(reset)) ? reset : null;
    buckets.push({ meter, minutes, remaining, usageKnown: remaining !== null, disabled: remaining === null, resetsAt });
  }
  return buckets.length ? { kind: "quota_summary", buckets } : { kind: "error", error: "agy usage output not recognised" };
}

export async function observeAgyUsage(account: ProviderAccount, run?: AgyRunner, platform = process.platform): Promise<Observation[]> {
  const env = { ...process.env, HOME: account.home ?? homedir() };
  if (account.home !== undefined && account.unlock_keychain === true && platform === "darwin") {
    const keychain = join(account.home, "Library/Keychains/headroom-agy.keychain-db");
    try {
      // The fixed system tool is root-owned. Keep runAgy's ownership check for configured binaries.
      await (run ?? execAgy)("/usr/bin/security", ["unlock-keychain", "-p", "", keychain], {
        encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL", env,
      });
    } catch {
      const reason = `agy keychain under ${account.name} is locked; see the second-HOME setup in the docs`;
      return failedAntigravityObservations(account, reason, new Date().toISOString(), SOURCE);
    }
  }
  let payload: AntigravityPayload;
  try {
    const binary = resolveAgyBinary(account.agy_path);
    const { stdout } = await (run ?? runAgy)(binary, ["usage"], {
      encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024, killSignal: "SIGKILL",
      env,
    });
    payload = parseAgyUsageOutput(stdout);
  } catch (error) {
    // Process errors can contain the command, account path and raw output.
    const failure = error as { code?: string | number; killed?: boolean } | null;
    const reason = failure?.code === "ENOENT" ? "agy usage binary not found"
      : failure?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "agy usage exceeded its output limit"
      : failure?.killed ? "agy usage timed out" : "agy usage failed";
    payload = { kind: "error", error: reason };
  }
  const now = new Date().toISOString();
  return payload.kind === "error"
    ? failedAntigravityObservations(account, payload.error, now, SOURCE)
    : antigravityLaneObservations(classifyAntigravityLanes(payload), account.name, { now, source: SOURCE });
}
