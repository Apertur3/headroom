import { mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listProcesses, processSignature, type ProcessEntry } from "../src/process-tree.js";
import { track, useProcessReaper, writeMortalShim } from "./helpers/mortal-process.js";

const temporary: string[] = [];
useProcessReaper();
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("listProcesses", () => {
  it("parses pid/ppid/rss/comm, keeping a command that itself contains spaces intact as the trailing field", async () => {
    const fakePs = async () => ({
      stdout: [
        "    1     0  36064 /sbin/launchd",
        "  104     1  81984 /usr/libexec/logd",
        "  200   104   4096 /tmp/fake agy",
        "",
      ].join("\n"),
      stderr: "",
    });
    const result = await listProcesses(fakePs as never);
    expect(result).toEqual<ProcessEntry[]>([
      { pid: 1, ppid: 0, rssKb: 36064, command: "/sbin/launchd" },
      { pid: 104, ppid: 1, rssKb: 81984, command: "/usr/libexec/logd" },
      { pid: 200, ppid: 104, rssKb: 4096, command: "/tmp/fake agy" },
    ]);
  });

  it("returns an empty list, never throws, when ps itself fails", async () => {
    const failing = async () => { throw new Error("ps: not found"); };
    await expect(listProcesses(failing as never)).resolves.toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("processSignature", () => {
  it("reads a real process's command and start time, and the same pid queried twice agrees", async () => {
    const root = await mkdtemp(join(tmpdir(), "headroom-signature-"));
    temporary.push(root);
    const script = await writeMortalShim(join(root, "sleeper"));
    const child = spawn(script, [], { stdio: "ignore", detached: true });
    const pid = track(child.pid, root) as number;
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const first = await processSignature(pid);
      const second = await processSignature(pid);
      expect(first).toBeDefined();
      // Two independent `ps` reads of the same still-running process agree
      // exactly -- this is what engine/group-run.ts relies on to prove a pid
      // is still the same process it recorded, not one the OS has recycled.
      expect(first).toEqual(second);
      expect(first?.command).toBeTruthy();
      // A `#!/bin/sh` script's `comm` differs by platform, both for real,
      // documented reasons, not a parsing gap in processSignature(): macOS
      // reports the interpreter that is actually running (/bin/sh), while
      // Linux's `comm` (from /proc/[pid]/comm) reports the script's own
      // name. Either way, what matters for the caller is that
      // two independent reads of the same live pid agree exactly (asserted
      // above) -- it never hardcodes which convention `comm` follows.
      expect(first?.command).toContain(process.platform === "darwin" ? "sh" : "sleeper");
    } finally { child.kill("SIGKILL"); }
  }, 10_000);

  it("returns undefined for a pid that is not running", async () => {
    // A pid vanishingly unlikely to be live on any real machine or CI
    // runner, and never one this test itself started.
    await expect(processSignature(999_999)).resolves.toBeUndefined();
  });
});
