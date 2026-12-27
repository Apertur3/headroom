import { HOOK_USAGE } from "../agent-hook.js";
import { LINE_USAGE } from "../agent-line.js";
import { COMPLETION_HELP } from "../completion.js";
import { EXPORT_HELP } from "../export.js";
import { NOTIFY_USAGE } from "../notify.js";
import { USAGE_IMPORT_HELP, USAGE_IMPORT_STATUS_HELP } from "../usage-import.js";
import { PLAN_IMPORT_HELP } from "./gate.js";
import { HEARTBEAT_HELP, INBOX_HELP, INBOX_SEND_HELP, MODELS_HELP, TIMER_HELP } from "./options.js";
import { POLICY_USAGE } from "./policy.js";
import { SPEND_HELP } from "./rate.js";
import { STATUS_HELP } from "./status.js";
import { USAGE_PASTE_HELP } from "./usage-paste.js";

/** One line per top-level command for `headroom --help` / `headroom help`. */
export const COMMAND_LIST: ReadonlyArray<readonly [string, string]> = [
  ["status", "Print the current meters (the default; grouped for a terminal, one dense line per meter in a pipe)"],
  ["dashboard (top)", "Live terminal dashboard from cached readings, with pause, events, and leases (--html <path> writes standalone HTML report)"],
  ["can <action-class>", "Check whether an action class can consume its meters, per routing.toml"],
  ["events", "List reset and free-reset events"],
  ["models", "List every model id seen in a vendor's own model catalog, with first_seen (and retired_at once a vendor drops one)"],
  ["history <meter>", "List stored observations for one meter"],
  ["lease start|list|end", "Reserve, list, or release a meter lease"],
  ["heartbeat", "Record or refresh an orchestrator's heartbeat lease with the daemon (or --stop it, or list every registered one)"],
  ["timer set|list|clear", "Register, list, or clear a named daemon-held wake-up, delivered as one inbox entry when due"],
  ["cost [<action-class>]", "Print the learned median/IQR/sample-count spent percent per action class"],
  ["rate", "Burn in percent per hour over a recent window, and ETA to the limit"],
  ["spend", "Per-owner attributed spend on a shared meter, from the spend ledger"],
  ["export", "Export observations, events, the spend ledger, and leases for a period as JSON or CSV"],
  ["inbox", "Read this session's hand-off messages, or send one to another session"],
  ["plan", "Points available per remaining 5h window, banked resets, and the plan line to hold (plan import <file> loads a budget plan)"],
  ["gate", "Pre-dispatch check: do these points fit the current window (and the plan)"],
  ["run", "Gate, lease, and launch one command as an atomic dispatch"],
  ["report", "Record or clear a vendor-reported exhausted meter"],
  ["credits", "Record, clear, or list banked reset credits"],
  ["policy", "Show effective reserves and their metadata, or set/clear a dated, reasoned reserve or freeze_reserve_pct"],
  ["ack plan", "Acknowledge a principal plan downgrade before dispatching again"],
  ["wait", "Block until a meter's window resets, or --max elapses"],
  ["fill", "How many more lanes (and which action classes) fit before a window's unspent points are lost at reset"],
  ["route", "Pick the principal with the most headroom for an action class, and print its launch environment"],
  ["accounts discover|enable|disable", "Scan for accounts, or park/re-enable one configured principal"],
  ["doctor", "Diagnose the installation: principals, credentials, daemon, config (--bundle [path] writes a redacted report for a GitHub issue)"],
  ["setup", "One-shot interactive setup: discovery, doctor, Keychain grant, service, MCP registration, agent quota line"],
  ["keychain grant", "macOS: check that the Claude credential is readable (no dialog)"],
  ["install-service", "Install the daemon as a launchd/systemd/Task Scheduler service"],
  ["uninstall-service", "Remove the installed daemon service"],
  ["uninstall", "Reverse setup: stop/remove the service, remove the Claude Code MCP registration, optionally delete the Headroom home (--home), and print the npm uninstall command"],
  ["daemon", "Run the daemon in the foreground (an installed service does this for you)"],
  ["mcp", "Run the MCP server over stdio"],
  ["engine install", "Install the optional native sensing engine"],
  ["engine status", "Show whether the native and upstream engines are installed"],
  ["logs", "Print the tail of the daemon log"],
  ["notify", "Configure notifications, send a test message, or show the delivery ledger"],
  ["line", "Print the one-line quota status the daemon writes after each poll (STALE with its age when old; never exits non-zero)"],
  ["hook install|uninstall|status", "Add or remove the Claude Code prompt hook that puts the quota line in every prompt (--agent claude)"],
  ["statusline", "Read Claude Code's statusLine JSON from stdin, snapshot it as a zero-auth source, and print a compact bar (--render for the full line)"],
  ["usage", "Turn a pasted Claude Code /usage panel into observations (--paste from stdin, --clipboard from the clipboard); or import numeric usage counters from a transcript file (import, import-status)"],
  ["update", "Check the npm registry for a newer headroomd and install it (--notes, --dry-run)"],
  ["version", "Print the Headroom version"],
  ["contract", "Print the JSON contract version and where it is documented"],
  ["completion <bash|zsh|fish|pwsh>", "Print a shell completion script for the given shell"],
];

/** Usage text for `headroom <command> --help`, keyed by the command's first token. */
export const COMMAND_HELP: Readonly<Record<string, string>> = {
  status: STATUS_HELP,
  dashboard: "Usage: headroom dashboard (alias: top) [--interval <s>] [--once] [--no-color] [--verbose] [--ascii] [--html <path>] [--force]",
  can: "Usage: headroom can <action-class> --owner <name> [--allow-unknown] [--expect <percent>] [--lease] [--ttl 30m] [--json]",
  events: "Usage: headroom events [--since 24h] [--table]",
  models: MODELS_HELP,
  history: "Usage: headroom history <meter> [--since 24h]",
  lease: [
    "Usage: headroom lease <start|end|list>",
    "  start: headroom lease start --owner <name> --meter <meter_id> [--expect <percent>] [--ttl 30m] [--note ...] [--class <action-class>]",
    "  end:   headroom lease end <id> --owner <name> [--force]",
    "  list:  headroom lease list [--json]",
  ].join("\n"),
  heartbeat: HEARTBEAT_HELP,
  timer: TIMER_HELP,
  cost: "Usage: headroom cost [<action-class>] [--json]",
  rate: "Usage: headroom rate [--meter <meter_id>] [--owner <name>] [--minutes 30] [--window 10m] [--json]",
  spend: SPEND_HELP,
  export: EXPORT_HELP,
  inbox: [INBOX_HELP, `  send: ${INBOX_SEND_HELP}`].join("\n"),
  plan: [
    "Usage: headroom plan --meter <meter_id> --until reset [--reserve <percent>] [--target <points>] [--json]",
    `  import: ${PLAN_IMPORT_HELP}`,
  ].join("\n"),
  gate: "Usage: headroom gate --need 5h:<N> [--need wk:<N>] (--meter <meter_id> | --class <action-class> | --model <slug>) --owner <name> [--plan] [--plan-share <N>] [--reserve <N>] [--cap <N>] [--duration <minutes>] [--allowance pro_rata|fill] [--json]",
  run: "Usage: headroom run --meter <meter_id> --need <window>:<points> [--need ...] --owner <name> [--class <action-class>] [--cap <N>] [--duration <minutes>] [--allowance pro_rata|fill] [--ttl 3h] [--json] -- <command> [args...]",
  report: "Usage: headroom report --meter <meter_id> (--exhausted [--until <iso or vendor date>] | --recovered) [--note <text>]",
  credits: [
    "Usage: headroom credits [--json]",
    "  set:   headroom credits set --principal <name> --available <n> --expires <YYYY-MM-DD or ISO instant> [--json]",
    "  clear: headroom credits clear --principal <name> [--json]",
  ].join("\n"),
  policy: POLICY_USAGE,
  ack: "Usage: headroom ack plan <principal>",
  wait: "Usage: headroom wait --meter <meter_id> --until-reset [--max 6h]",
  fill: "Usage: headroom fill --meter <meter_id> --until-reset [--lane-cost <percent>] [--weekly-reserve <percent>] [--plan-share <N>] [--class <action-class>] [--duration <minutes>] [--allowance pro_rata|fill] --owner <name> [--json]",
  route: "Usage: headroom route --class <action-class> --owner <name> [--allow-unknown] [--json]",
  accounts: "Usage: headroom accounts <discover|enable|disable> [<name>]",
  doctor: "Usage: headroom doctor [--bundle [path]]",
  setup: "Usage: headroom setup [--yes] [--dry-run] [--skip-service] [--skip-mcp] [--hook]",
  keychain: "Usage: headroom keychain grant [--principal <claude-principal>] [--use-this-build]",
  "install-service": "Usage: headroom install-service [--dry-run] [--no-start]",
  "uninstall-service": "Usage: headroom uninstall-service [--dry-run]",
  uninstall: "Usage: headroom uninstall [--home] [--yes] [--dry-run]",
  daemon: "Usage: headroom daemon",
  mcp: "Usage: headroom mcp",
  engine: "Usage: headroom engine <install|status> [--pin]",
  logs: "Usage: headroom logs [--tail 50]",
  notify: NOTIFY_USAGE,
  line: LINE_USAGE,
  hook: HOOK_USAGE,
  statusline: "Usage: headroom statusline [--render] [--style compact|full] [--meters <m1,m2>] [--color] [--chain <command>]",
  usage: [USAGE_PASTE_HELP, `  import: ${USAGE_IMPORT_HELP}`, `  import-status: ${USAGE_IMPORT_STATUS_HELP}`].join("\n"),
  update: "Usage: headroom update [--notes] [--dry-run] [--yes]",
  version: "Usage: headroom version (or: headroom --version)",
  contract: "Usage: headroom contract",
  completion: COMPLETION_HELP,
};

export function helpText(): string {
  const width = Math.max(...COMMAND_LIST.map(([name]) => name.length));
  return [
    "Usage: headroom [command] [options]",
    "",
    "Commands:",
    ...COMMAND_LIST.map(([name, summary]) => `  ${name.padEnd(width)}  ${summary}`),
    "",
    "Run `headroom <command> --help` for usage on one command.",
  ].join("\n");
}
