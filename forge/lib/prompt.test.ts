import { describe, expect, it } from "vitest";
import { botSkillInstructions, botToolInstructions, gardenerPrompt, shortDescription } from "./prompt";

const skill = (index: number) => ({
  name: `skill-number-${index}`,
  description: `Step-by-step procedure number ${index} for a job the agent keeps doing, with the paths, commands and gotchas that cost time before. `.repeat(2).trim(),
});

describe("botSkillInstructions", () => {
  it("names every skill when full lines run out of room, in the order given", () => {
    const skills = Array.from({ length: 45 }, (_, index) => skill(index));
    const text = botSkillInstructions(skills, 3900);
    expect(text.length).toBeLessThanOrEqual(3900);
    for (const { name } of skills) expect(text).toContain(name);
    expect(text).toContain("- Also (load by name): ");
    expect(text).not.toContain("(more:");
    expect(text.indexOf("skill-number-0")).toBeLessThan(text.indexOf("skill-number-44"));
  });

  it("points to the full list only when even the names do not fit", () => {
    const skills = Array.from({ length: 200 }, (_, index) => skill(index));
    const text = botSkillInstructions(skills, 3900);
    expect(text.length).toBeLessThanOrEqual(3900);
    expect(text).toContain("(more: call forge_skill_load with no name to list them all)");
  });

  it("lists a short set in full", () => {
    const text = botSkillInstructions([skill(1), skill(2)], 3900);
    expect(text).toContain(JSON.stringify(shortDescription(skill(2).description)));
    expect(text).not.toContain("Also (load by name)");
  });
});

describe("botToolInstructions", () => {
  const tool = (index: number) => ({
    name: `tool_number_${index}`,
    description: `Run step ${index} of a job the agent keeps repeating, with its quoting, paths and output parsing handled, and return the result as text.`,
  });

  it("stays inside its room and names the tools that do not fit in full", () => {
    const tools = Array.from({ length: 10 }, (_, index) => tool(index));
    const text = botToolInstructions(tools, 980);
    expect(text.length).toBeLessThanOrEqual(980);
    expect(text).toContain(JSON.stringify(shortDescription(tools[0]!.description, 120)));
    expect(text).toContain("- Also (forge_tool_run with only a name shows its arguments): ");
    expect(text).toContain("tool_number_9");
  });

  it("falls back to one line when the room is tiny", () => {
    const text = botToolInstructions([tool(1), tool(2)], 150);
    expect(text).toBe("You have 2 Forge tools: call forge_tool_run with no name to list them.");
  });
});

describe("botSkillInstructions with little room", () => {
  it("still tells the agent it has skills", () => {
    const text = botSkillInstructions([skill(1), skill(2), skill(3)], 200);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).toContain("You have 3 learned skills");
  });
});

describe("gardenerPrompt", () => {
  const base = {
    botName: "Demo App",
    today: "2026-11-08",
    autoApprove: true,
    skills: [{ name: "deploy-site", description: "Deploy the static site.", uses: 0, lastUsed: null, created: "2026-10-15" }],
    tools: [],
    shared: [{ name: "web-research", description: "Read public pages." }],
    memoryCount: 62,
    pages: 1,
  };

  it("gives a full scope its skills, tools and shared skills", () => {
    const text = gardenerPrompt({ ...base, full: true });
    expect(text).toContain("deploy-site (created 2026-10-15; loaded 0x)");
    expect(text).toContain("- web-research: Read public pages.");
    expect(text).toContain("Skills to merge");
    expect(text).toContain("applies at once");
  });

  it("keeps a memory-only scope to its memories", () => {
    const text = gardenerPrompt({ ...base, full: false, autoApprove: false });
    expect(text).not.toContain("deploy-site");
    expect(text).not.toContain("Skills to merge");
    expect(text).toContain("memories only");
    expect(text).toContain("waits for the user's approval");
  });
});

describe("shortDescription", () => {
  it("leaves a short description alone and cuts a long one at a word", () => {
    expect(shortDescription("Use when the user asks for a deck.")).toBe("Use when the user asks for a deck.");
    const long = "Use when the user asks for a phone-friendly HTML report or deck, check it at mobile size with screenshots, and verify every link.";
    const short = shortDescription(long);
    expect(short.length).toBeLessThanOrEqual(111);
    expect(short.endsWith("…")).toBe(true);
    expect(long.startsWith(short.slice(0, -1))).toBe(true);
  });
});

describe("a scope at the skill limit", () => {
  it("sees all 15 of its skills described in the room an agent really has", () => {
    const skills = Array.from({ length: 15 }, (_, index) => skill(index));
    const text = botSkillInstructions(skills, 2900);
    expect(text.length).toBeLessThanOrEqual(2900);
    expect(text).not.toContain("Also (load by name)");
    for (const { name } of skills) expect(text).toContain(`- ${JSON.stringify(name)}: `);
  });
});
