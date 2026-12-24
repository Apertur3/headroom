import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import { observeAgyUsage, parseAgyUsageOutput, resolveAgyBinary } from "../src/adapters/antigravity-cli.js";
import { antigravityLaneObservations, classifyAntigravityLanes } from "../src/antigravity-lanes.js";
import { pollAccounts } from "../src/collector.js";
import { runNativeEngine } from "../src/engine/native/run.js";
import { readAccounts } from "../src/registry.js";
import type { ProviderAccount } from "../src/types.js";

vi.mock("../src/registry.js", () => ({ readAccounts: vi.fn() }));
vi.mock("../src/engine/native/run.js", () => ({
  NATIVE_ENGINE_TIMEOUT_MS: 90_000, nativeEnginePath: async () => "/fixture/engine", runNativeEngine: vi.fn(),
}));

const spent = readFileSync(new URL("../fixtures/agy/spent.tsv", import.meta.url), "utf8");
const available = readFileSync(new URL("../fixtures/agy/available.tsv", import.meta.url), "utf8");

const defaultAccount: ProviderAccount = { name: "antigravity", vendor: "antigravity", adapter: "engine", location: "agy" };
const namedAccount = { ...defaultAccount, name: "antigravity-2", home: "/fixture/agy-home" };
const classify = (text: string) => classifyAntigravityLanes(parseAgyUsageOutput(text));

beforeEach(() => vi.resetAllMocks());

it("classifies both disabled five-hour lanes as blocked by their spent weeks", () => {
  const { lanes } = classify(spent);
  expect(lanes.map(({ meter, minutes, state, remaining }) => [meter, minutes, state, remaining])).toEqual([
    ["gemini", 300, "blocked_by_weekly", null],
    ["gemini", 10_080, "fresh", 0],
    ["claude-gpt", 300, "blocked_by_weekly", null],
    ["claude-gpt", 10_080, "fresh", 0],
  ]);
});

it("reads remaining percentages and permits absent reset columns", () => {
  const rows = antigravityLaneObservations(classify(available), namedAccount.name, { now: "2026-12-11T21:00:00Z", source: "fixture" });
  expect(rows.map(({ meter_id, freshness, quantity, resets_at }) =>
    [meter_id, freshness, quantity?.remaining, quantity?.used, resets_at])).toEqual([
    ["antigravity-2:gemini", "fresh", 76, 24, "2026-12-11T22:48:18Z"],
    ["antigravity-2:gemini", "fresh", 86, 14, "2026-12-18T12:48:18Z"],
    ["antigravity-2:claude-gpt", "fresh", 100, 0, null],
    ["antigravity-2:claude-gpt", "fresh", 100, 0, null],
  ]);
});

it("ignores unknown lines and leaves an omitted lane missing", () => {
  expect(parseAgyUsageOutput("garbage")).toEqual({ kind: "error", error: "agy usage output not recognised" });
  const result = classify(["garbage", ...available.split("\n").slice(1)].join("\n"));
  expect(result.lanes[1]).toMatchObject({ meter: "gemini", minutes: 10_080, state: "missing" });
});

it("reads every account with agy usage, under its own or the real home, and never through the native engine", async () => {
  vi.mocked(readAccounts).mockResolvedValue([namedAccount, defaultAccount]);
  const agyUsageRunner = vi.fn(async () => ({ stdout: available, stderr: "" }));
  const result = await pollAccounts(undefined, { nativeEngineAvailable: true, agyUsageRunner });

  expect(runNativeEngine).not.toHaveBeenCalled();
  expect(agyUsageRunner).toHaveBeenCalledTimes(2);
  for (const HOME of [namedAccount.home, homedir()]) {
    expect(agyUsageRunner).toHaveBeenCalledWith(expect.any(String), ["usage"], expect.objectContaining({
      env: expect.objectContaining({ HOME }), timeout: 15_000, maxBuffer: 64 * 1024,
    }));
  }
  expect(result.observations).toHaveLength(8);
  expect(new Set(result.observations.map((row) => row.meter_id))).toEqual(new Set([
    "antigravity:gemini", "antigravity:claude-gpt", "antigravity-2:gemini", "antigravity-2:claude-gpt",
  ]));
  expect(result.observations.every((row) => row.source === "native:agy-usage")).toBe(true);
});

const guarded = { ...namedAccount, unlock_keychain: true };

it("fails all lanes without starting agy when the keychain refuses", async () => {
  const run = vi.fn().mockRejectedValue(new Error("/fixture/private raw output"));
  const rows = await observeAgyUsage(guarded, run, "darwin");
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith("/usr/bin/security",
    ["unlock-keychain", "-p", "", join(guarded.home, "Library/Keychains/headroom-agy.keychain-db")],
    expect.objectContaining({ timeout: 5_000, env: expect.objectContaining({ HOME: guarded.home }) }));
  expect(rows).toHaveLength(4);
  for (const row of rows) expect(row).toMatchObject({
    freshness: "failed", reason: "agy keychain under antigravity-2 is locked; see the second-HOME setup in the docs",
  });
});

it("reads the usual quota rows after a successful unlock", async () => {
  const run = vi.fn().mockResolvedValueOnce({ stdout: "" }).mockResolvedValueOnce({ stdout: available });
  const rows = await observeAgyUsage(guarded, run, "darwin");
  expect(run).toHaveBeenNthCalledWith(1, "/usr/bin/security", expect.any(Array), expect.anything());
  expect(run).toHaveBeenNthCalledWith(2, expect.any(String), ["usage"], expect.anything());
  expect(rows.map(row => row.quantity?.remaining)).toEqual([76, 86, 100, 100]);
});

it.each([
  [namedAccount, "darwin"],
  [{ ...defaultAccount, unlock_keychain: true }, "darwin"],
  [guarded, "linux"],
] as const)("runs only usage without all unlock prerequisites (%#)", async (account, platform) => {
  const run = vi.fn().mockResolvedValue({ stdout: available });
  await observeAgyUsage(account, run, platform);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(expect.any(String), ["usage"], expect.anything());
});

it("uses registry agy_path before the service-safe local and PATH candidates", async () => {
  const root = await mkdtemp(join(tmpdir(), "headroom-agy-"));
  try {
    const local = join(root, ".local", "bin");
    await writeFile(join(root, "registry-agy"), "", { mode: 0o700 });
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "agy"), "", { mode: 0o700 });
    await chmod(join(local, "agy"), 0o700);
    expect(resolveAgyBinary(join(root, "registry-agy"), root, "/missing", "darwin")).toBe(join(root, "registry-agy"));
    expect(resolveAgyBinary(undefined, root, "/missing", "darwin")).toBe(join(local, "agy"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
