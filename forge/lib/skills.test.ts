import { describe, expect, it } from "vitest";
import { buildSkillMd, skillProblems } from "./skills";

const body = "1. Run the build.\n2. Reload the plugin.\n3. Check the page shows the change.";

describe("skillProblems", () => {
  it("accepts a well-formed skill", () => {
    expect(skillProblems(buildSkillMd("reload-plugin", "Rebuild and reload a BB plugin after a change.", body), "reload-plugin")).toEqual([]);
  });

  it("flags a rename, a missing frontmatter and a thin body", () => {
    const renamed = buildSkillMd("other-name", "Rebuild and reload a BB plugin after a change.", body);
    expect(skillProblems(renamed, "reload-plugin")).toEqual(['the frontmatter name is "other-name" but must stay "reload-plugin"']);
    expect(skillProblems("no frontmatter at all, just text that is long enough to pass the body check", "x")[0]).toMatch(/frontmatter is missing/);
    expect(skillProblems(buildSkillMd("a-skill", "Does a thing when needed.", "short"), "a-skill")).toEqual([
      "the body is empty or too short to hold a procedure",
    ]);
  });

  it("flags an over-long description", () => {
    const long = buildSkillMd("a-skill", "x".repeat(320), body);
    expect(skillProblems(long, "a-skill")[0]).toMatch(/320 characters/);
  });
});
