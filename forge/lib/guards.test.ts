import { describe, expect, it } from "vitest";
import { sharedSkillHold, toolEffects } from "./guards";

const spec = (effects: string) =>
  ["# tool_name", "", "Does a thing.", "", "## Arguments", "none", "", "## Behavior", "Reads and reports.", "", "## Side effects", effects, "", "## Commands it replaces", "- `ls`"].join("\n");

describe("toolEffects", () => {
  it("uses what the request declared", () => {
    expect(toolEffects({ effects: "none", spec: spec("Rewrites the config file") })).toBe("none");
    expect(toolEffects({ effects: "own-files", spec: spec("none") })).toBe("own-files");
    expect(toolEffects({ effects: "external", spec: spec("none") })).toBe("external");
  });

  it("reads an older request from the side effects section of its spec", () => {
    expect(toolEffects({ spec: spec("none") })).toBe("none");
    expect(toolEffects({ spec: spec("None. Read-only.") })).toBe("none");
    expect(toolEffects({ spec: spec("Read-only: it never marks mail seen.") })).toBe("none");
    expect(toolEffects({ spec: spec("Replaces the stored prompt and writes a .bak file.") })).toBe("external");
    expect(toolEffects({ spec: spec("Runs SQL; with allow_write it can modify production data.") })).toBe("external");
    expect(toolEffects({ spec: spec("None, except it overwrites the target file.") })).toBe("external");
    expect(toolEffects({ spec: spec("Nothing is deleted, but it edits the target file.") })).toBe("external");
  });

  it("treats a tool with no request, or an unknown value, as external", () => {
    expect(toolEffects(null)).toBe("external");
    expect(toolEffects({ effects: "harmless", spec: "no sections here" })).toBe("external");
  });
});

describe("sharedSkillHold", () => {
  const description = (content: string) => /^description: (.*)$/m.exec(content)?.[1];
  const skill = ["---", "name: web-research", "description: Read public pages with scrape.", "---", "", "# Web research", "", "1. Try scrape first.", "2. Report a block instead of working around it."].join("\n");

  it("lets a fix that only adds lines through", () => {
    expect(sharedSkillHold(skill, `${skill}\n3. For a PDF, save it and read the file.`, description)).toBeNull();
    expect(sharedSkillHold(skill, skill.replace("1. Try scrape first.", "1. Try scrape first.\n   Use --stealth on a soft block."), description)).toBeNull();
  });

  it("holds a fix that deletes or rewrites a line", () => {
    expect(sharedSkillHold(skill, skill.replace("2. Report a block instead of working around it.", ""), description)).toBe("it deletes or rewrites 1 existing line");
    expect(sharedSkillHold(skill, skill.replace("Try scrape first.", "Try the browser first."), description)).toBe("it deletes or rewrites 1 existing line");
  });

  it("holds a fix that rewrites the description", () => {
    expect(sharedSkillHold(skill, skill.replace("Read public pages with scrape.", "Research anything on the web."), description)).toBe("it rewrites the skill's description");
  });

  it("ignores line-ending and indentation changes", () => {
    expect(sharedSkillHold(skill, skill.replace(/\n/g, "\r\n"), description)).toBeNull();
  });
});
