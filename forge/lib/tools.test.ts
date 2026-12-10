import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolEnv } from "./tools";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(): { execPath: string; cli: string } {
  const root = mkdtempSync(join(tmpdir(), "forge-tools-"));
  made.push(root);
  const cli = join(root, "resources", "app.asar.unpacked", "node_modules", "bb-app", "host-daemon", "dist");
  mkdirSync(cli, { recursive: true });
  return { execPath: join(root, "bb.exe"), cli };
}

describe("toolEnv", () => {
  it("puts the bb CLI folder first on the existing PATH key", () => {
    const { execPath, cli } = install();
    const env = toolEnv({ Path: "C:\\tools", OTHER: "kept" }, execPath);
    expect(env.Path?.split(delimiter).slice(0, 1)).toEqual([cli]);
    expect(env.Path?.split(delimiter)).toContain("C:\\tools");
    expect(env.PATH).toBeUndefined();
    expect(env.OTHER).toBe("kept");
  });

  it("adds PATH when the base has none and sets the Python text encoding", () => {
    const { execPath, cli } = install();
    const env = toolEnv({}, execPath);
    expect(env.PATH?.split(delimiter)[0]).toBe(cli);
    expect(env.PYTHONIOENCODING).toBe("utf-8");
    expect(env.PYTHONUTF8).toBe("1");
  });

  it("leaves PATH usable when the install folder is missing", () => {
    const env = toolEnv({ PATH: "/usr/bin" }, join(tmpdir(), "no-such-bb", "bb.exe"));
    expect(env.PATH?.split(delimiter)).toContain("/usr/bin");
  });
});
