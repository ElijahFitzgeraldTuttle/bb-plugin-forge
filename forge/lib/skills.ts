// Helpers for Forge-held skills: SKILL.md text in and out, and content revisions.
import { createHash } from "node:crypto";

/** Content revision for a Forge-held skill, compared before a fix or undo is applied. */
export const revisionOf = (content: string) => createHash("sha256").update(content).digest("hex");

/** YAML double-quoted scalar: safe for any one-line description. */
const yamlString = (value: string) => JSON.stringify(value.replace(/\s+/g, " ").trim());

export function buildSkillMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${yamlString(description)}\n---\n\n${body.trim()}\n`;
}

/** name and description from SKILL.md frontmatter; null when the frontmatter is missing or malformed. */
export function parseSkillMd(content: string): { name: string; description: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return null;
  const field = (key: string) => {
    const line = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(match[1]!)?.[1]?.trim();
    if (line === undefined) return null;
    if (line.startsWith('"')) {
      try {
        return JSON.parse(line) as string;
      } catch {
        return null;
      }
    }
    return line.replace(/^'(.*)'$/, "$1");
  };
  const name = field("name");
  const description = field("description");
  return name && description ? { name, description } : null;
}

/** Every problem with a SKILL.md, in plain words the reviewer can act on; empty when it is fine. */
export function skillProblems(content: string, expectedName: string): string[] {
  const problems: string[] = [];
  const meta = parseSkillMd(content);
  if (!meta) {
    problems.push("the frontmatter is missing or malformed: it needs `name:` and `description:` between --- lines");
  } else {
    if (meta.name !== expectedName) problems.push(`the frontmatter name is "${meta.name}" but must stay "${expectedName}"`);
    if (meta.description.length < 10) problems.push("the description is too short to tell the agent when to load the skill");
    if (meta.description.length > 300) problems.push(`the description is ${meta.description.length} characters; keep it to one sentence under 300`);
  }
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---/, "").trim();
  if (body.length < 40) problems.push("the body is empty or too short to hold a procedure");
  return problems;
}
