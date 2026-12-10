// Safety gates for auto-approve and best-effort notifications through BB's built-in
// `push-notifications` plugin when something is held back for human review.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const notifyOutputSchema = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(["web", "desktop", "mobile"])),
});

/** Best-effort BB notification through the built-in push-notifications plugin. */
export function notifyUser(bb: BbPluginApi, title: string, body: string, log: (text: string) => void): void {
  void bb.sdk.plugins
    .callRpc({
      pluginId: "push-notifications",
      method: "notifications.send",
      input: { title: title.slice(0, 80), body: body.replace(/\s+/g, " ").slice(0, 180) },
      outputSchema: notifyOutputSchema,
      signal: AbortSignal.timeout(5_000),
    })
    .catch((error: unknown) => {
      log(`notification skipped: ${error instanceof Error ? error.message : String(error)}`);
    });
}

/** How far a tool reaches. Only `external` tools wait for review even when auto-approve is on. */
export const TOOL_EFFECTS = ["none", "own-files", "external"] as const;
export type ToolEffects = (typeof TOOL_EFFECTS)[number];

/**
 * A tool's reach: what its request declared, or parsed from the "Side effects" section of its spec
 * (none or read-only counts as reading only; anything else as external, to be safe).
 */
export function toolEffects(payload: { effects?: string; spec?: string } | null): ToolEffects {
  if (!payload) return "external";
  if ((TOOL_EFFECTS as readonly string[]).includes(payload.effects ?? "")) return payload.effects as ToolEffects;
  const section = /## Side effects\s*\n([\s\S]*?)(?:\n## |$)/.exec(payload.spec ?? "")?.[1]?.trim() ?? "";
  const opensWithNone = /^(none|no side effects|read[- ]only|nothing)\b/i.test(section);
  const namesAChange = /\b(writ|edit|overwrit|delet|post|send|modif|replac|creat|updat)/i.test(
    section.replace(/\b(never|does not|doesn't|no) (\w+ ){0,3}?(writes?|edits?|deletes?|posts?|sends?|modif\w+|marks?)\b/gi, ""),
  );
  return opensWithNone && !namesAChange ? "none" : "external";
}

/**
 * Why a reviewer's fix to a shared skill should wait for approval, or null when it only adds lines.
 * Shared skills are loaded by every thread, so a fix that removes or rewrites existing lines, or
 * changes the description, is held for review even with auto-approve enabled.
 */
export function sharedSkillHold(before: string, after: string, descriptionOf: (content: string) => string | undefined): string | null {
  if (descriptionOf(before) !== descriptionOf(after)) return "it rewrites the skill's description";
  const kept = new Set(after.split(/\r?\n/).map((line) => line.trim()));
  const gone = before
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !kept.has(line));
  return gone.length > 0 ? `it deletes or rewrites ${gone.length} existing line${gone.length === 1 ? "" : "s"}` : null;
}
