import { describeServiceStart, installAndStartService, installService, uninstallService } from "../service.js";
import { DAEMON_POST_STOP_EXIT_MS, DAEMON_STOP_DEADLINE_MS } from "../daemon-stop.js";
import { HeadroomDaemon } from "../daemon.js";
import { socketPath } from "../daemon-socket.js";
import { appendDaemonLog, tailDaemonLog } from "../logs.js";
import { clean, safeError } from "../security.js";

export async function daemon(): Promise<number> {
  const instance = await HeadroomDaemon.create();
  await instance.start();
  await appendDaemonLog(`daemon started; listening on ${socketPath()}`);
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return; // a signal and a shutdown request (or two signals) share one stop()
      stopping = true;
      // stop() itself is bounded (each drain is capped), but nothing else may keep a process that was
      // asked to stop alive forever: exit on our own if it has not finished. unref'd, so it never
      // holds the process open by itself.
      setTimeout(() => { void appendDaemonLog(`daemon stop did not finish within ${DAEMON_STOP_DEADLINE_MS / 1000}s; exiting`).finally(() => process.exit(1)); }, DAEMON_STOP_DEADLINE_MS).unref();
      void instance.stop().then(() => appendDaemonLog("daemon stopped"), (error: unknown) => appendDaemonLog(`daemon stop failed: ${safeError(error)}`)).finally(resolve);
    };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    // The authenticated `shutdown` request: the clean stop on Windows, where no signal can be handled.
    void instance.shutdownRequested.then(stop);
  });
  // The pipe and the store are closed; a lingering handle (a keep-alive HTTP socket) must not keep
  // the pipe owner's process around, or a Task Scheduler /Run right after would be ignored.
  setTimeout(() => process.exit(0), DAEMON_POST_STOP_EXIT_MS).unref();
  return 0;
}

export async function logs(argv: string[]): Promise<number> {
  if (argv.length > 2 || (argv[0] && argv[0] !== "--tail")) throw new Error("Usage: headroom logs [--tail 50]");
  const requested = argv[0] === "--tail" ? Number(argv[1]) : 50;
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > 10_000) throw new Error("--tail must be a whole number from 1 through 10000");
  const output = await tailDaemonLog(requested);
  if (output) console.log(output.split("\n").map(clean).join("\n"));
  return 0;
}

export async function installServiceCommand(argv: string[]): Promise<number> {
  const flags = argv.slice(1);
  if (flags.some((flag) => flag !== "--dry-run" && flag !== "--no-start")) throw new Error("Usage: headroom install-service [--dry-run] [--no-start]");
  const dryRun = flags.includes("--dry-run");
  // By default the service is also loaded and started; --no-start (and --dry-run) keep the
  // write-only behaviour and print the command to load it by hand.
  if (!dryRun && !flags.includes("--no-start")) {
    const started = await installAndStartService();
    describeServiceStart(started).forEach((line) => console.log(line));
    console.log(`The service will run: ${started.install?.runtime ?? process.execPath} ${started.install?.script ?? process.argv[1]} daemon`);
    // Never exit 0 on macOS or Linux when the daemon is not up (Windows keeps its exit code).
    return process.platform !== "win32" && (started.state === "not-loaded" || started.state === "unconfirmed") ? 1 : 0;
  }
  const result = await installService(process.argv[1], process.platform, undefined, process.execPath, dryRun);
  console.log(`${result.dryRun ? "would write" : "wrote"} ${result.path}\nTo load it: ${result.command}`);
  // Names the exact executable and script the service will run, so a
  // maintainer installing from a repo checkout (rather than a global npm
  // install) can see up front which build the background daemon is now
  // bound to.
  console.log(`The service will run: ${result.runtime} ${result.script} daemon`);
  if (result.dryRun) console.log(`\n${result.contents}`);
  return 0;
}

export async function uninstallServiceCommand(argv: string[]): Promise<number> {
  if (argv.length > 2 || (argv[1] && argv[1] !== "--dry-run")) throw new Error("Usage: headroom uninstall-service [--dry-run]");
  const result = await uninstallService(process.platform, undefined, argv[1] === "--dry-run");
  console.log(`${result.dryRun ? "would remove" : "removed"} ${result.path}\nTo unload it: ${result.command}`); return 0;
}
