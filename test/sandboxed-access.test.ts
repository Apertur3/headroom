import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessDenied, headroomAccessDenied } from "../src/access.js";
import { runCli } from "../src/cli.js";
import { socketPath } from "../src/daemon-socket.js";
import { handleMcp } from "../src/mcp.js";
import { HeadroomStore } from "../src/store.js";
import { useTemporary, withHeadroomHome } from "./helpers/common.js";
import { useProcessReaper } from "./helpers/mortal-process.js";

/** 25 Dec 2026: `gate` said yes, then `run` died inside an agent's sandbox on
 * "EPERM ... headroom.db" and the agent stopped work. */
useProcessReaper();
const temporary = useTemporary();
const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))); });

const ACCOUNTS = ["[[accounts]]", 'name = "codex-main"', 'vendor = "codex"', 'location = "/nonexistent/.codex"', 'adapter = "native-ts"', ""].join("\n");

async function home(used = 10): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hrs-sbx-"));
  temporary.push(root);
  await writeFile(join(root, "policy.toml"), 'pacing = "none"\n[host_guard]\nmode = "off"\n', { mode: 0o600 });
  await writeFile(join(root, "accounts.toml"), ACCOUNTS, { mode: 0o600 });
  const now = new Date();
  const store = await HeadroomStore.open(root);
  try {
    store.insert({
      principal_id: "codex-main", meter_id: "codex-main:main", window: { kind: "rolling", minutes: 300, enforcement: "hard" },
      quantity: { used, limit: 100, remaining: 100 - used, unit: "percent" }, resets_at: new Date(now.getTime() + 4 * 3_600_000).toISOString(),
      observed_at: now.toISOString(), fetched_at: now.toISOString(), source: "fixture", truth: "official", freshness: "fresh",
      confidence: 1, adapter_version: "fixture", upstream_schema_version: "fixture",
    });
  } finally { store.close(); }
  return root;
}

interface Outcome { code: number; stdout: string; stderr: string }

async function cli(root: string, args: string[]): Promise<Outcome> {
  const previous = process.env.HEADROOM_HOME;
  process.env.HEADROOM_HOME = root;
  const out: string[] = []; const err: string[] = [];
  const spies = [
    vi.spyOn(console, "log").mockImplementation((line) => { out.push(String(line)); }),
    vi.spyOn(console, "error").mockImplementation((line) => { err.push(String(line)); }),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out.push(String(chunk)); return true; }),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err.push(String(chunk)); return true; }),
  ];
  try { return { code: await runCli(args), stdout: out.join("\n"), stderr: err.join("\n") }; }
  finally {
    spies.forEach((spy) => spy.mockRestore());
    if (previous === undefined) delete process.env.HEADROOM_HOME; else process.env.HEADROOM_HOME = previous;
  }
}

async function mcp(root: string, name: string, args: Record<string, unknown>): Promise<{ result?: { structuredContent: Record<string, unknown> }; error?: { message: string } }> {
  return withHeadroomHome(root, async () => await handleMcp(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as never);
}

const FILES = ["headroom.db", "headroom.db-wal", "headroom.db-shm"];
async function setModes(root: string, file: number, directory: number): Promise<void> {
  for (const name of FILES) await chmod(join(root, name), file).catch(() => undefined);
  await chmod(root, directory);
}

/** What a used database holds and a new one does not: a booking that expired
 * without being closed, and a vendor limit whose reset has passed. Both are
 * cleaned up by a write on the next read. */
async function leaveUncleaned(root: string): Promise<void> {
  const store = await HeadroomStore.open(root);
  try {
    const past = new Date(Date.now() - 7_200_000);
    store.startLease("gone", "codex-main:main", 5, 60_000, null, past, "build");
    store.reportExhausted("codex-main:main", new Date(past.getTime() + 60_000).toISOString(), "limit", past);
  } finally { store.close(); }
}

/** Holds the database open like a running daemon, and takes this process's write access away. */
async function denied<T>(root: string, work: () => Promise<T>): Promise<T> {
  const daemon = await HeadroomStore.open(root);
  try {
    daemon.schemaVersion();
    await setModes(root, 0o400, 0o500);
    return await work();
  } finally { await setModes(root, 0o600, 0o700); daemon.close(); }
}

const RUN = ["run", "--meter", "codex-main:main", "--need", "5h:1", "--owner", "tester"];
const job = (script: string): string[] => ["--", process.execPath, "-e", script];

describe("what counts as denied access", () => {
  it("knows a denied write from an ordinary failure", () => {
    expect(accessDenied(Object.assign(new Error("x"), { code: "EPERM" }))).toBe(true);
    expect(accessDenied(Object.assign(new Error("x"), { code: "ERR_SQLITE_ERROR", errcode: 8 }))).toBe(true);
    expect(accessDenied(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(false);
    expect(accessDenied(undefined)).toBe(false);
    expect(headroomAccessDenied(Object.assign(new Error("x"), { code: "EACCES", path: "/somewhere/else" }))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an agent that may not write to Headroom's folder", () => {
  it("still launches a job the quota allows, says it is not booked, and keeps the job's exit code", async () => {
    const root = await home();
    const result = await denied(root, () => cli(root, [...RUN, ...job("console.log('launched'); process.exit(7)")]));
    expect(result.stdout).toContain("launched");
    expect(result.code).toBe(7);
    expect(result.stderr).toContain("Launching without a booking");
    expect(result.stderr).toContain("require_escalated");
  });

  it("does the same on a database with expired bookings and limits still to clean up", async () => {
    const root = await home();
    await leaveUncleaned(root);
    const meter = ["--meter", "codex-main:main"];
    const [run, gate, plan, fill, list] = await denied(root, async () => [
      await cli(root, [...RUN, ...job("console.log('launched')")]),
      await cli(root, ["gate", ...meter, "--need", "5h:1", "--owner", "tester"]),
      await cli(root, ["plan", ...meter, "--until", "reset"]),
      await cli(root, ["fill", ...meter, "--until-reset", "--class", "build", "--lane-cost", "5", "--owner", "tester"]),
      await cli(root, ["lease", "list"]),
    ]);
    expect(run.stdout).toContain("launched");
    expect(gate.stdout).toContain("YES codex-main:main");
    for (const result of [plan, fill, list]) expect(result.stderr).not.toContain("headroom error");
  });

  it("says so when a vendor limit an unbooked job hit cannot be recorded", async () => {
    const root = await home();
    const result = await denied(root, () => cli(root, [...RUN, ...job("console.error('HEADROOM_EXHAUSTED_UNTIL=2099-01-01T00:00:00Z'); process.exit(3)")]));
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("vendor limit on codex-main:main not recorded");
  });

  it("answers the MCP tools", async () => {
    const root = await home();
    await leaveUncleaned(root);
    const reply = await denied(root, () => mcp(root, "quota_gate", { meter: "codex-main:main", needs: ["5h:1"], owner: "tester" }));
    expect(reply.result?.structuredContent).toMatchObject({ allowed: true });
  });

  it("answers a plain can, which books nothing", async () => {
    const root = await home();
    await writeFile(join(root, "routing.toml"), '[consumes]\nbuild = ["codex-main:main"]\n', { mode: 0o600 });
    const result = await denied(root, () => cli(root, ["can", "build", "--owner", "tester"]));
    expect(result.stderr).not.toContain("headroom error");
    expect(result.code).toBe(0);
  });

  it("reports the missing booking in --json too", async () => {
    const root = await home();
    const result = await denied(root, () => cli(root, [...RUN, "--json", ...job("")]));
    const payload = JSON.parse(result.stdout.split("\n")[0]) as { lease_id: unknown; gate: { allowed: boolean; notices: string[] } };
    expect(payload).toMatchObject({ lease_id: null, gate: { allowed: true } });
    expect(payload.gate.notices.join(" ")).toContain("without a booking");
    expect(result.code).toBe(0);
  });

  it("still refuses a job the quota does not allow", async () => {
    const root = await home(100);
    const result = await denied(root, () => cli(root, [...RUN, ...job("console.log('launched')")]));
    expect(result.code).toBe(2);
    expect(result.stdout).not.toContain("launched");
  });

  it("answers gate, and names the sandbox instead of a file error when a booking is asked for", async () => {
    const root = await home();
    const [gate, lease, end] = await denied(root, async () => [
      await cli(root, ["gate", "--meter", "codex-main:main", "--need", "5h:1", "--owner", "tester"]),
      await cli(root, ["lease", "start", "--meter", "codex-main:main", "--owner", "tester"]),
      await cli(root, ["lease", "end", "some-id", "--owner", "tester"]),
    ]);
    expect(gate.stdout).toContain("YES codex-main:main");
    expect(lease.code).toBe(1);
    expect(lease.stderr).toContain("This is not a quota refusal");
    expect(end.stderr).toContain("This is not a quota refusal");
  });

  it("keeps a finished job's result when its booking cannot be released", async () => {
    const root = await home();
    const script = `const { chmodSync } = require("node:fs"); chmodSync(${JSON.stringify(join(root, "headroom.db"))}, 0o400); process.exit(5)`;
    try {
      const result = await cli(root, [...RUN, ...job(script)]);
      expect(result.code).toBe(5);
      expect(result.stderr).toMatch(/booking.* not released/);
    } finally { await setModes(root, 0o600, 0o700); }
  });
});

describe.skipIf(process.platform === "win32")("a daemon too busy to answer", () => {
  it("does not hold up gate, plan, fill or lease list, nor write beside it", async () => {
    const root = await home();
    await leaveUncleaned(root);
    const silent = createServer((socket) => { socket.on("error", () => undefined); socket.resume(); });
    servers.push(silent);
    await new Promise<void>((resolve) => silent.listen(socketPath(root), resolve));
    const meter = ["--meter", "codex-main:main"];
    const gate = await cli(root, ["gate", ...meter, "--need", "5h:1", "--owner", "tester"]);
    expect(gate.stdout).toContain("YES codex-main:main");
    expect(gate.stderr).toContain("daemon busy");
    for (const args of [["plan", ...meter, "--until", "reset"], ["fill", ...meter, "--until-reset", "--lane-cost", "5", "--owner", "tester"], ["lease", "list"]])
      expect((await cli(root, args)).stderr).not.toContain("headroom error");
    const reply = await mcp(root, "quota_gate", { meter: "codex-main:main", needs: ["5h:1"], owner: "tester" });
    expect(reply.result?.structuredContent).toMatchObject({ allowed: true, source: "cache", daemon: "unresponsive" });
    const store = await HeadroomStore.openReadOnly(root);
    try { expect(store.leases()[0]?.ended_at).toBeNull(); } finally { store.close(); }
  }, 40_000);
});
