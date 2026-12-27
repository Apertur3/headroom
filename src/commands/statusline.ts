import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatStatuslineBar, snapshotFromStatuslinePayload, statuslineProfile, writeSnapshotLocked } from "../adapters/claude-statusline.js";
import { readAccountsOrEmpty } from "../registry.js";
import { safeOutputDirectory } from "../security.js";
import { parseRenderOptions, renderedStatusline } from "../statusline-render.js";
import { safeHeadroomDirectory } from "../store-files.js";
import { isAccountEnabled, isLocalAccount, type ProviderAccount } from "../types.js";
import { readStdinText } from "./shared.js";

/** Runs the operator's own prior statusLine command (--chain), feeding it the
 * exact same stdin payload headroom itself received, and returns its stdout
 * verbatim -- headroom still snapshots the reading (the caller does that
 * before calling this) without silently replacing an existing statusline
 * setup Claude Code only lets one command own. */
function runChainCommand(command: string, stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", () => resolve(out));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

/**
 * Meant to be configured as Claude Code's own `statusLine` command (see
 * docs/quickstart.md): reads the JSON object Claude Code renders on every
 * prompt, containing `rate_limits.five_hour`/`rate_limits.seven_day` (and
 * possibly other model-scoped buckets), snapshots it to
 * `<HEADROOM_HOME>/statusline/<profile>.json` for the statusline adapter to
 * read as a zero-auth Claude source, and prints a compact one-line bar for
 * Claude Code's own status bar. `--chain <command>` runs an existing
 * statusLine command with the same stdin and prints its output instead, so
 * adopting headroom does not require giving up a prior custom statusline.
 * Never fails to print a line: a statusLine command that errors blanks the
 * user's prompt bar.
 *
 * `--render` prints the fuller line instead: the session's own two numbers
 * from this very payload, plus Headroom's view of every other principal,
 * model-scoped meter, pace state, lease and reserve, read from the daemon
 * under a fixed millisecond budget with a store fallback and no vendor call
 * at all. With `--chain` the chained output goes first and this line follows
 * on its own row.
 */
export async function statusline(argv: string[]): Promise<number> {
  const chainAt = argv.indexOf("--chain");
  const chainCommand = chainAt >= 0 ? argv.slice(chainAt + 1).join(" ") : undefined;
  // Everything after --chain belongs to the chained command, so headroom's
  // own flags are only ever read from the part before it.
  const renderOptions = parseRenderOptions(chainAt >= 0 ? argv.slice(0, chainAt) : argv, process.stdout.isTTY === true);
  let raw = "";
  let snapshot: ReturnType<typeof snapshotFromStatuslinePayload>;
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const profile = statuslineProfile(configDir);
  const now = new Date();
  try {
    raw = await readStdinText();
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { payload = undefined; }
    snapshot = snapshotFromStatuslinePayload(payload, profile, now);
    const account = (await readAccountsOrEmpty()).find((item): item is ProviderAccount => !isLocalAccount(item) && item.vendor === "claude" && statuslineProfile(item.location) === profile);
    if (snapshot && (!account || isAccountEnabled(account))) {
      // Resolves and verifies the same safe Headroom home every other
      // command uses (never the raw, unchecked headroomHome() this used to
      // call directly), then verifies the statusline subdirectory itself
      // the same way before ever writing into it, and writes atomically
      // (temp file + rename, refusing an existing symlink at the
      // destination outright) rather than truncating the destination path
      // in place.
      const home = await safeHeadroomDirectory();
      const dir = await safeOutputDirectory(join(home, "statusline"));
      const path = join(dir, `${profile}.json`);
      snapshot = await writeSnapshotLocked(path, snapshot, now);
    }
  } catch { /* the bar must still print even if reading stdin or writing the snapshot fails */ }
  if (chainCommand) {
    try {
      const chained = await runChainCommand(chainCommand, raw);
      // Without --render the chained command owns the bar outright, exactly
      // as before. With it, the chained output goes first and headroom's own
      // line follows on a row of its own -- Claude Code renders one row per
      // printed line -- so adopting --render never costs an existing
      // statusline its place.
      if (!renderOptions) { process.stdout.write(chained); return 0; }
      process.stdout.write(chained.endsWith("\n") || chained === "" ? chained : `${chained}\n`);
    } catch { /* fall through to headroom's own bar rather than print nothing */ }
  }
  if (renderOptions) { console.log(await renderedStatusline(snapshot, profile, renderOptions, now)); return 0; }
  console.log(formatStatuslineBar(snapshot, now));
  return 0;
}
