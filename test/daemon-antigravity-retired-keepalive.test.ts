/**
 * The retired `antigravity_keepalive = true` setting: a default account is
 * still read with `agy usage`, nothing long-lived is started, the native
 * engine is never asked, and doctor says the setting can go.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeadroomDaemon } from "../src/daemon.js";
import { doctorChecks } from "../src/doctor.js";
import { runNativeEngine } from "../src/engine/native/run.js";
import { parsePolicy } from "../src/policy.js";
import { HeadroomStore } from "../src/store.js";
import { alive, useProcessReaper } from "./helpers/mortal-process.js";

vi.mock("../src/engine/native/run.js", () => ({ NATIVE_ENGINE_TIMEOUT_MS: 90_000, nativeEnginePath: vi.fn(async () => "/fixture/engine"), runNativeEngine: vi.fn() }));

const temporary: string[] = [];
const previousHome = process.env.HEADROOM_HOME;
useProcessReaper();
afterEach(async () => {
  if (previousHome === undefined) delete process.env.HEADROOM_HOME; else process.env.HEADROOM_HOME = previousHome;
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; log: string }> {
  const root = await mkdtemp(join(tmpdir(), "headroom-agy-retired-"));
  temporary.push(root);
  const log = join(root, "runs.log");
  // Not named `agy`: the suite refuses to execute anything by that name.
  const agy = join(root, "fake-antigravity");
  const tsv = await readFile(new URL("../fixtures/agy/available.tsv", import.meta.url), "utf8");
  await writeFile(agy, `#!/bin/sh\necho "$$ $*" >> '${log}'\ncat <<'END'\n${tsv}\nEND\n`, { mode: 0o700 });
  await writeFile(join(root, "accounts.toml"), `[[accounts]]\nname = "antigravity"\nvendor = "antigravity"\nlocation = "agy"\nadapter = "native-ts"\nagy_path = "${agy}"\n`, { mode: 0o600 });
  await writeFile(join(root, "policy.toml"), "antigravity_keepalive = true\nagy_max_age_minutes = 25\n", { mode: 0o600 });
  process.env.HEADROOM_HOME = root;
  return { root, log };
}

describe("retired Antigravity keepalive settings", () => {
  it("still parse, whatever their value, and are remembered for doctor", () => {
    expect(parsePolicy("antigravity_keepalive = true\nagy_max_age_minutes = \"soon\"\n").retired_settings).toEqual(["antigravity_keepalive", "agy_max_age_minutes"]);
    expect(parsePolicy("").retired_settings).toEqual([]);
  });

  it("are named once by doctor", async () => {
    await fixture();
    const lines = (await doctorChecks()).filter((item) => /antigravity_keepalive|agy_max_age_minutes/.test(item.detail));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "INFO", fix: "remove from policy.toml" });
  }, 30_000);

  it.skipIf(process.platform === "win32")("read a default account with agy usage and leave no agy process running", async () => {
    const { root, log } = await fixture();
    const daemon = await HeadroomDaemon.create({ home: root, path: join(root, `${basename(root).slice(-6)}.sock`) });
    try {
      try { await daemon.start(); }
      catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "EPERM") return; throw error; }
      await (daemon as unknown as { polling: { poll(principal: string | undefined, forced: boolean): Promise<unknown> } }).polling.poll("antigravity", true);
      const store = await HeadroomStore.open(root);
      try {
        const rows = store.latestPerWindow("antigravity:gemini");
        expect(rows.map((row) => [row.source, row.freshness])).toEqual([["native:agy-usage", "fresh"], ["native:agy-usage", "fresh"]]);
      } finally { store.close(); }
      const runs = (await readFile(log, "utf8")).trim().split("\n").map((line) => line.split(" "));
      expect(runs.length).toBeGreaterThan(0);
      for (const [pid, ...args] of runs) {
        expect(args).toEqual(["usage"]);
        expect(alive(Number(pid))).toBe(false);
      }
      expect(runNativeEngine).not.toHaveBeenCalled();
    } finally { await daemon.stop(); }
  }, 30_000);
});
