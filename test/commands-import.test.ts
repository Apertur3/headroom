import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const commandModules = readdirSync(resolve("src/commands"))
  .filter((file) => file.endsWith(".ts"))
  .sort();

describe("src/commands standalone imports", () => {
  it.each(commandModules)("imports src/commands/%s on its own without circular TDZ errors", async (file) => {
    vi.resetModules();
    const loaded = (await import(`../src/commands/${file.replace(/\.ts$/, ".js")}`)) as Record<string, unknown>;
    expect(Object.keys(loaded).length).toBeGreaterThan(0);
  });
});
