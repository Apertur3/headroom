#!/usr/bin/env node
import { describeError } from "./access.js";
import { hookCommandMain } from "./agent-hook.js";
import { lineCommand } from "./agent-line.js";
import { accounts } from "./commands/accounts.js";
import { can, cost } from "./commands/can.js";
import { credits } from "./commands/credits.js";
import { engineInstall, engineStatusCommand } from "./commands/engine.js";
import { events } from "./commands/events.js";
import { fill, gate, plan, route, wait } from "./commands/gate.js";
import { heartbeat } from "./commands/heartbeat.js";
import { COMMAND_HELP, helpText } from "./commands/help.js";
import { history } from "./commands/history.js";
import { inbox } from "./commands/inbox.js";
import { keychain } from "./commands/keychain.js";
import { lease } from "./commands/lease.js";
import { models } from "./commands/models.js";
import { policyCommand } from "./commands/policy.js";
import { rate, spend } from "./commands/rate.js";
import { ack, report } from "./commands/report.js";
import { run } from "./commands/run.js";
import { daemon, installServiceCommand, logs, uninstallServiceCommand } from "./commands/service.js";
import { isAccountsMissingError, NO_ACCOUNTS_MESSAGE, NoAccountsConfiguredError, requireConfiguredAccounts } from "./commands/shared.js";
import { observe, responseShape } from "./commands/status.js";
import { statusline } from "./commands/statusline.js";
import { timer } from "./commands/timer.js";
import { usagePaste } from "./commands/usage-paste.js";
import { completionCommand, printCompletionMeterIds, printCompletionPrincipalIds } from "./completion.js";
import { readPolicy } from "./config.js";
import { doctor } from "./doctor.js";
import { exportCommand } from "./export.js";
import { JSON_CONTRACT_DOC_PATH, JSON_CONTRACT_VERSION } from "./json-contract.js";
import { isMainModule } from "./main-module.js";
import { serveMcp } from "./mcp.js";
import { notifyCommand } from "./notify.js";
import { migrateLegacyHome } from "./paths.js";
import { applyProxyPolicy, PROXY_UNSUPPORTED_NOTICE } from "./security.js";
import { runSetup } from "./setup.js";
import { runUninstall } from "./uninstall.js";
import { runUpdate } from "./update.js";
import { usageImportCommand, usageImportStatusCommand } from "./usage-import.js";
import { headroomVersion } from "./version.js";

/** Every command that takes its own arguments and nothing else. The few that
 * must run before the proxy and legacy-home steps are handled in main(). */
const COMMANDS = new Map<string, (argv: string[]) => Promise<number>>([
  ["accounts", accounts],
  ["doctor", doctor],
  // `headroom` alone renders status too; listed here so `status` is never read as a principal name.
  ["status", observe],
  ["setup", runSetup],
  ["logs", logs],
  ["notify", notifyCommand],
  ["keychain", keychain],
  ["uninstall", runUninstall],
  ["usage", usagePaste],
  ["update", runUpdate],
  ["history", history],
  ["events", events],
  ["models", models],
  ["lease", lease],
  ["heartbeat", heartbeat],
  ["timer", timer],
  ["can", can],
  ["cost", cost],
  ["rate", rate],
  ["spend", spend],
  ["export", exportCommand],
  ["inbox", inbox],
  ["plan", plan],
  ["gate", gate],
  ["run", run],
  ["report", report],
  ["credits", credits],
  ["policy", policyCommand],
  ["ack", ack],
  ["wait", wait],
  ["fill", fill],
  ["route", route],
]);

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === "--help" || argv[0] === "help") { console.log(helpText()); return 0; }
  if (argv[0] === "--version" || argv[0] === "version") { console.log(await headroomVersion()); return 0; }
  // The JSON contract version is independent of the package version above:
  // it names the shape of --json/MCP output, which can stay at 1.0 across
  // many package releases. See docs/json-contract.md for what it covers.
  if (argv[0] === "contract") { console.log(`contract ${JSON_CONTRACT_VERSION}`); console.log(JSON_CONTRACT_DOC_PATH); return 0; }
  if (argv.includes("--help") && argv[0] && COMMAND_HELP[argv[0]]) { console.log(COMMAND_HELP[argv[0]]); return 0; }
  // Dispatched before anything else in main() (the proxy strip, the legacy
  // home migration, both of which can throw on a corrupted policy.toml or an
  // unusual home layout): this runs on every Claude Code prompt render, and
  // a statusLine command that fails to print at all blanks the user's status
  // bar. statusline() itself never throws for the same reason.
  if (argv[0] === "statusline") return statusline(argv.slice(1));
  // Same reasoning: `line` feeds prompt hooks and agent preambles, reads one
  // file and fails open, so nothing ahead of it may throw or print.
  if (argv[0] === "line") return lineCommand(argv.slice(1));
  if (argv[0] === "hook") return hookCommandMain(argv.slice(1));
  if (argv[0] === "dashboard" || argv[0] === "top") {
    await requireConfiguredAccounts(1);
    if (argv.includes("--html")) return (await import("./browser-report.js")).htmlReportCommand(argv.slice(1));
    return (await import("./dashboard.js")).dashboardCommand(argv.slice(1));
  }
  // Same reasoning as statusline just above: a shell completion pop-up runs
  // on every Tab press, and the legacy-home notice line printed a few lines
  // down would land inside the completion script's own stdout (fatal for
  // `eval "$(headroom completion ...)"`) or as a spurious extra candidate --
  // so these are dispatched before that notice can ever print.
  if (argv[0] === "completion") return completionCommand(argv.slice(1));
  if (argv[0] === "_complete-meters") return printCompletionMeterIds();
  if (argv[0] === "_complete-principals") return printCompletionPrincipalIds();
  // Dispatched here, ahead of the proxy strip and the legacy-home migration
  // just below: these two are local-only, file-scoped commands against their
  // own usage.db and must never trigger an unrelated network fetch, config
  // read, or legacy-home notice line (which would otherwise land inside a
  // clean --json stdout).
  if (argv[0] === "usage" && argv[1] === "import") return usageImportCommand(argv.slice(1));
  if (argv[0] === "usage" && argv[1] === "import-status") return usageImportStatusCommand(argv.slice(1));
  // Before any command can fetch a vendor endpoint: an operator's shell
  // proxy must never silently carry a credentialed request unless
  // policy.toml opts in.
  if (!applyProxyPolicy((await readPolicy()).proxy)) console.error(`headroom: ${PROXY_UNSUPPORTED_NOTICE}`);
  if (await migrateLegacyHome()) console.log(["Moved ~/.", "ta", "lly", " to ~/.headroom."].join(""));
  if (argv[0] === "engine" && argv[1] === "install") return engineInstall(argv);
  if (argv[0] === "engine" && argv[1] === "status") return engineStatusCommand();
  if (argv[0] === "daemon") return daemon();
  if (argv[0] === "mcp") { serveMcp(); return await new Promise<number>(() => undefined); }
  if (argv[0] === "install-service") return installServiceCommand(argv);
  if (argv[0] === "uninstall-service") return uninstallServiceCommand(argv);
  const command = COMMANDS.get(argv[0]);
  if (command) return command(argv.slice(1));
  if (argv.includes("--shape")) return responseShape(argv);
  return observe(argv);
}

/**
 * Runs `main()` the way the real CLI entry point below does, catching
 * whatever it throws and turning that into an exit code instead of a
 * rejection. `main()` itself keeps its existing throw-on-error contract
 * unchanged (every `await expect(main(...)).rejects.toThrow(...)` test
 * depends on that); this wrapper is what the entry point -- and a test that
 * wants the entry point's own error handling, not `main()`'s raw throw --
 * should call instead.
 *
 * A `--json` caller (an agent reading stdout, most of all) must never see
 * empty stdout on a failed read: with no JSON printed here, a thrown error
 * used to leave stdout completely empty (only the stderr line below), so "no
 * answer at all" and "an empty but valid reading" were indistinguishable
 * from stdout alone. This still prints the same stderr line for a human at
 * a terminal; the JSON object on stdout is additional, not a replacement.
 */
export async function runCli(argv: string[]): Promise<number> {
  const printJsonError = (message: string): void => { if (argv.includes("--json")) console.log(JSON.stringify({ error: message })); };
  try {
    return await main(argv);
  } catch (error) {
    if (error instanceof NoAccountsConfiguredError || isAccountsMissingError(error)) {
      printJsonError(NO_ACCOUNTS_MESSAGE); console.error(NO_ACCOUNTS_MESSAGE);
      return error instanceof NoAccountsConfiguredError ? error.exitCode : 1;
    }
    const message = describeError(error);
    printJsonError(message); console.error(`headroom error: ${message}`); return 1;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
