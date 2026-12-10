import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { archiveHold, collectSources, nameMatcher, skillReferences } from "./references";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("skill references", () => {
  it("matches a whole skill name, not part of a longer one", () => {
    expect(nameMatcher("deploy-run").test("use the deploy-run skill")).toBe(true);
    expect(nameMatcher("deploy-run").test("see deploy-run-extra")).toBe(false);
    expect(nameMatcher("deploy-run").test("pre-deploy-run")).toBe(false);
    expect(nameMatcher("a.b").test("axb")).toBe(false);
  });

  it("collects AGENTS.md, CLAUDE.md and REFERENCE.md across BB data and project roots", () => {
    const bbData = mkdtempSync(join(tmpdir(), "forge-bb-"));
    const proj = mkdtempSync(join(tmpdir(), "forge-proj-"));
    dirs.push(bbData, proj);
    writeFileSync(join(bbData, "AGENTS.md"), "Always load release-checklist before tagging.\n", "utf8");
    writeFileSync(join(proj, "CLAUDE.md"), "Run db-migration-check before applying migrations.\n", "utf8");
    const sources = collectSources(bbData, [proj]);
    expect(skillReferences("release-checklist", sources)).toEqual(["~/.bb/AGENTS.md"]);
    expect(skillReferences("db-migration-check", sources).length).toBe(1);
    expect(skillReferences("unused-skill", sources)).toEqual([]);
  });

  it("explains the hold, shortening a long list", () => {
    const sources = ["a", "b", "c", "d"].map((label) => ({ label, text: "keep release-checklist" }));
    expect(archiveHold("release-checklist", sources)).toBe('"release-checklist" is named in a, b, c and 1 more');
    expect(archiveHold("other-skill", sources)).toBeNull();
  });
});
