import { vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostGuardPolicy, HostHealthDeps } from "../src/host-health.js";

// Every test worker starts with HOME and HEADROOM_HOME pointing at fresh
// temporary directories, so no test can read or write the developer's real
// Headroom home, Claude profiles or credential files even when it forgets to
// scope them itself. A test that needs a specific home sets it explicitly.
const isolatedHome = mkdtempSync(join(tmpdir(), "headroom-test-home-"));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.HEADROOM_HOME = join(isolatedHome, ".headroom");
delete process.env.CLAUDE_CONFIG_DIR;
// No test may run the developer's real `claude` for `/usage`; a missing binary fails closed.
process.env.HEADROOM_CLAUDE_BIN = join(isolatedHome, "no-such-claude");

// Rendered clocks and day ticks appear in snapshot tests; pin the zone so a
// runner in UTC and a developer in Europe agree on every frame.
process.env.TZ = "Europe/Amsterdam";

// Host pressure is a property of the machine running the suite, not of the
// code under test: a loaded CI runner (load ratio 8+ on macOS) made `run`
// refuse and `doctor` report FAIL in tests that are not about the host guard.
// Every call without injected probes therefore sees an idle host. Tests of
// the guard itself inject their own probes, or mock this module themselves.
vi.mock("../src/host-health.js", async (original) => {
  const actual = await original<typeof import("../src/host-health.js")>();
  const idleHost: HostHealthDeps = {
    platform: "linux",
    loadavg: () => [0, 0, 0],
    cpuCount: () => 1,
    readFileImpl: (async () => { throw new Error("no PTY probe in tests"); }) as never,
    listProcessesImpl: async () => [],
  };
  return { ...actual, checkHostHealth: (policy?: HostGuardPolicy, deps?: HostHealthDeps) => actual.checkHostHealth(policy, deps ?? idleHost) };
});

// Whether an Antigravity IDE or agy runs on the machine is a property of the
// developer's host, not of the code under test: a running IDE would stop every
// daemon test's keepalive from starting. Tests of discovery itself inject their
// own process list to externalAntigravityServerPids().
vi.mock("../src/antigravity-discovery.js", async (original) => {
  const actual = await original<typeof import("../src/antigravity-discovery.js")>();
  return {
    ...actual,
    externalAntigravityServerPids: (options?: Parameters<typeof actual.externalAntigravityServerPids>[0]) =>
      actual.externalAntigravityServerPids({ list: async () => [], ...options }),
  };
});

// No test may read the developer's real Keychain, secret-tool or Credential
// Manager. Every secret-store read in src goes through node:child_process's
// execFile (notify.ts's systemRunner, readSecret's default, the Claude and
// Kimi Keychain reads), so it is refused here, at the one seam they share;
// test/secret-store-isolation.test.ts proves it. Tests of the store commands
// themselves inject their own runner.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const { accessSync, constants, realpathSync, statSync } = await import("node:fs");
  const { delimiter, isAbsolute, join: joinPath, sep } = await import("node:path");
  const scratch = realpathSync(tmpdir());
  const runnable = (path: string) => { try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; } };
  // What a store command would really run: the first regular, executable file
  // on PATH, as the OS picks it (a directory or a non-executable file is
  // skipped). A fake a test put under the temp directory runs at exactly that
  // path; anything else, the machine's own tool included, is refused.
  const target = (command: unknown, args: unknown, options: unknown): string | null => {
    const name = String(command);
    if (Array.isArray(args) && args.some((arg) => String(arg).includes("CredReadW"))) return null;
    if (/(?:^|[\\/])agy(?:\.exe)?$/.test(name) && Array.isArray(args) && args[0] === "usage") return null;
    if (!/(?:^|[\\/])(?:security|secret-tool)$/.test(name)) return name;
    const path = ((Array.isArray(args) ? options : args) as { env?: NodeJS.ProcessEnv } | undefined)?.env?.PATH ?? process.env.PATH ?? "";
    const found = (isAbsolute(name) ? [name] : path.split(delimiter).filter(Boolean).map((dir) => joinPath(dir, name))).find(runnable);
    const real = found && realpathSync(found);
    return real && real.startsWith(scratch + sep) ? real : null;
  };
  const refusal = (command: unknown) => Object.assign(new Error(`command ${String(command)} is blocked in tests`), { code: "EHEADROOMTEST" });
  const execFile = ((command: string, args?: unknown, ...rest: unknown[]) => {
    const run = target(command, args, rest[0]);
    if (run !== null) return (actual.execFile as (...items: unknown[]) => unknown)(run, args, ...rest);
    const callback = [args, ...rest].find((item) => typeof item === "function") as ((error: Error) => void) | undefined;
    queueMicrotask(() => callback?.(refusal(command)));
    return undefined;
  }) as typeof actual.execFile;
  const promised = (actual.execFile as unknown as Record<symbol, (...items: unknown[]) => Promise<unknown>>)[promisify.custom];
  Object.assign(execFile, { [promisify.custom]: (command: string, args?: unknown, ...rest: unknown[]) => { const run = target(command, args, rest[0]); return run === null ? Promise.reject(refusal(command)) : promised(run, args, ...rest); } });
  return { ...actual, execFile, default: { ...actual, execFile } };
});
