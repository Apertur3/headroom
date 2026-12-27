import { checkClaudeCredentialReadable, ClaudeProbeError, probeBinaryHash, resolveProbePath } from "../adapters/claude.js";
import { readAccounts } from "../registry.js";
import { HeadroomStore } from "../store.js";
import { isAccountEnabled, isLocalAccount, type ProviderAccount } from "../types.js";
import { option } from "./options.js";

/** The message for a config dir Claude Code was never logged into: distinct
 * from a Keychain access denial, since there is nothing to grant yet. */
export function noKeychainItemMessage(directory: string): string {
  return `no Claude login for ${directory}; run: CLAUDE_CONFIG_DIR=${directory} claude, or remove this principal from accounts.toml`;
}

/** Checks that the Claude credential is readable, for every Claude principal
 * in the registry or just the named one: it runs the probe once per principal
 * and prints either "readable, no dialog needed" or the real error the probe
 * reported. Nothing is granted. The probe reads the credential through
 * /usr/bin/security, which the Keychain item's own access list admits, so
 * there is no dialog to answer and nothing for the operator to allow.
 *
 * A successful check still clears that principal's keychain_grant_needed
 * marker, so a home carrying one from an older build (a denial, a timeout, or
 * a probe rebuild recorded before this read path existed) resumes polling.
 *
 * The probe checked here is always the one the daemon actually uses: the
 * pinned path (store.probePath()) is tried first, so a check run from a
 * different install than the one running the background daemon (the
 * global-npm-vs-checkout mismatch this exists for) still exercises the
 * daemon's own binary rather than whichever one this CLI process would
 * otherwise pick. If that pinned binary no longer exists on disk, this
 * refuses to silently substitute a different one -- it says so and asks for
 * `--use-this-build` before checking (and re-pinning to) whatever probe this
 * CLI resolves on its own. */
export async function keychain(argv: string[]): Promise<number> {
  const useThisBuild = argv.includes("--use-this-build");
  const parsed = argv.filter((arg) => arg !== "--use-this-build");
  if (parsed[0] !== "grant" || parsed.length > 3 || (parsed[1] && parsed[1] !== "--principal")) throw new Error("Usage: headroom keychain grant [--principal <claude-principal>] [--use-this-build]");
  // Printed before anything else so a reader who came here from an older
  // README, or from a stored marker, learns that there is nothing to answer.
  if (process.platform === "darwin") console.log("Checking that the Claude credential is readable. No Keychain dialog is involved: the probe reads it through /usr/bin/security, which the item already admits.");
  if (process.platform === "win32") {
    // On Windows the Claude login is a file, not a Keychain item: there is no grant to check and no probe to build.
    console.log("Nothing to grant on this platform: the Claude login is read from <config dir>/.credentials.json. Run `headroom doctor` to check it, or `claude` to log in.");
    return 0;
  }
  const requested = option(parsed, "--principal");
  const accounts = (await readAccounts()).filter((item): item is ProviderAccount => isAccountEnabled(item) && !isLocalAccount(item) && item.vendor === "claude");
  const targets = requested ? accounts.filter((item) => item.name === requested) : accounts;
  if (!targets.length) throw new Error(requested ? `No Claude principal named ${requested}; run headroom accounts discover` : "No Claude principal found; run headroom accounts discover");
  const store = await HeadroomStore.open();
  let failures = 0;
  try {
    const existingPin = store.probePath();
    let pinnedPath = existingPin;
    if (existingPin) {
      const resolvedWithPin = await resolveProbePath(existingPin);
      if (resolvedWithPin !== existingPin) {
        if (!useThisBuild) {
          console.error(`The daemon's pinned probe (${existingPin}) no longer exists on disk.`);
          console.error(resolvedWithPin
            ? `This CLI would use a different probe instead (${resolvedWithPin}); re-run with --use-this-build to check that one and re-pin the daemon to it.`
            : "This CLI has no other probe available either; build one (npm run engine:build) or reinstall headroomd.");
          return 1;
        }
        // The stale pin is ignored from here on; a fresh grant below resolves
        // (and re-pins to) whatever probe this CLI build actually has.
        pinnedPath = undefined;
      }
    }
    const hash = process.platform === "darwin" ? await probeBinaryHash(pinnedPath) : undefined;
    for (const account of targets) {
      let probePath: string | undefined;
      try {
        ({ probePath } = await checkClaudeCredentialReadable(account.location, pinnedPath));
      } catch (error) {
        // Claude Code was never run against this config dir, so there is no
        // credential to read yet: a distinct, actionable message beats the
        // probe's generic "no credentials" wording, and must not abort the
        // remaining principals.
        if (error instanceof ClaudeProbeError && error.message === "no credentials in Keychain for this config dir") {
          console.error(noKeychainItemMessage(account.location));
          failures += 1;
          continue;
        }
        // Every other probe failure is reported as it came back -- a failed
        // `security` read carrying the tool's exit status, an expired token,
        // a logged-out config dir -- rather than translated into a fix that
        // no longer exists. One bad principal never stops the rest.
        if (error instanceof ClaudeProbeError) {
          console.error(`${account.name}: ${error.message}`);
          failures += 1;
          continue;
        }
        throw error;
      }
      store.clearKeychainGrantNeeded(account.name);
      // The binary that just proved itself under an operator-run check must
      // never be treated as an unproven first run again by a background poll.
      if (hash) store.setProbeGrantedHash(hash);
      // Pinned on the very first successful check this Headroom home has
      // ever recorded, and re-pinned whenever a stale pin was just replaced
      // above (pinnedPath === undefined while existingPin was set) -- every
      // later probe call (background polls included, see collector.ts) uses
      // exactly this path from here on, even if a second candidate binary
      // later appears on disk.
      if ((!existingPin || pinnedPath === undefined) && probePath) store.setProbePath(probePath);
      console.log(`${account.name}: credential readable, no dialog needed${probePath ? ` (probe: ${probePath})` : ""}`);
    }
  } finally { store.close(); }
  return failures ? 1 : 0;
}
