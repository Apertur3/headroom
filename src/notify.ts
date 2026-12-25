import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { markHumanAlertSent, pendingHumanAlerts, runLaneCanary, type HumanStaleAlert } from "./canary.js";
import { readPolicy } from "./config.js";
import { appendDaemonLog } from "./logs.js";
import { blockedWithResetItems } from "./notify-blocked.js"; import { experimentItems } from "./experiment-watch.js";
import { headroomHome } from "./paths.js";
import { eventText, planDowngradeText, projectionBatchText, thresholdText } from "./notify-format.js";
import { clean, isLoopbackHost, outboundFetch, redact, storedDeliveryError } from "./security.js";
import { readAccountsOrEmpty } from "./registry.js";
import { HeadroomStore } from "./store.js";
import type { Account, EventKind, HeadroomEvent, NotifyDelivery, Observation, StoredObservation } from "./types.js";

/** Telegram rejects a message body over 4096 characters. 3800 leaves room for
 * the batch header a combined quiet-hours message adds. */
export const CHUNK_LIMIT = 3800;
/** Every outbound notification call is bounded the same way a vendor read is. */
const TIMEOUT_MS = 5_000;
/** Attempts per event per channel before the ledger row stops being retried. */
export const MAX_ATTEMPTS = 3;
const TELEGRAM_ORIGIN = "https://api.telegram.org", DEFAULT_NTFY_SERVER = "https://ntfy.sh";

export type ChannelName = "telegram" | "ntfy" | "webhook";
const CHANNEL_NAMES: readonly ChannelName[] = ["telegram", "ntfy", "webhook"];

const EVENT_KINDS: readonly EventKind[] = [
  "reset_seen", "free_reset_granted", "free_reset_used", "usage_dropped", "credits_changed", "plan_changed", "exhausted_reported", "exhausted_cleared", "window_retired",
  "source_failed", "source_recovered", "lease_started", "lease_ended", "pace_projection_conserve", "model_new", "grant_lapsed", "vendor_inconsistent",
  "model_available", "model_retired", "heartbeat_lapsed", "heartbeat_restored", "timer_missed",
];
/** `threshold` is not a stored event kind: it is synthesized here from the
 * latest reading of every hard window, once per window instance. */
export const NOTIFY_EVENT_NAMES: readonly string[] = [...EVENT_KINDS, "threshold", "reset_unscheduled", "reset_scheduled_weekly", "reset_scheduled_short"];

export type NotifyPreset = "calm" | "quiet" | "everything";
export const RESET_EVENT_NAMES = ["reset_unscheduled", "reset_scheduled_weekly", "reset_scheduled_short"] as const;
export const PRESET_EVENTS: Record<NotifyPreset, readonly string[]> = {
  // model_available is rare (a vendor rolling out a new model to an
  // existing account) and high-value (routing/pricing decisions often
  // depend on knowing it exists at all), so it is on even in "quiet",
  // unlike the rest of the rarer/lower-signal events below it in
  // EVENT_KINDS (model_retired, grant_lapsed, lease_started/ended, ...),
  // which stay "everything"-only.
  calm: ["reset_unscheduled", "reset_scheduled_weekly", "usage_dropped", "free_reset_granted", "source_failed", "source_recovered", "vendor_inconsistent", "threshold", "model_available", "heartbeat_lapsed", "heartbeat_restored", "timer_missed"],
  quiet: ["reset_unscheduled", "source_failed", "threshold", "model_available", "heartbeat_lapsed", "timer_missed"],
  everything: [...EVENT_KINDS.filter((kind) => kind !== "reset_seen"), ...RESET_EVENT_NAMES, "threshold"],
};
export const DEFAULT_NOTIFY_EVENTS = PRESET_EVENTS.calm;

export function resolveNotifyEvents(preset: NotifyPreset, on: string[] = [], off: string[] = [], legacy?: string[]): string[] {
  const events = new Set(legacy ?? PRESET_EVENTS[preset]);
  for (const name of on) events.add(name);
  for (const name of off) events.delete(name);
  return [...events];
}

export interface QuietHours { start: number; end: number; }

/** A source must stay continuously failed for at least this many consecutive
 * daemon polls AND this many minutes before `source_failed` is notified; a
 * flap that clears before both are satisfied produces zero messages. See
 * sourceHealthGate() below. */
export const DEFAULT_SOURCE_HEALTH_MIN_POLLS = 2;
export const DEFAULT_SOURCE_HEALTH_MIN_MINUTES = 15;

export interface NotifyConfig {
  channels: ChannelName[];
  preset: NotifyPreset;
  events_on: string[];
  events_off: string[];
  events: string[];
  threshold_percent: number | null;
  /** Optional ascending threshold ladder. `threshold_percent` remains the
   * compatible single-threshold spelling. */
  thresholds?: number[];
  quiet_hours: QuietHours | null;
  telegram: { chat_id: string | null };
  ntfy: { topic: string | null; server: string };
  webhook: { url: string | null };
  /** Accepted for older policies; use events_on = ["reset_scheduled_short"] instead. */
  notify_scheduled_short: boolean;
  /** Consecutive polls a source must stay failed before `source_failed` notifies. */
  source_health_min_polls: number;
  /** Minutes a source must stay continuously failed before `source_failed` notifies. */
  source_health_min_minutes: number;
}

/** One queued notification: what the ledger stores, and what a channel renders. */
export interface NotifyItem {
  id: string;
  /** Store event ID for source-health lookup when a windowed notification has
   * a separate deterministic delivery ID. */
  source_health_event_id?: string;
  kind: string;
  meter: string | null;
  principal: string | null;
  at: string;
  text: string;
  /** Canonical window scope used for content-level duplicate detection. */
  window_key?: string;
  /** Stable kind + meter + canonical-window identity for the delivery guard. */
  delivery_identity?: string;
  /** Source-failure ledger IDs whose sent rows make this recovery eligible on
   * a particular channel. This is intentionally not global state. */
  source_health_failure_ids?: string[];
  /** Stored in the ledger payload so a later noisy projection can compare
   * itself with the first alert for this window instance. */
  projection?: ProjectionDetails;
}

export interface ProjectionDetails {
  meter: string;
  principal: string;
  window_minutes: number;
  resets_at: string;
  window_key: string;
  burn_percent_per_hour: number;
  empty_in_seconds: number;
  reset_in_seconds: number;
}

/** Names the problem and, inside the loop, the line number, never a value: a
 * malformed line may hold a topic or a webhook URL, and this message reaches
 * the daemon log, which the support bundle copies. */
function invalid(detail: string): Error { return new Error(`Invalid Headroom notify config: ${detail}`); }

function stringValue(value: string): string | undefined {
  const match = /^"((?:[^"\\]|\\.)*)"$/.exec(value);
  return match ? JSON.parse(`"${match[1]}"`) as string : undefined;
}

function listValue(value: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(value.replace(/,\s*]$/, "]"));
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : undefined;
  } catch { return undefined; }
}

/** "23:00-07:00" as minutes past local midnight, wrapping allowed. */
export function parseQuietHours(value: string): QuietHours {
  const match = /^([0-9]{2}):([0-9]{2})-([0-9]{2}):([0-9]{2})$/.exec(value.trim());
  if (!match) throw invalid(`quiet_hours must look like "23:00-07:00"`);
  const [startHour, startMinute, endHour, endMinute] = match.slice(1).map(Number);
  if (startHour > 23 || endHour > 23 || startMinute > 59 || endMinute > 59) throw invalid("quiet_hours is not a clock time");
  return { start: startHour * 60 + startMinute, end: endHour * 60 + endMinute };
}

/** Local wall-clock membership, so an operator's "23:00-07:00" means their own
 * night wherever the machine is. An empty range (start equal to end) is never
 * quiet, rather than always quiet. */
export function inQuietHours(config: NotifyConfig, now = new Date()): boolean {
  if (!config.quiet_hours) return false;
  const { start, end } = config.quiet_hours;
  if (start === end) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * Reads only the `[notify]` tables out of policy.toml, the same deliberately
 * small hand-rolled TOML surface the rest of Headroom's config uses rather
 * than a general parser. Returns undefined when the file carries no notify
 * section at all, which is the "notifications are off" state.
 */
export function parseNotifyConfig(text: string): NotifyConfig | undefined {
  let section = "";
  let present = false;
  let channels: string[] | undefined;
  let events: string[] | undefined;
  let preset: NotifyPreset = "calm";
  let eventsOn: string[] = [];
  let eventsOff: string[] = [];
  let thresholdPercent: number | null = 90;
  let thresholds: number[] | undefined;
  let quietHours: QuietHours | null = null;
  let chatId: string | null = null;
  let topic: string | null = null;
  let server = DEFAULT_NTFY_SERVER;
  let webhookUrl: string | null = null;
  let notifyScheduledShort = false;
  let sourceHealthMinPolls = DEFAULT_SOURCE_HEALTH_MIN_POLLS;
  let sourceHealthMinMinutes = DEFAULT_SOURCE_HEALTH_MIN_MINUTES;
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/("(?:[^"\\]|\\.)*")|#.*/g, (match, quoted: string | undefined) => quoted ?? "").trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { section = header[1].trim(); if (section === "notify" || section.startsWith("notify.")) present = true; continue; }
    if (section !== "notify" && !section.startsWith("notify.")) continue;
    const entry = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (!entry) throw invalid(`line ${index + 1} is not a key = value setting`);
    const [, key, value] = entry;
    if (section === "notify") {
      if (key === "preset") {
        const name = stringValue(value);
        if (name !== "calm" && name !== "quiet" && name !== "everything") throw invalid("preset must be calm, quiet or everything");
        preset = name;
        continue;
      }
      if (key === "events_on") { eventsOn = listValue(value) ?? (() => { throw invalid(`line ${index + 1}: ${key} must be a list of names`); })(); continue; }
      if (key === "events_off") { eventsOff = listValue(value) ?? (() => { throw invalid(`line ${index + 1}: ${key} must be a list of names`); })(); continue; }
      if (key === "channels") { channels = listValue(value) ?? (() => { throw invalid(`line ${index + 1}: ${key} must be a list of names`); })(); continue; }
      if (key === "events") { events = listValue(value) ?? (() => { throw invalid(`line ${index + 1}: ${key} must be a list of names`); })(); continue; }
      if (key === "threshold_percent") { thresholdPercent = Number(value); continue; }
      if (key === "thresholds") {
        try {
          const parsed: unknown = JSON.parse(value.replace(/,\s*]$/, "]"));
          if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "number" && Number.isFinite(item))) throw new Error("not numbers");
          thresholds = parsed;
        } catch { throw invalid("thresholds must be an array of percentages"); }
        continue;
      }
      if (key === "quiet_hours") { quietHours = parseQuietHours(stringValue(value) ?? value); continue; }
      if (key === "notify_scheduled_short") {
        const trimmed = value.trim();
        if (trimmed !== "true" && trimmed !== "false") throw invalid(`line ${index + 1}: notify_scheduled_short must be true or false`);
        notifyScheduledShort = trimmed === "true";
        continue;
      }
      if (key === "source_health_min_polls") { sourceHealthMinPolls = Number(value); continue; }
      if (key === "source_health_min_minutes") { sourceHealthMinMinutes = Number(value); continue; }
      throw invalid(`line ${index + 1}: unknown setting in [notify]`);
    }
    const scalar = stringValue(value);
    if (scalar === undefined) throw invalid(`line ${index + 1}: ${key} must be a quoted string`);
    if (section === "notify.telegram" && key === "chat_id") { chatId = scalar; continue; }
    if (section === "notify.ntfy" && key === "topic") { topic = scalar; continue; }
    if (section === "notify.ntfy" && key === "server") { server = scalar.replace(/\/+$/, ""); continue; }
    if (section === "notify.webhook" && key === "url") { webhookUrl = scalar; continue; }
    throw invalid(`line ${index + 1}: unknown setting in a [notify.*] table`);
  }
  if (!present) return undefined;
  for (const channel of channels ?? []) if (!CHANNEL_NAMES.includes(channel as ChannelName)) throw invalid(`channels may only name ${CHANNEL_NAMES.join(", ")}`);
  for (const event of [...(events ?? []), ...eventsOn, ...eventsOff]) if (!NOTIFY_EVENT_NAMES.includes(event)) throw invalid("an events list names an unknown event (see docs/notifications.md)");
  if (thresholdPercent !== null && (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > 100)) throw invalid("threshold_percent must be above 0 and at most 100");
  if (thresholds?.some((threshold) => threshold <= 0 || threshold > 100)) throw invalid("thresholds must contain percentages above 0 and at most 100");
  if (!Number.isInteger(sourceHealthMinPolls) || sourceHealthMinPolls < 1) throw invalid("source_health_min_polls must be a whole number of at least 1");
  if (!Number.isFinite(sourceHealthMinMinutes) || sourceHealthMinMinutes < 0) throw invalid("source_health_min_minutes must be 0 or more");
  if (topic !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw invalid("ntfy topic must be 1 to 64 characters of letters, digits, hyphen or underscore");
  if (chatId !== null && !/^-?[0-9]{1,32}$|^@[A-Za-z0-9_]{1,64}$/.test(chatId)) throw invalid("telegram chat_id must be a numeric id or an @name");
  for (const [label, candidate] of [["ntfy server", server], ["webhook url", webhookUrl]] as const) {
    if (candidate === null) continue;
    if (!URL.canParse(candidate)) throw invalid(`${label} is not a URL`);
    const { protocol, username, password } = new URL(candidate);
    if (!/^https?:$/.test(protocol)) throw invalid(`${label} must be http or https`);
    if (username || password) throw invalid(`${label} must not hold a user name or password; store a webhook token as ${WEBHOOK_SECRET} instead`);
  }
  return {
    channels: (channels ?? []) as ChannelName[],
    preset, events_on: eventsOn, events_off: eventsOff,
    events: resolveNotifyEvents(preset, eventsOn, eventsOff, events),
    threshold_percent: thresholdPercent,
    thresholds: thresholds && [...new Set(thresholds)].sort((left, right) => left - right),
    quiet_hours: quietHours,
    telegram: { chat_id: chatId },
    ntfy: { topic, server },
    webhook: { url: webhookUrl },
    notify_scheduled_short: notifyScheduledShort,
    source_health_min_polls: sourceHealthMinPolls,
    source_health_min_minutes: sourceHealthMinMinutes,
  };
}

export async function readNotifyConfig(home = headroomHome()): Promise<NotifyConfig | undefined> {
  let text: string;
  try { text = await readFile(join(home, "policy.toml"), "utf8"); }
  catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  return parseNotifyConfig(text);
}

/* -------------------------------------------------------------------------
 * Secrets. A channel credential is read from the OS secret store at send
 * time and never from a file: a missing store disables the channel with a
 * reason, and no code path here falls back to plaintext.
 * ---------------------------------------------------------------------- */

export type CommandRunner = (command: string, args: string[]) => Promise<string>;

const execFileAsync = promisify(execFile);
export const systemRunner: CommandRunner = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, { timeout: TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true });
  return stdout;
};

export const TELEGRAM_SECRET = "headroom-telegram";
export const WEBHOOK_SECRET = "headroom-webhook";

/** Reads a generic Windows credential (the kind `cmdkey /generic:` stores)
 * through advapi32's CredRead. The service name is embedded literally, so
 * secretStoreCommand validates its shape first; no caller-supplied text ever
 * reaches this script, and the credential is spawned as an argument vector,
 * never as a shell string. */
function windowsCredentialScript(service: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class HeadroomCredential {",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  private struct Credential { public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment; public long LastWritten; public int BlobSize; public IntPtr Blob; public int Persist; public int AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName; }",
    "  [DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CredReadW(string target, int type, int flags, out IntPtr handle);",
    "  [DllImport(\"advapi32.dll\")] private static extern void CredFree(IntPtr handle);",
    "  public static string Read(string target) {",
    "    IntPtr handle;",
    "    if (!CredReadW(target, 1, 0, out handle)) { return null; }",
    "    try { Credential found = (Credential)Marshal.PtrToStructure(handle, typeof(Credential)); return Marshal.PtrToStringUni(found.Blob, found.BlobSize / 2); }",
    "    finally { CredFree(handle); }",
    "  }",
    "}",
    "'@",
    `$value = [HeadroomCredential]::Read('${service}')`,
    "if ($value -eq $null) { exit 1 }",
    "[Console]::Out.Write($value)",
  ].join("\n");
}

/** The read command for one platform's secret store, or undefined where
 * Headroom knows of none. Arguments are always a vector, never a shell
 * string, so a service name can never be interpreted as shell syntax. */
export function secretStoreCommand(service: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } | undefined {
  if (!/^headroom-[a-z]+$/.test(service)) throw new Error("Refusing an unexpected secret name");
  if (platform === "darwin") return { command: "security", args: ["find-generic-password", "-a", "headroom", "-s", service, "-w"] };
  if (platform === "win32") return { command: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", windowsCredentialScript(service)] };
  if (platform === "linux") return { command: "secret-tool", args: ["lookup", "service", service] };
  return undefined;
}

/** The command an operator runs once to put the credential in the store. */
export function secretStoreHint(service: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return `security add-generic-password -U -a headroom -s ${service} -w`;
  if (platform === "win32") return `powershell -NoProfile -Command "cmdkey /generic:${service} /user:headroom /pass"`;
  if (platform === "linux") return `secret-tool store --label=headroom service ${service}`;
  return `no OS secret store is supported on ${platform}`;
}

export interface SecretLookup { secret?: string; reason?: string; }

/**
 * Never returns the store command's own output on failure, and never logs
 * it: a secret store prints the secret on stdout, and an error path that
 * echoed stdout or an exec error's captured output would put the token into
 * a log line. Callers get either the secret or a reason built from constants.
 */
export async function readSecret(service: string, options: { platform?: NodeJS.Platform; run?: CommandRunner } = {}): Promise<SecretLookup> {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? systemRunner;
  const command = secretStoreCommand(service, platform);
  if (!command) return { reason: `no OS secret store on ${platform}; ${service} cannot be read and the channel stays disabled` };
  let stdout: string;
  try { stdout = await run(command.command, command.args); }
  catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { reason: `${command.command} is not installed, so ${service} cannot be read; install it or use a machine with a secret store` };
    return { reason: `${service} is not in the secret store; store it with: ${secretStoreHint(service, platform)}` };
  }
  const secret = stdout.trim();
  if (!secret) return { reason: `${service} is empty in the secret store; store it with: ${secretStoreHint(service, platform)}` };
  return { secret };
}

/** Replaces every known secret before redact() runs, so a token that matches
 * none of redact's vendor patterns still never reaches a log or an error. */
export function scrubSecrets(value: unknown, secrets: string[]): string {
  let message = value instanceof Error ? value.message : String(value);
  for (const secret of secrets) if (secret.length >= 4) message = message.split(secret).join("[REDACTED]");
  return redact(message);
}

/* -------------------------------------------------------------------------
 * Channels.
 * ---------------------------------------------------------------------- */

/** Refusals from outboundFetch, constant text that is safe to keep. */
const KNOWN_REFUSALS = new Set(["redirect refused", "Outbound host is not allowed"]);

/** One POST to a channel. A failure names the channel's origin and the HTTP
 * status, or the error's code or name, and nothing else: a response body or
 * an error message can repeat the topic, the webhook path or the bot token,
 * and this text reaches the output, the daemon log and the delivery ledger. */
async function send(fetcher: typeof fetch, url: string, init: RequestInit, allow: string[]): Promise<void> {
  const { origin } = new URL(url);
  let response: Response;
  try { response = await outboundFetch(fetcher, new Request(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }), { localBaseUrls: allow }); }
  catch (error: unknown) {
    const failure = error as Error & { code?: string; cause?: { code?: string } };
    throw new Error(`${origin} ${KNOWN_REFUSALS.has(failure.message) ? failure.message : failure.cause?.code ?? failure.code ?? failure.name ?? "error"}`);
  }
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error(`${origin} HTTP ${response.status}`);
}

/** Splits on line boundaries where it can and mid-line only when a single
 * line is itself longer than the limit. */
export function chunkMessage(text: string, limit = CHUNK_LIMIT): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    let rest = line;
    while (rest.length > limit) {
      if (current) { chunks.push(current); current = ""; }
      chunks.push(rest.slice(0, limit));
      rest = rest.slice(limit);
    }
    const candidate = current ? `${current}\n${rest}` : rest;
    if (candidate.length > limit && current) { chunks.push(current); current = rest; }
    else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [""];
}

/** One message for one event, or one batched message for everything a quiet
 * window held back. */
export function combineTexts(texts: string[], digest = false): string {
  if (texts.length === 1 && !digest) return texts[0];
  return [`${digest ? "🌙 " : ""}Headroom: ${texts.length} events`, ...texts.map((text) => text.replace(/\s*\n\s*/g, " "))].join("\n");
}

export interface ChannelStatus {
  channel: ChannelName;
  ready: boolean;
  /** Where a ready channel delivers (never a secret), or why it is disabled. */
  detail: string;
}

interface PreparedChannel extends ChannelStatus {
  secrets: string[];
  deliver(items: NotifyItem[], digest?: boolean): Promise<void>;
}

export interface NotifyOptions {
  home?: string;
  now?: Date;
  config?: NotifyConfig;
  fetcher?: typeof fetch;
  run?: CommandRunner;
  platform?: NodeJS.Platform;
  log?: (message: string) => Promise<void>;
  /** Test seams for the stale-lane canary; production reads accounts.toml and policy.toml. */
  canary?: { accounts?: Account[]; staleAfterHours?: number; minIntervalMs?: number };
}

/**
 * Resolves each configured channel into something that can send, or into a
 * doctor-style reason it cannot. A Telegram bot token is mandatory and its
 * absence disables the channel; a webhook bearer is optional and its absence
 * only means the POST carries no Authorization header.
 */
export async function prepareChannels(config: NotifyConfig, options: NotifyOptions = {}): Promise<ChannelStatus[]> {
  // Projected, not returned whole: the internal shape carries the resolved
  // credential, and a caller that prints or serializes this must not be able
  // to print it by accident.
  return (await prepareChannelsInternal(config, options)).map(({ channel, ready, detail }) => ({ channel, ready, detail }));
}

async function prepareChannelsInternal(config: NotifyConfig, options: NotifyOptions): Promise<PreparedChannel[]> {
  const fetcher = options.fetcher ?? fetch;
  const platform = options.platform ?? process.platform;
  const run = options.run;
  const prepared: PreparedChannel[] = [];
  for (const channel of config.channels) {
    if (channel === "telegram") {
      const chatId = config.telegram.chat_id;
      if (!chatId) { prepared.push({ channel, ready: false, detail: "no chat_id in [notify.telegram]", secrets: [], deliver: async () => undefined }); continue; }
      const lookup = await readSecret(TELEGRAM_SECRET, { platform, run });
      if (!lookup.secret) { prepared.push({ channel, ready: false, detail: lookup.reason ?? "no bot token", secrets: [], deliver: async () => undefined }); continue; }
      const token = lookup.secret;
      prepared.push({
        channel, ready: true, detail: `chat ${chatId}`, secrets: [token],
        deliver: async (items, digest) => {
          for (const chunk of chunkMessage(combineTexts(items.map((item) => item.text), digest))) {
            await send(fetcher, `${TELEGRAM_ORIGIN}/bot${token}/sendMessage`, {
              method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text: chunk }),
            }, [TELEGRAM_ORIGIN]);
          }
        },
      });
      continue;
    }
    if (channel === "ntfy") {
      const topic = config.ntfy.topic;
      if (!topic) { prepared.push({ channel, ready: false, detail: "no topic in [notify.ntfy]", secrets: [], deliver: async () => undefined }); continue; }
      const url = `${config.ntfy.server}/${topic}`;
      prepared.push({
        channel, ready: true, detail: new URL(url).origin, secrets: [],
        deliver: async (items, digest) => {
          for (const chunk of chunkMessage(combineTexts(items.map((item) => item.text), digest))) {
            const headers = { "content-type": "text/plain; charset=utf-8", title: `=?UTF-8?B?${Buffer.from(combineTexts(items.map((item) => item.text), digest).split("\n")[0]).toString("base64")}?=` };
            await send(fetcher, url, { method: "POST", headers, body: chunk }, [config.ntfy.server]);
          }
        },
      });
      continue;
    }
    const url = config.webhook.url;
    if (!url) { prepared.push({ channel, ready: false, detail: "no url in [notify.webhook]", secrets: [], deliver: async () => undefined }); continue; }
    const bearer = await readSecret(WEBHOOK_SECRET, { platform, run });
    const { origin, protocol, hostname } = new URL(url);
    // A bearer never crosses a network in clear text: plain http only to this machine.
    if (bearer.secret && protocol === "http:" && !isLoopbackHost(hostname)) { prepared.push({ channel, ready: false, detail: `refusing to send the ${WEBHOOK_SECRET} bearer over plain http to ${origin}; use https (plain http only to localhost)`, secrets: [], deliver: async () => undefined }); continue; }
    const headers: Record<string, string> = { "content-type": "application/json", ...(bearer.secret ? { authorization: `Bearer ${bearer.secret}` } : {}) };
    prepared.push({
      channel, ready: true, detail: `${origin}${bearer.secret ? " (bearer)" : " (no bearer stored)"}`, secrets: bearer.secret ? [bearer.secret] : [],
      deliver: async (items, digest) => {
        // One POST per event even inside a batch: a webhook consumer wants
        // one structured record per event, not several folded into one text.
        for (const item of items) {
          const body = JSON.stringify({ event: item.kind, meter: item.meter, principal: item.principal, at: item.at, text: item.text });
          await send(fetcher, url, { method: "POST", headers, body }, [url]);
        }
      },
    });
  }
  return prepared;
}

/* -------------------------------------------------------------------------
 * Delivery.
 * ---------------------------------------------------------------------- */

function encodeItem(item: NotifyItem): string { return JSON.stringify(item); }

function decodeItem(row: NotifyDelivery): NotifyItem {
  try {
    const parsed = JSON.parse(row.text) as Partial<NotifyItem>;
    if (parsed && typeof parsed.text === "string") {
      return { id: row.event_id, source_health_event_id: typeof parsed.source_health_event_id === "string" ? parsed.source_health_event_id : undefined, kind: String(parsed.kind ?? "event"), meter: parsed.meter ?? null, principal: parsed.principal ?? null, at: String(parsed.at ?? row.created_at), text: parsed.text, window_key: typeof parsed.window_key === "string" ? parsed.window_key : undefined, delivery_identity: typeof parsed.delivery_identity === "string" ? parsed.delivery_identity : undefined, projection: projectionDetails(parsed.projection) };
    }
  } catch { /* A row written by an older build is still deliverable as text. */ }
  return { id: row.event_id, kind: "event", meter: null, principal: null, at: row.created_at, text: row.text };
}

function projectionDetails(value: unknown): ProjectionDetails | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Partial<ProjectionDetails>;
  if (typeof item.meter !== "string" || typeof item.principal !== "string" || typeof item.resets_at !== "string" || typeof item.window_key !== "string") return undefined;
  if (![item.window_minutes, item.burn_percent_per_hour, item.empty_in_seconds, item.reset_in_seconds].every((number) => typeof number === "number" && Number.isFinite(number))) return undefined;
  return item as ProjectionDetails;
}

function projectionSeconds(value: string): number | undefined {
  const matches = [...value.matchAll(/(\d+)\s*([dhms])/g)];
  if (!matches.length) return undefined;
  const scale: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };
  return matches.reduce((total, match) => total + Number(match[1]) * scale[match[2]]!, 0);
}

function projectionForEvent(store: HeadroomStore, event: HeadroomEvent, evidence: Observation[]): ProjectionDetails | undefined {
  const current = evidence.at(-1);
  const minutes = event.metadata?.window_minutes ?? current?.window?.minutes;
  const resetsAt = event.metadata?.resets_at ?? current?.resets_at;
  const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const created = Date.parse(event.created_at);
  const fallback = /^burning (\d+)%\/h, empty in (.+), reset in (.+)$/.exec(event.reason ?? "");
  const empty = event.metadata?.empty_in_seconds ?? (fallback ? projectionSeconds(fallback[2]) : undefined);
  const burn = event.metadata?.burn_percent_per_hour ?? (fallback ? Number(fallback[1]) : undefined);
  if (!event.meter_id || !event.principal_id || !minutes || !resetsAt || !Number.isFinite(reset) || !Number.isFinite(created) || empty === undefined || burn === undefined) return undefined;
  const resetIn = (reset - created) / 1_000;
  if (!Number.isFinite(empty) || !Number.isFinite(burn) || resetIn <= 0) return undefined;
  return { meter: event.meter_id, principal: event.principal_id, window_minutes: minutes, resets_at: resetsAt, window_key: store.windowKey(event.meter_id, minutes, resetsAt), burn_percent_per_hour: burn, empty_in_seconds: empty, reset_in_seconds: resetIn };
}

function projectionItem(store: HeadroomStore, event: HeadroomEvent, evidence: Observation[], siblings: Observation[]): NotifyItem | undefined {
  const projection = projectionForEvent(store, event, evidence);
  // A stall close to the reset remains visible in status and event history,
  // but is not worth a phone interruption. Strictly under 75% leaves a gap.
  if (!projection || projection.empty_in_seconds >= projection.reset_in_seconds * 0.75) return undefined;
  return { id: event.id, kind: event.kind, meter: event.meter_id, principal: event.principal_id, at: event.created_at, window_key: projection.window_key, delivery_identity: `pace_projection_conserve:${projection.window_key}:plain`, text: eventText(event, evidence, siblings), projection };
}

/** Overrides for a reset category take precedence over the reset_seen umbrella. A confirmed free reset (free-reset.ts) follows the same rules unless named itself. */
export function wantsEvent(event: HeadroomEvent, config: NotifyConfig): boolean {
  if (event.kind === "plan_changed" || event.kind === "exhausted_reported" || event.kind === "exhausted_cleared" || event.metadata?.credit_spent_on_free_plan === true) return true;
  const named = config.events.includes(event.kind); const freeReset = event.kind === "free_reset_used" && !event.meter_id?.endsWith(":credits");
  if (freeReset ? !event.metadata?.unscheduled || config.events_off.includes(event.kind) : event.kind !== "reset_seen") return !freeReset && named;
  if (freeReset && named && (config.events_on.includes(event.kind) || !PRESET_EVENTS[config.preset].includes(event.kind))) return true;
  const category = event.metadata?.unscheduled ? "reset_unscheduled"
    : event.metadata?.window_minutes === 300 ? "reset_scheduled_short"
    : event.metadata?.window_minutes === 10_080 ? "reset_scheduled_weekly" : "reset_seen";
  if (config.events_off.includes("reset_seen") || config.events_off.includes(category)) return false;
  if (category === "reset_scheduled_short") {
    return config.preset === "everything" || config.events_on.includes(category);
  }
  return config.events.includes(category) || config.events.includes("reset_seen") || category === "reset_seen" && config.preset === "everything";
}

/**
 * A synthetic item per hard window already at or above the threshold. The id
 * fires once at the first configured threshold per window, then at only the
 * next higher configured threshold. A window whose reset is unknown notifies
 * once and then stays quiet, which is the safe direction.
 */
export function thresholdItems(store: HeadroomStore, configured: number | readonly number[], latest: StoredObservation[] = store.latestPerWindow()): NotifyItem[] {
  const thresholds = [...new Set(typeof configured === "number" ? [configured] : configured)].sort((left, right) => left - right);
  const items: NotifyItem[] = [];
  for (const observation of latest) {
    const quantity = observation.quantity;
    if (observation.freshness !== "fresh" || quantity?.unit !== "percent") continue;
    if (observation.window?.enforcement !== "hard" || !observation.window.minutes) continue;
    const windowKey = store.windowKey(observation.meter_id, observation.window.minutes, observation.resets_at);
    const stateKey = `threshold_state:${observation.meter_id}:${observation.window.minutes}`;
    let state: { window?: string; last?: number } = {};
    try { state = JSON.parse(store.daemonState(stateKey) ?? "{}") as typeof state; } catch { /* replace malformed old state */ }
    if (state.window !== windowKey) state = { window: windowKey };
    const threshold = thresholds.find((candidate) => candidate > (state.last ?? -Infinity) && quantity.used >= candidate);
    if (threshold === undefined) { store.setDaemonState(stateKey, JSON.stringify(state)); continue; }
    store.setDaemonState(stateKey, JSON.stringify({ ...state, last: threshold }));
    items.push({
      // The per-window state normally prevents another item at this level.
      // Keeping the observation instant in the ID means the content guard is
      // still exercised if a future producer accidentally re-emits one.
      id: `threshold:${windowKey}:${threshold}:${observation.fetched_at}`,
      kind: "threshold", meter: observation.meter_id, principal: observation.principal_id, at: observation.fetched_at,
      window_key: windowKey, delivery_identity: `threshold:${windowKey}:${threshold}`,
      text: thresholdText(observation, threshold),
    });
  }
  return items;
}

function collectItems(store: HeadroomStore, config: NotifyConfig, discovered: HeadroomEvent[]): NotifyItem[] {
  const wanted = new Set(config.events);
  const siblings = store.latestPerWindow();
  const events = discovered.filter((event) => wantsEvent(event, config));
  const evidence = store.eventObservations(events);
  const items: NotifyItem[] = events.flatMap<NotifyItem>((event) => event.kind === "pace_projection_conserve"
    ? (projectionItem(store, event, evidence.get(event.id) ?? [], siblings) ?? [])
    : [eventItem(store, event, evidence.get(event.id), siblings)]);
  const thresholds = config.thresholds ?? (config.threshold_percent === null ? [] : [config.threshold_percent]);
  if (wanted.has("threshold") && thresholds.length) items.push(...thresholdItems(store, thresholds, siblings));
  return items;
}

/* -------------------------------------------------------------------------
 * Source-health hysteresis. AGY-style flapping (fail, recover a poll or two
 * later, fail again) produced one source_failed and one source_recovered
 * message per blip -- true to the store's event history, but not to what a
 * phone should interrupt for. The events table stays the complete, undamped
 * truth record (see store.ts's recordFailure/recoverWindowlessFailure); only
 * this layer holds a `source_failed` item back until the outage has actually
 * lasted, mirroring thresholdItems()'s own daemon-state-backed pattern.
 * ---------------------------------------------------------------------- */

interface PendingSourceHealth {
  /** The originating source_failed item's id, so a later, different outage on
   * the same meter is never mistaken for this one. */
  event_id: string;
  meter_id: string;
  /** The failure's semantic window. A null window is a whole-meter outage. */
  window: Observation["window"];
  /** The outage's own start (the source_failed event's `created_at`), not
   * when this poll happened to observe it -- duration is measured from here. */
  created_at: string;
  /** Distinct failed observations this outage has retained, including the
   * opening one. Unrelated notification passes never advance this. */
  polls: number;
  /** The source_failed event's last seen time at the last counted failure. */
  last_seen_at: string;
  /** The fully rendered source_failed item, held until promoted. */
  item: NotifyItem;
  /** The failure has been released once to the normal per-channel ledger.
   * Recovery eligibility reads each channel's sent ledger row instead. */
  promoted: boolean;
}

function sourceHealthPolicy(config: NotifyConfig): { minPolls: number; minMinutes: number } {
  return { minPolls: config.source_health_min_polls, minMinutes: config.source_health_min_minutes };
}

function sourceHealthWindow(value: unknown): Observation["window"] | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const window = value as Partial<NonNullable<Observation["window"]>>;
  return (window.kind === "rolling" || window.kind === "fixed" || window.kind === "count" || window.kind === "state")
    && (typeof window.minutes === "number" || window.minutes === null)
    && (window.enforcement === "hard" || window.enforcement === "soft")
    ? window as NonNullable<Observation["window"]> : undefined;
}

function sourceHealthStateKey(eventId: string, window: Observation["window"]): string {
  const scope = window ? `${window.kind}:${window.minutes ?? "none"}:${window.enforcement}` : "none";
  return `source_health:${encodeURIComponent(eventId)}:${encodeURIComponent(scope)}`;
}

function readSourceHealthPending(value: string): PendingSourceHealth | undefined {
  try {
    const parsed = JSON.parse(value) as Partial<PendingSourceHealth>;
    const item = parsed.item as Partial<NotifyItem> | undefined;
    // Pre-upgrade markers did not persist scope or last_seen_at. They remain
    // readable so an already-sent failure can still produce its recovery.
    const window = parsed.window === undefined ? null : sourceHealthWindow(parsed.window);
    if (typeof parsed.event_id === "string" && typeof parsed.meter_id === "string" && typeof parsed.created_at === "string"
      && typeof parsed.polls === "number" && window !== undefined
      && item && typeof item.id === "string" && typeof item.kind === "string" && typeof item.text === "string") {
      return {
        event_id: parsed.event_id, meter_id: parsed.meter_id, window, created_at: parsed.created_at,
        polls: parsed.polls, last_seen_at: typeof parsed.last_seen_at === "string" ? parsed.last_seen_at : parsed.created_at,
        item: item as NotifyItem, promoted: typeof parsed.promoted === "boolean" ? parsed.promoted : (parsed as { notified?: unknown }).notified === true,
      };
    }
  } catch { /* A malformed or pre-upgrade marker is dropped, not trusted. */ }
  return undefined;
}

function writeSourceHealthPending(store: HeadroomStore, pending: PendingSourceHealth, replaces?: string): void {
  const key = sourceHealthStateKey(pending.event_id, pending.window);
  store.setDaemonState(key, JSON.stringify(pending));
  if (replaces && replaces !== key) store.setDaemonState(replaces, "");
}

function clearSourceHealthPending(store: HeadroomStore, key: string): void {
  store.setDaemonState(key, "");
}

/** True once a pending outage's own poll count and elapsed duration both
 * clear the configured bars. `pending.polls` already reflects a distinct
 * failed observation (a brand new outage starts at 1). */
function sourceHealthQualifies(policy: { minPolls: number; minMinutes: number }, pending: PendingSourceHealth, now: Date): boolean {
  const parsed = Date.parse(pending.created_at);
  const elapsedMinutes = Number.isFinite(parsed) ? (now.getTime() - parsed) / 60_000 : Infinity;
  return pending.polls >= policy.minPolls && elapsedMinutes >= policy.minMinutes;
}

/**
 * Before this poll's newly discovered events are gated, advance an outage
 * only when its source_failed event's `last_seen_at` advanced too. The store
 * asks whether this exact failure/window is still open; a fresher sibling
 * window therefore cannot promote or retire it by accident.
 */
function promoteSourceHealth(store: HeadroomStore, config: NotifyConfig, now: Date): NotifyItem[] {
  const policy = sourceHealthPolicy(config);
  const promoted: NotifyItem[] = [];
  for (const { key, value } of store.sourceHealthPending()) {
    const pending = readSourceHealthPending(value);
    if (!pending) { clearSourceHealthPending(store, key); continue; }
    const outage = store.sourceHealthOpenOutage(pending.event_id);
    if (!outage) { clearSourceHealthPending(store, key); continue; }
    const current = { ...pending, meter_id: outage.meter_id, window: outage.window, created_at: outage.created_at };
    if (current.promoted || current.last_seen_at === outage.last_seen_at) {
      if (key !== sourceHealthStateKey(current.event_id, current.window)) writeSourceHealthPending(store, current, key);
      continue;
    }
    const advanced = { ...current, polls: current.polls + 1, last_seen_at: outage.last_seen_at };
    if (sourceHealthQualifies(policy, advanced, now)) {
      promoted.push(advanced.item);
      writeSourceHealthPending(store, { ...advanced, promoted: true }, key);
    } else writeSourceHealthPending(store, advanced, key);
  }
  return promoted;
}

/** Older builds did not persist source-health state. Recreate the failure's
 * original deterministic ledger ID from its event evidence so their sent
 * rows still authorize a later recovery after upgrade. */
function sourceHealthFailureDeliveryId(store: HeadroomStore, eventId: string): string {
  const event = store.eventById(eventId);
  if (!event) return eventId;
  const evidence = store.eventObservations([event]).get(event.id);
  const current = evidence?.at(-1);
  const minutes = event.metadata?.window_minutes ?? current?.window?.minutes;
  const resetsAt = event.metadata?.resets_at ?? current?.resets_at;
  return event.meter_id && minutes && resetsAt ? `source_failed:${store.windowKey(event.meter_id, minutes, resetsAt)}` : event.id;
}

/**
 * Holds every newly discovered `source_failed` item back until it (or a
 * carried-over predecessor via promoteSourceHealth() above) has lasted the
 * configured poll count and duration -- a `min_polls: 1, min_minutes: 0`
 * policy still delivers on this same poll, its own first. Drops a
 * `source_recovered` item unless the matching failure was actually notified
 * -- a flap that never qualified produces neither message. Every other item
 * passes through unchanged.
 */
function sourceHealthGate(store: HeadroomStore, config: NotifyConfig, items: NotifyItem[], now: Date): NotifyItem[] {
  const policy = sourceHealthPolicy(config);
  const kept = promoteSourceHealth(store, config, now);
  for (const item of items) {
    if ((item.kind !== "source_failed" && item.kind !== "source_recovered") || !item.meter) { kept.push(item); continue; }
    if (item.kind === "source_failed") {
      const eventId = item.source_health_event_id ?? item.id;
      const outage = store.sourceHealthOpenOutage(eventId);
      if (!outage) continue; // it recovered before this batch could be delivered
      const existing = store.sourceHealthPending().find((entry) => readSourceHealthPending(entry.value)?.event_id === eventId);
      if (existing) continue;
      const pending: PendingSourceHealth = {
        event_id: eventId, meter_id: outage.meter_id, window: outage.window, created_at: outage.created_at,
        polls: 1, last_seen_at: outage.last_seen_at, item, promoted: false,
      };
      if (sourceHealthQualifies(policy, pending, now)) { kept.push(item); writeSourceHealthPending(store, { ...pending, promoted: true }); }
      else writeSourceHealthPending(store, pending);
      continue;
    }
    const deliveryIds: string[] = [];
    for (const outage of store.sourceHealthOutagesRecoveredBy(item.source_health_event_id ?? item.id)) {
      const entry = store.sourceHealthPending().find((candidate) => readSourceHealthPending(candidate.value)?.event_id === outage.event_id);
      const pending = entry && readSourceHealthPending(entry.value);
      deliveryIds.push(pending?.item.id ?? sourceHealthFailureDeliveryId(store, outage.event_id));
      if (entry) clearSourceHealthPending(store, entry.key);
    }
    if (deliveryIds.length) kept.push({ ...item, source_health_failure_ids: [...new Set(deliveryIds)] });
  }
  return kept;
}

function eventItem(store: HeadroomStore, event: HeadroomEvent, evidence: Observation[] | undefined, siblings: Observation[]): NotifyItem {
  const current = evidence?.at(-1);
  const minutes = event.metadata?.window_minutes ?? current?.window?.minutes;
  const resetsAt = event.metadata?.resets_at ?? current?.resets_at;
  const window = event.meter_id && minutes ? store.windowKey(event.meter_id, minutes, resetsAt) : undefined;
  const planStage = event.kind === "plan_changed" ? event.metadata?.downgrade ? "downgrade" : event.metadata?.restored ? "restored" : "changed" : undefined;
  // A source outage is meter-scoped even when its first failed observation is
  // windowless and a later one has a vendor window. Its six-hour guard must
  // therefore not treat those two renderings as distinct failures. Catalog
  // facts have no meter/window, so the model id keeps two models introduced
  // to one principal in consecutive hourly checks from tripping the guard.
  const modelId = event.kind === "model_available" || event.kind === "model_retired" ? event.metadata?.model_id ?? event.reason ?? "unknown" : undefined;
  const identity = event.kind === "source_failed"
    ? `source_failed:${event.meter_id ?? event.principal_id ?? "none"}:outage`
    : `${event.kind}:${event.meter_id ?? event.principal_id ?? "none"}:${window ?? "none"}${planStage ? `:${planStage}` : ""}${modelId ? `:${modelId}` : ""}`;
  // A plan transition without a vendor reset, or a second free reset in one window, keeps its event identity: each is a distinct message.
  const id = event.meter_id && minutes && resetsAt && !(event.kind === "free_reset_used" && event.metadata?.unscheduled) ? `${event.kind}:${window}${planStage ? `:${planStage}` : ""}` : event.id;
  return { id, ...(event.kind === "source_failed" || event.kind === "source_recovered" ? { source_health_event_id: event.id } : {}), kind: event.kind, meter: event.meter_id, principal: event.principal_id, at: event.created_at, window_key: window, delivery_identity: identity, text: eventText(event, evidence, siblings) };
}

function projectionLedgerId(projection: ProjectionDetails, stage: "plain" | "escalation"): string {
  return `pace_projection:${projection.window_key}:${stage}`;
}

/** Admit a projection to the usual notification ledger only once per window
 * instance, then once more if it becomes materially worse. Source events are
 * intentionally never removed or deduplicated. */
function projectionDeliveryItems(store: HeadroomStore, channel: ChannelName, items: NotifyItem[]): NotifyItem[] {
  return items.flatMap((item) => {
    const projection = item.projection;
    if (!projection) return [item];
    const plain = store.notifyDelivery(projectionLedgerId(projection, "plain"), channel);
    if (!plain) return [{ ...item, id: projectionLedgerId(projection, "plain"), window_key: projection.window_key, delivery_identity: `pace_projection_conserve:${projection.window_key}:plain` }];
    const escalation = store.notifyDelivery(projectionLedgerId(projection, "escalation"), channel);
    const previous = decodeItem(plain).projection;
    const materiallyWorse = projection.empty_in_seconds < 6 * 3_600
      || previous !== undefined && projection.empty_in_seconds < previous.empty_in_seconds / 2;
    return !escalation && materiallyWorse ? [{ ...item, id: projectionLedgerId(projection, "escalation"), window_key: projection.window_key, delivery_identity: `pace_projection_conserve:${projection.window_key}:escalation` }] : [];
  });
}

/** Fold simultaneous projected-stall notices from separate meters of one
 * account into one concise phone message. */
function coalesceProjectionItems(items: NotifyItem[]): NotifyItem[] {
  const groups = new Map<string, NotifyItem[]>();
  for (const item of items) if (item.projection) groups.set(item.projection.principal, [...(groups.get(item.projection.principal) ?? []), item]);
  const grouped = new Set<string>();
  const result: NotifyItem[] = [];
  for (const item of items) {
    const projection = item.projection;
    const group = projection ? groups.get(projection.principal) : undefined;
    const meters = new Set(group?.map((candidate) => candidate.projection!.meter));
    if (!projection || !group || meters.size < 2) { result.push(item); continue; }
    if (grouped.has(projection.principal)) continue;
    grouped.add(projection.principal);
    result.push({ ...item, meter: null, text: projectionBatchText(projection.principal, group.map((candidate) => candidate.projection!)) });
  }
  return result;
}

function downgradeReminderItems(store: HeadroomStore, now: Date): NotifyItem[] {
  return store.planDowngrades().flatMap((downgrade) => {
    if (downgrade.acknowledged || now.getTime() < Date.parse(downgrade.since) + 24 * 3_600_000) return [];
    return [{
      id: `plan_downgrade_reminder:${downgrade.principal}:${downgrade.since}`,
      kind: "plan_downgrade_reminder", meter: `${downgrade.principal}:main`, principal: downgrade.principal, at: now.toISOString(),
      delivery_identity: `plan_downgrade_reminder:${downgrade.principal}:none`,
      text: planDowngradeText(downgrade.principal, downgrade.from, downgrade.to, downgrade.since, true),
    }];
  });
}

function deliveryIdentity(item: NotifyItem): string {
  return item.delivery_identity ?? `${item.kind}:${item.meter ?? item.principal ?? "none"}:none`;
}

const DELIVERY_GUARD_MS = 6 * 3_600_000;

/** Remove values that tick without adding a fact. The resulting text remains
 * human-readable, which makes the ledger useful when investigating a hold. */
export function stableNotificationText(text: string, stripUnchangedNow = false): string {
  return text
    .replace(/\bin\s+\d+(?:\s*(?:days?|hours?|minutes?|seconds?|[dhms]))(?:\s+\d+(?:\s*(?:days?|hours?|minutes?|seconds?|[dhms])))*\b/gi, "")
    .replace(/\b\d+\s+(?:seconds?|minutes?|hours?|days?)\s+ago\b/gi, "")
    .replace(/(\d{2}:\d{2}:\d{2})\.\d+(?=(?:Z|[+-]\d{2}:?\d{2})?\b)/g, "$1")
    .replace(stripUnchangedNow ? /\bnow\s+\d+(?:\.\d+)?%/gi : /$^/, "now <unchanged>%")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/([,;])\s*(?=\.|$)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function noNewInformation(previous: string, current: string): boolean {
  const nowPercent = /\bnow\s+(\d+(?:\.\d+)?)%/gi;
  const prior = [...previous.matchAll(nowPercent)].map((match) => match[1]);
  const next = [...current.matchAll(nowPercent)].map((match) => match[1]);
  const sameNow = prior.length === next.length && prior.every((value, index) => value === next[index]);
  return stableNotificationText(previous, sameNow) === stableNotificationText(current, sameNow);
}

/** Queue only a semantic first delivery. Event IDs are still the primary
 * dedupe mechanism; this is deliberately a second, time-bounded guard for
 * callers that accidentally manufacture different IDs for the same alert. */
function enqueueWithSafetyNet(store: HeadroomStore, channel: ChannelName, item: NotifyItem, now: Date): void {
  if (store.notifyDelivery(item.id, channel)) return;
  const prepared = { ...item, delivery_identity: deliveryIdentity(item) };
  const prior = prepared.meter && prepared.window_key
    ? store.notifyLastSentForWindow(channel, prepared.meter, prepared.window_key)
    : undefined;
  if (prior && noNewInformation(decodeItem(prior).text, prepared.text)) {
    store.notifySuppress(`suppressed:${item.id}`, channel, encodeItem(prepared), "no new information", now.toISOString());
    return;
  }
  const since = new Date(now.getTime() - DELIVERY_GUARD_MS).toISOString();
  if (store.notifySentSince(channel, prepared.delivery_identity!, since)) {
    store.notifySuppress(`suppressed:${item.id}`, channel, encodeItem(prepared), "suppressed: same event kind, meter and window was delivered within 6 hours", now.toISOString());
    return;
  }
  store.notifyEnqueue(item.id, channel, encodeItem(prepared), now.toISOString());
}

/** A recovery is meaningful only to channels that actually delivered one of
 * the failures it closes. Pending, suppressed, exhausted, disabled, and
 * later-added channels have no such sent ledger row and stay quiet. */
function sourceHealthItemForChannel(store: HeadroomStore, channel: ChannelName, item: NotifyItem): NotifyItem | undefined {
  if (item.kind !== "source_recovered") return item;
  const failures = item.source_health_failure_ids;
  if (!failures?.length) return undefined;
  return failures.some((id) => store.notifyDelivery(id, channel)?.status === "sent") ? item : undefined;
}

function bypassesQuietHours(item: NotifyItem): boolean {
  return item.kind === "plan_changed" && item.text.startsWith("🚨 PLAN DOWNGRADED:")
    || item.kind === "plan_changed" && item.text.startsWith("📈 plan restored")
    || item.kind === "plan_downgrade_reminder"
    || item.kind === "free_reset_used" && item.text === "🚨 A reset credit was just spent on the free plan";
}

async function logDisabledOnce(store: HeadroomStore, log: (message: string) => Promise<void>, channel: ChannelStatus): Promise<void> {
  const key = `notify_disabled:${channel.channel}`;
  if (store.daemonState(key) === channel.detail) return;
  store.setDaemonState(key, channel.detail);
  await log(`notify ${channel.channel} disabled: ${channel.detail}`);
}

/** Sends everything queued for one channel as a single message (one POST per
 * event for a webhook), then marks the rows. A failure costs every row in the
 * batch one attempt and is logged on the first failure and on the give-up,
 * never once per poll for as long as the outage lasts. */
async function flushChannel(store: HeadroomStore, channel: PreparedChannel, log: (message: string) => Promise<void>, now: Date, rows = store.notifyPending(channel.channel, MAX_ATTEMPTS), quiet = store.daemonState(`notify_quiet:${channel.channel}`) === "true"): Promise<number> {
  if (!rows.length) return 0;
  const ids = rows.map((row) => row.id);
  try {
    await channel.deliver(coalesceProjectionItems(rows.map(decodeItem)), quiet);
    store.setDaemonState(`notify_quiet:${channel.channel}`, "false");
    store.notifyDelivered(ids, now.toISOString());
    return rows.length;
  } catch (error: unknown) {
    const detail = scrubSecrets(error, channel.secrets);
    const firstFailure = rows.every((row) => row.attempts === 0);
    const exhausted = rows.filter((row) => row.attempts + 1 >= MAX_ATTEMPTS).length;
    store.notifyAttemptFailed(ids, detail, now.toISOString(), MAX_ATTEMPTS);
    if (firstFailure) await log(`notify ${channel.channel} failed for ${rows.length} event(s): ${detail}`);
    if (exhausted) await log(`notify ${channel.channel} gave up on ${exhausted} event(s) after ${MAX_ATTEMPTS} attempts: ${detail}`);
    return 0;
  }
}

export interface NotifyRun {
  configured: boolean;
  queued: number;
  sent: number;
  quiet: boolean;
  channels: ChannelStatus[];
}

/**
 * The daemon's per-poll notification pass. Events are read from the store
 * once, using durable discovery markers, and every (event, channel)
 * pair goes through the ledger, so nothing is delivered twice however often
 * this runs. Initialization skips existing history:
 * an operator who turns notifications on does not want a week of backlog.
 */
export function deliverNotifications(store: HeadroomStore, options: NotifyOptions = {}): Promise<NotifyRun> {
  const home = options.home ?? headroomHome();
  const active = running.get(home);
  if (active) return active;
  const task = runDelivery(store, { ...options, home }).finally(() => { running.delete(home); });
  running.set(home, task);
  return task;
}

/** One pass per Headroom home at a time. Two overlapping passes would both
 * read the same pending ledger rows before either marked them sent, and the
 * batch would go out twice. */
const running = new Map<string, Promise<NotifyRun>>();

async function evaluateCanary(store: HeadroomStore, options: NotifyOptions, home: string, now: Date, log: (message: string) => Promise<void>): Promise<HumanStaleAlert[]> {
  try {
    const accounts = options.canary?.accounts ?? await readAccountsOrEmpty();
    const staleAfterHours = options.canary?.staleAfterHours ?? (await readPolicy().catch(() => undefined))?.canary_stale_after_hours ?? 6;
    // lane_stale / lane_recovered go to the inbox only; the return value is
    // the plain-language 24h message owed to the normal channels.
    await runLaneCanary(store, { home, now, accounts, staleAfterHours, minIntervalMs: options.canary?.minIntervalMs, log });
    return pendingHumanAlerts(store, accounts, staleAfterHours, now);
  } catch (error: unknown) {
    await log(`stale-lane canary failed: ${scrubSecrets(error, [])}`).catch(() => undefined);
    return [];
  }
}

async function runDelivery(store: HeadroomStore, options: NotifyOptions): Promise<NotifyRun> {
  const now = options.now ?? new Date();
  const home = options.home ?? headroomHome();
  const log = options.log ?? ((message: string) => appendDaemonLog(message, home));
  // The stale-lane canary runs before, and independently of, the notify
  // config: it writes the inbox whether or not any channel exists or works.
  const humanAlerts = await evaluateCanary(store, options, home, now, log);
  const config = options.config ?? await readNotifyConfig(home);
  if (!config || !config.channels.length) return { configured: false, queued: 0, sent: 0, quiet: false, channels: [] };
  const channels = await prepareChannelsInternal(config, options);
  for (const channel of channels) if (!channel.ready) await logDisabledOnce(store, log, channel);
  const ready = channels.filter((channel) => channel.ready);
  const status = channels.map(({ channel, ready: isReady, detail }) => ({ channel, ready: isReady, detail }));
  if (!ready.length) return { configured: true, queued: 0, sent: 0, quiet: false, channels: status };
  // The 24h plain-language message goes straight into the ledger (once per
  // episode) but is sent like any other item, so quiet hours hold it.
  for (const alert of humanAlerts) {
    for (const channel of ready) {
      if (store.notifyDelivery(alert.id, channel.channel)) continue;
      store.notifyEnqueue(alert.id, channel.channel, encodeItem({ id: alert.id, kind: "usage_unreadable", meter: null, principal: alert.principal, at: now.toISOString(), text: alert.text, delivery_identity: alert.id }), now.toISOString());
    }
    markHumanAlertSent(store, alert, now);
  }
  const queued = store.enqueueNotificationEvents((events) => {
    const items = events === undefined ? [] : [...collectItems(store, config, events), ...downgradeReminderItems(store, now), ...(inQuietHours(config, now) ? [] : [...blockedWithResetItems(store, now), ...experimentItems(store, now)])];
    // Source-health hysteresis runs every pass, not just when this poll
    // discovered something new: a held source_failed is promoted (or a stuck
    // marker retired) purely by elapsed polls/time, independent of discovery.
    const gated = sourceHealthGate(store, config, items, now);
    for (const channel of ready) for (const candidate of gated) {
      const item = sourceHealthItemForChannel(store, channel.channel, candidate);
      if (!item) continue;
      for (const delivery of projectionDeliveryItems(store, channel.channel, [item])) enqueueWithSafetyNet(store, channel.channel, delivery, now);
    }
    return gated.length;
  });
  if (inQuietHours(config, now)) {
    let sent = 0;
    for (const channel of ready) {
      const urgent = store.notifyPending(channel.channel, MAX_ATTEMPTS).filter((row) => bypassesQuietHours(decodeItem(row)));
      sent += await flushChannel(store, channel, log, now, urgent, false);
      if (store.notifyPending(channel.channel, MAX_ATTEMPTS).length) store.setDaemonState(`notify_quiet:${channel.channel}`, "true");
    }
    return { configured: true, queued, sent, quiet: true, channels: status };
  }
  let sent = 0;
  for (const channel of ready) sent += await flushChannel(store, channel, log, now);
  return { configured: true, queued, sent, quiet: false, channels: status };
}

/* -------------------------------------------------------------------------
 * CLI.
 * ---------------------------------------------------------------------- */

export const NOTIFY_USAGE = [
  "Usage: headroom notify (configure [--dry-run] | --test | --last <n>)",
  "       headroom notify --text \"<message>\" [--kind <slug>] [--every <minutes>] [--ignore-quiet-hours]",
  "  --text exits 0 sent, 1 no channel or all failed, 2 usage error, 3 suppressed by the per-kind rate limit, 4 deferred by quiet hours",
].join("\n");

const KIND_PATTERN = /^[a-z0-9-]{1,40}$/;

export interface TextArgs { text: string; kind: string; titled: boolean; everyMinutes: number; ignoreQuiet: boolean; }

export function parseTextArgs(argv: string[]): TextArgs {
  const values: Record<string, string> = {};
  let ignoreQuiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--ignore-quiet-hours") { ignoreQuiet = true; continue; }
    if (flag !== "--text" && flag !== "--kind" && flag !== "--every") throw new Error(`unknown argument ${flag}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    values[flag] = value;
    i += 1;
  }
  const text = values["--text"];
  if (!text?.trim()) throw new Error("--text needs a non-empty message");
  const kind = values["--kind"] ?? "custom";
  if (!KIND_PATTERN.test(kind)) throw new Error("--kind must match [a-z0-9-]{1,40}");
  const every = values["--every"] === undefined ? 60 : Number(values["--every"]);
  if (!Number.isInteger(every) || every < 0) throw new Error("--every takes a whole number of minutes");
  return { text, kind, titled: values["--kind"] !== undefined, everyMinutes: every, ignoreQuiet };
}

/** One free-text message through every configured channel, direct (no daemon).
 * The per-kind rate limit lives in daemon_state so it survives restarts. A
 * quiet-hours deferral does not touch it. Exit: 0 sent, 1 nothing sent,
 * 3 suppressed, 4 deferred. */
export async function notifyText(args: TextArgs, options: NotifyOptions = {}): Promise<number> {
  const home = options.home ?? headroomHome();
  const config = options.config ?? await readNotifyConfig(home);
  if (!config || !config.channels.length) { console.log(`No [notify] channels in ${join(home, "policy.toml")}. See docs/notifications.md.`); return 1; }
  const now = options.now ?? new Date();
  const store = await HeadroomStore.open(home);
  try {
    const key = `notify_text:${args.kind}`;
    const last = store.daemonState(key);
    if (last) {
      const ago = now.getTime() - new Date(last).getTime();
      if (ago < args.everyMinutes * 60_000) { console.log(`suppressed: last ${args.kind} notice ${Math.max(0, Math.floor(ago / 60_000))}m ago`); return 3; }
    }
    if (!args.ignoreQuiet && inQuietHours(config, now)) {
      const end = config.quiet_hours!.end;
      console.log(`deferred: quiet hours until ${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`);
      return 4;
    }
    const channels = await prepareChannelsInternal(config, options);
    const secrets = channels.flatMap((channel) => channel.secrets);
    const body = scrubSecrets(args.titled ? `🚨 ${args.kind}\n${args.text}` : args.text, secrets).slice(0, CHUNK_LIMIT);
    const stamp = now.toISOString();
    let sent = 0;
    for (const channel of channels) {
      if (!channel.ready) { console.log(`${channel.channel.padEnd(8)} disabled  ${channel.detail}`); continue; }
      const id = `text:${args.kind}:${stamp}`;
      const item: NotifyItem = { id, kind: `text:${args.kind}`, meter: null, principal: null, at: stamp, text: body };
      store.notifyEnqueue(id, channel.channel, encodeItem(item), stamp);
      const row = store.notifyDelivery(id, channel.channel);
      try {
        await channel.deliver([item]);
        if (row) store.notifyDelivered([row.id], stamp);
        console.log(`${channel.channel.padEnd(8)} sent      ${channel.detail}`);
        sent += 1;
      } catch (error: unknown) {
        const detail = scrubSecrets(error, channel.secrets);
        if (row) store.notifyAttemptFailed([row.id], detail, stamp, 1);
        console.log(`${channel.channel.padEnd(8)} failed    ${detail}`);
      }
    }
    if (sent) store.setDaemonState(key, stamp);
    store.audit("cli", "notify", null, sent ? "ok" : "failed");
    return sent ? 0 : 1;
  } finally { store.close(); }
}

/** Sends one message per configured channel and reports what happened.
 * Deliberately outside the ledger: a test message is not an event, and must
 * not be able to suppress a real delivery through the dedupe. */
export async function notifyTest(options: NotifyOptions = {}): Promise<number> {
  const home = options.home ?? headroomHome();
  const config = options.config ?? await readNotifyConfig(home);
  if (!config || !config.channels.length) { console.log(`No [notify] channels in ${join(home, "policy.toml")}. See docs/notifications.md.`); return 1; }
  const now = options.now ?? new Date();
  const channels = await prepareChannelsInternal(config, options);
  const item: NotifyItem = { id: `test:${now.toISOString()}`, kind: "test", meter: null, principal: null, at: now.toISOString(), text: "🔔 Headroom test\nNotifications are ready." };
  let failures = 0;
  for (const channel of channels) {
    if (!channel.ready) { console.log(`${channel.channel.padEnd(8)} disabled  ${channel.detail}`); failures += 1; continue; }
    try { await channel.deliver([item]); console.log(`${channel.channel.padEnd(8)} sent      ${channel.detail}`); }
    catch (error: unknown) { console.log(`${channel.channel.padEnd(8)} failed    ${scrubSecrets(error, channel.secrets)}`); failures += 1; }
  }
  return failures === channels.length ? 1 : 0;
}

export function formatLedger(rows: NotifyDelivery[]): string[] {
  return rows.map((row) => {
    const text = decodeItem(row).text;
    const detail = row.status === "sent" || !row.detail ? "" : `  ${storedDeliveryError(row.detail)}`;
    return clean(`${row.updated_at}  ${row.channel.padEnd(8)}  ${row.status.padEnd(7)}  ${row.attempts}  ${text.length > 80 ? `${text.slice(0, 77)}...` : text}${detail}`);
  });
}

export async function notifyLast(limit: number, home?: string): Promise<number> {
  const store = await HeadroomStore.open(home);
  try {
    const rows = store.notifyLedger(limit);
    store.audit("cli", "notify", null, "ok");
    if (!rows.length) { console.log("No notifications delivered yet."); return 0; }
    for (const line of formatLedger(rows)) console.log(line);
    return 0;
  } finally { store.close(); }
}

export async function notifyCommand(argv: string[]): Promise<number> {
  if (argv[0] === "configure") return (await import("./notify-configure.js")).configureNotifications(argv.slice(1));
  if (argv.includes("--text")) {
    let args: TextArgs;
    try { args = parseTextArgs(argv); } catch (error: unknown) { console.error(`${(error as Error).message}\n${NOTIFY_USAGE}`); return 2; }
    return notifyText(args);
  }
  if (argv.includes("--test")) return notifyTest();
  const at = argv.indexOf("--last");
  if (at >= 0) {
    const limit = argv[at + 1] === undefined ? 20 : Number(argv[at + 1]);
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1000) throw new Error("--last takes a whole number of rows, 1 through 1000");
    return notifyLast(limit);
  }
  throw new Error(NOTIFY_USAGE);
}
