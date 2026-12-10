// A skill that live instructions still name is protected from automatic archiving.
// Checks `<bb data>/AGENTS.md` and `AGENTS.md` / `CLAUDE.md` / `REFERENCE.md`
// inside the user's known BB project directories.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface ReferenceSource {
  label: string;
  text: string;
}

/** Whole-name match: `invoice-run` must not match inside `invoice-run-extra`. */
export function nameMatcher(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "i");
}

/** Labels of the sources that mention the skill by name (empty when nothing live names it). */
export function skillReferences(name: string, sources: ReferenceSource[]): string[] {
  const matcher = nameMatcher(name);
  return sources.filter((source) => matcher.test(source.text)).map((source) => source.label);
}

/** Collect AGENTS.md / CLAUDE.md / REFERENCE.md from BB's data directory and known project roots. */
export function collectSources(bbDataDir: string, projectDirs: readonly string[] = []): ReferenceSource[] {
  const sources: ReferenceSource[] = [];
  const seen = new Set<string>();
  const read = (label: string, file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    try {
      if (existsSync(file)) sources.push({ label, text: readFileSync(file, "utf8") });
    } catch {
      // unreadable file simply cannot protect anything
    }
  };
  read("~/.bb/AGENTS.md", join(bbDataDir, "AGENTS.md"));
  for (const dir of projectDirs) {
    const projectLabel = basename(dir) || dir;
    for (const doc of ["AGENTS.md", "CLAUDE.md", "REFERENCE.md"]) {
      read(`${projectLabel}/${doc}`, join(dir, doc));
    }
  }
  return sources;
}

/** Why a skill is held back from archiving, or null when nothing live names it. */
export function archiveHold(name: string, sources: ReferenceSource[]): string | null {
  const found = skillReferences(name, sources);
  if (found.length === 0) return null;
  const shown = found.slice(0, 3).join(", ") + (found.length > 3 ? ` and ${found.length - 3} more` : "");
  return `"${name}" is named in ${shown}`;
}
