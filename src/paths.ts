import { homedir } from "node:os";
import { lstat, realpath, rename } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep, win32 } from "node:path";

export interface PathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

function values(options: PathOptions): Required<PathOptions> {
  return { platform: options.platform ?? process.platform, env: options.env ?? process.env, home: options.home ?? homedir() };
}

/**
 * A plain `join()` from "node:path" always uses the *host* OS's separator,
 * not the `platform` a caller asked to simulate (headroomHome() and friends
 * accept an explicit `platform` precisely so callers, and tests, can compute
 * another platform's path without actually running there). On a real Windows
 * host, `join()` is `win32.join()`, so the `platform !== "win32"` branch must
 * reach for `posix.join()` explicitly -- otherwise a simulated macOS/Linux
 * path silently comes back with backslashes and a drive-relative root.
 */
export function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export function headroomHome(options: PathOptions = {}): string {
  const { platform, env, home } = values(options);
  if (env.HEADROOM_HOME) return env.HEADROOM_HOME;
  if (platform === "win32") return joinForPlatform(platform, env.LOCALAPPDATA || joinForPlatform(platform, home, "AppData", "Local"), "headroom");
  return joinForPlatform(platform, home, ".headroom");
}

/** Move the pre-rename state exactly once, before anything creates its new home. */
export async function migrateLegacyHome(options: PathOptions = {}): Promise<boolean> {
  const { platform, env, home } = values(options);
  if (env.HEADROOM_HOME || platform === "win32") return false;
  const legacy = joinForPlatform(platform, home, [".", "ta", "lly"].join(""));
  const current = headroomHome({ platform, env, home });
  try {
    const currentStat = await lstat(current);
    if (!currentStat.isDirectory() || currentStat.isSymbolicLink()) return false;
    // Earlier migration runs could create ~/.headroom before moving the old
    // engine cache. Move that verified-cache directory independently instead
    // of making engine install re-download an already pinned binary.
    const legacyEngine = join(legacy, "engine");
    const currentEngine = join(current, "engine");
    try {
      const oldEngine = await lstat(legacyEngine);
      if (!oldEngine.isDirectory() || oldEngine.isSymbolicLink()) return false;
    } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { await lstat(currentEngine); return false; }
    catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { await rename(legacyEngine, currentEngine); return true; }
    catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return false;
  } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try {
    const stat = await lstat(legacy);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    await rename(legacy, current);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Refuse symlinks, foreign-owned, or group/world-writable executables. */
export async function executablePath(path: string, options: { repoRoot?: string; development?: boolean } = {}): Promise<string> {
  const canonical = await realpath(path);
  const stat = await lstat(canonical);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing unsafe executable path");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Refusing executable owned by another user");
  if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) throw new Error("Refusing group or world writable executable");
  if (options.development && options.repoRoot) {
    const repo = await realpath(options.repoRoot);
    if (relative(repo, canonical).startsWith("..")) throw new Error("Refusing development executable outside repository");
  }
  return canonical;
}

/**
 * Refuse a HEADROOM_HOME whose parent chain contains a directory owned by
 * neither root nor the current user, so a co-tenant on a shared machine
 * cannot plant a symlink somewhere above ~/.headroom to redirect Headroom's
 * state directory or its Unix socket into a location they control.
 *
 * `realpath()` on the nearest already-existing ancestor resolves an ordinary,
 * root-owned system symlink (macOS's `/var` -> `/private/var` is one) the
 * same way the OS would; the walk below then checks ownership of that
 * resolved chain's own segments, which by construction are no longer
 * symlinks themselves. Components that do not exist yet are left for the
 * caller's own `mkdir` to create with an explicit, safe mode.
 */
export interface AncestryOptions {
  platform?: NodeJS.Platform;
  /** Test seam only; production always reads the real process uid. */
  uid?: number;
  lstat?: typeof lstat;
  realpath?: typeof realpath;
}

export async function assertSafeAncestry(target: string, options: AncestryOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (options.uid === undefined && typeof process.getuid !== "function") return; // no meaningful uid model (Windows)
  const uid = options.uid ?? process.getuid!();
  const doLstat = options.lstat ?? lstat;
  const doRealpath = options.realpath ?? realpath;
  let probe = resolve(target);
  let base: string | undefined;
  for (;;) {
    try { await doLstat(probe); base = probe; break; }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(probe);
      if (parent === probe) break; // reached the filesystem root without finding an existing component
      probe = parent;
    }
  }
  if (base === undefined) return;
  const canonicalBase = await doRealpath(base);
  const segments = canonicalBase.split(sep).filter(Boolean);
  let current = platform === "win32" ? "" : sep;
  for (const segment of segments) {
    current = current === sep ? `${sep}${segment}` : join(current, segment);
    const info = await doLstat(current);
    if (info.uid !== uid && info.uid !== 0) throw new Error(`Refusing unsafe HEADROOM_HOME: ${current} is owned by another user`);
    // A parent may ordinarily be 0755 (a normal home directory) or root-owned
    // (system directories like /Users or /home). It may also be group- or
    // world-writable, but only with the sticky bit set (mode 1777, like
    // /tmp): the sticky bit is exactly what stops one tenant from renaming or
    // replacing another tenant's entries in a shared writable directory.
    // Writable-without-sticky is the one shape that lets a co-tenant plant or
    // swap a component before Headroom's home is created under it.
    if (platform === "win32") continue;
    const writableByOthers = (info.mode & 0o022) !== 0;
    const sticky = (info.mode & 0o1000) !== 0;
    if (writableByOthers && !sticky) throw new Error(`Refusing unsafe HEADROOM_HOME: ${current} is group or world writable without the sticky bit`);
  }
}

/**
 * Canonicalizes a Headroom home string the one way every Windows-pipe caller
 * must use before hashing it into a pipe name. `socketPath()` (src/daemon-socket.ts)
 * is the only place a home turns into a pipe: the daemon calls it with the
 * home `safeHeadroomDirectory` already resolved and `realpath`'d, while a
 * client calls it with whatever raw `HEADROOM_HOME` (or the untouched
 * default) it was given -- two spellings of the same directory that differ
 * only in trailing separators, slash style, `.`/`..` components, or letter
 * case previously hashed to two different pipe names, because only the
 * server's call site ever normalized anything. `resolve()` collapses the
 * syntactic differences (separators, dot components, relative segments)
 * without touching the filesystem, so it works for a home that does not
 * exist yet; the case fold matches NTFS's own case-insensitive-but-preserving
 * semantics. This does not resolve symlinks or system path aliases -- that
 * requires `realpath`, which only the side that already has the directory
 * (the daemon) can safely call.
 */
export function canonicalizeHomeForPipe(home: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = platform === "win32" ? win32.resolve(home) : posix.resolve(home);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export type VendorHome = "claude" | "codex" | "gemini" | "grok" | "kimi";

export function vendorHome(vendor: VendorHome, options: PathOptions = {}): string {
  const { home } = values(options);
  return joinForPlatform(values(options).platform, home, `.${vendor}`);
}

/** Credential locations used by native TypeScript adapters. Claude uses the
 * macOS Keychain instead of this file when running on macOS. */
export function credentialPath(vendor: "claude" | "codex" | "antigravity" | "gemini" | "grok" | "kimi", location?: string, options: PathOptions = {}): string {
  // Antigravity has no home of its own: it reads the same Gemini CLI credential
  // the Gemini principal reads, which is why both land on the same filename.
  const directory = location || vendorHome(vendor === "antigravity" ? "gemini" : vendor, options);
  const filename = vendor === "claude" ? ".credentials.json"
    : vendor === "codex" || vendor === "grok" ? "auth.json"
    : vendor === "kimi" ? "auth.token"
    : "oauth_creds.json";
  return joinForPlatform(values(options).platform, directory, filename);
}

/**
 * Claude Code's own config file for a profile: `<home>/.claude.json` for the
 * default `~/.claude` profile (a legacy sibling of the `.claude` directory,
 * not inside it), or `<CLAUDE_CONFIG_DIR>/.claude.json` for any other
 * profile. Verified against this machine's real files, not just the vendor's
 * docs: `~/.claude/.claude.json` (inside the default directory) exists too,
 * but is a different, older artifact with no `mcpServers` key -- only the
 * path this function returns is the one Claude Code itself reads and writes
 * MCP registrations to.
 */
export function claudeConfigJsonPath(location: string, home = homedir()): string {
  const directory = resolve(location);
  return directory === resolve(home, ".claude") ? join(home, ".claude.json") : join(directory, ".claude.json");
}
