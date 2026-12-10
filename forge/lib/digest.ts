// Turns a stretch of a thread's event log into (a) cheap signals that decide
// whether the stretch is worth a review, and (b) a compact transcript the
// reviewer reads. Reasoning is dropped; tool output is kept only on failure.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { fingerprints } from "./commands";

export interface Signals {
  /** Turns the primary user typed (or spoke). Bot messages, automation prompts and group-chat people are otherTurns. */
  userTurns: number;
  actions: number;
  failures: number;
  corrections: number;
  /** BB skills (native SKILL.md files) the thread read or invoked. */
  skillsUsed: string[];
  /** Forge-held skills loaded with forge_skill_load. */
  botSkillsUsed: string[];
  /** Inputs not from the primary user: bot messages, another thread, an automation, or another person in a group chat. */
  otherTurns?: number;
  /** Question cards (AskUserQuestion) shown to the user. */
  questionCards?: number;
  /** User turns that only push the agent on: continue, try again, status. */
  nudges?: number;
  /** Turns that ended failed or interrupted. */
  failedTurns?: number;
  /** Memories the agent saved or updated itself during the stretch. */
  selfSaved?: number;
}

export interface Digest {
  fromSeq: number;
  toSeq: number;
  signals: Signals;
  score: number;
  transcript: string;
  /** How often each command fingerprint ran in the stretch, with one example command line. */
  commands: Map<string, { count: number; sample: string }>;
  /** Memories the agent saved itself in the stretch, so the reviewer proposes only what they miss. */
  selfSaves: string[];
  /** The stretch stopped at MAX_EVENTS: there are later events this digest did not read. */
  more: boolean;
}

const PAGE = 100;
const MAX_EVENTS = 6000;
const MAX_TRANSCRIPT = 60_000;
const HEAD_KEEP = 12_000;
const MIDDLE_LINE = 600;

// Phrases that usually mean the user is steering, correcting, or stating a lasting preference.
const CORRECTION =
  /\b(nope|don'?t|do not|instead|actually|wrong|not what|that's not|stop|should(?:n'?t)? have|remember (?:that|to)|always|never|from now on|prefer|i (?:want|like|hate)|next time)\b|(?:^|\s)no[,.!]\s|\bagain\?/i;
/** A turn that only pushes the agent on. */
const NUDGE =
  /^\s*(continue|cont|go on|keep going|try again|retry|again|proceed|go ahead|go|please continue|resume|carry on|and\?|\?+|status\??|update\??|any update\??|still working\??|what happened\??|hello\??|are you there\??)[\s.!?]*$/i;

const BOT_MARKER = /\[bb-bot-start:[^\]]*\][\s\S]*$/;
const AUTOMATION = /\[bb automation due:/;
const PERSON = /^\[([A-Z][a-z]{1,20})\]: /;
/** Bracketed words that open a note or a pasted log line, not a person's name. */
const NOT_A_NAME = new Set([
  "User",
  "Note",
  "Notes",
  "Error",
  "Info",
  "Warning",
  "Warn",
  "Debug",
  "Update",
  "Todo",
  "Fix",
  "Bug",
  "Question",
  "Context",
  "Draft",
  "Idea",
  "Edit",
  "Reminder",
]);

type Item = Record<string, unknown> & { type?: string };

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…[${text.length - max} more chars]` : text);
const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, " ").trim(), max);
const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);
const pad = (value: number) => String(value).padStart(2, "0");

/** Skill name from a SKILL.md path, e.g. /home/x/.bb/skills/morning/SKILL.md -> morning. */
function skillFromPath(path: string): string | null {
  const match = /[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(path);
  return match ? match[1]! : null;
}

function userText(data: Record<string, unknown>): string {
  const input = Array.isArray(data.input) ? (data.input as Array<Record<string, unknown>>) : [];
  return input
    .map((part) => str(part.text))
    .filter((text) => text !== "")
    .join("\n")
    .replace(BOT_MARKER, "")
    .trim();
}

/** Who sent a turn request. `initiator: "user"` only means "not the agent": bot messages, automations and group-chat people carry it too. */
export type Sender = { kind: "user" } | { kind: "automation" } | { kind: "bot" } | { kind: "person"; name: string } | { kind: "system" };

export function senderOf(data: Record<string, unknown>, text: string): Sender {
  const origin = str(data.originPluginId);
  const start = text.slice(0, 200);
  if (origin === "automations" || AUTOMATION.test(start)) return { kind: "automation" };
  if (text.startsWith("**\u{1F916} Bot message") || text.slice(0, 1500).includes("[bot message]") || text.startsWith("[bb message from thread:") || typeof data.senderThreadId === "string") {
    return { kind: "bot" };
  }
  if (data.initiator !== "user") return { kind: "system" };
  const person = PERSON.exec(text);
  if (person && !NOT_A_NAME.has(person[1]!)) return { kind: "person", name: person[1]! };
  return { kind: "user" };
}

export const isNudge = (text: string) => NUDGE.test(text);
export const isCorrection = (text: string) => CORRECTION.test(text.replace(/[\u2018\u2019]/g, "'"));

type EventRows = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>;

const isTooLarge = (error: unknown) => /\b413\b|8 MiB|too large/i.test(error instanceof Error ? error.message : String(error));

async function listPage(bb: BbPluginApi, threadId: string, afterSeq: number, signal?: AbortSignal): Promise<{ rows: EventRows; limit: number; cursor: number }> {
  let limit = PAGE;
  let cursor = afterSeq;
  let skipped = 0;
  for (;;) {
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        afterSeq: String(cursor),
        limit: String(limit),
        order: "asc",
        types: ["client/turn/requested", "item/completed", "turn/completed"],
        signal,
      });
      return { rows, limit, cursor };
    } catch (error) {
      if (!isTooLarge(error)) throw error;
      if (limit > 1) {
        limit = Math.max(1, Math.floor(limit / 4));
        continue;
      }
      if (++skipped > 50) throw error;
      cursor += 1;
    }
  }
}

/** One transcript line. `key` lines (inputs, question cards, failures, the reply before each input) survive truncation. */
export interface Line {
  text: string;
  key: boolean;
  /** 1 (default): an input, a question card, a failed turn. 2: the reply right before an input. 3: a failed command or tool call. */
  rank?: 1 | 2 | 3;
  /** Text after `text` that is never clipped: a question card's answer. */
  keep?: string;
  assistant?: boolean;
  input?: boolean;
}

/**
 * Fit the transcript into `max` characters. Keeps the head and tail intact, and preserves key lines
 * (user inputs, question cards, failures) from the middle by priority rank.
 */
export function fitTranscript(lines: Line[], max = MAX_TRANSCRIPT, headKeep = HEAD_KEEP): string {
  for (let index = 1; index < lines.length; index++) {
    const before = lines[index - 1]!;
    if (lines[index]!.input && before.assistant && !before.key) {
      before.key = true;
      before.rank = 2;
    }
  }
  const whole = (line: Line) => line.text + (line.keep ?? "");
  const size = (line: Line) => whole(line).length + 1;
  const total = lines.reduce((sum, line) => sum + size(line), 0);
  if (total <= max) return lines.map(whole).join("\n");

  let headEnd = 0;
  let headSize = 0;
  while (headEnd < lines.length && headSize + size(lines[headEnd]!) <= headKeep) headSize += size(lines[headEnd++]!);
  const compact = (line: Line) =>
    (line.text.length > MIDDLE_LINE ? `${line.text.slice(0, MIDDLE_LINE)}…[${line.text.length - MIDDLE_LINE} more chars]` : line.text) + (line.keep ?? "");
  const room = max - headSize - 240;
  let tailStart = lines.length;
  let tailSize = 0;
  while (tailStart > headEnd && tailSize + size(lines[tailStart - 1]!) <= Math.floor(room / 3)) tailSize += size(lines[--tailStart]!);
  const kept = new Set<number>();
  let used = tailSize;
  for (const rank of [1, 2, 3]) {
    for (let index = tailStart - 1; index >= headEnd; index--) {
      const line = lines[index]!;
      if (!line.key || (line.rank ?? 1) !== rank) continue;
      const cost = compact(line).length + 1;
      if (used + cost > room) continue;
      kept.add(index);
      used += cost;
    }
  }
  let everyKey = true;
  for (let index = headEnd; index < tailStart; index++) if (lines[index]!.key && !kept.has(index)) everyKey = false;
  while (everyKey && tailStart > headEnd) {
    const index = tailStart - 1;
    const line = lines[index]!;
    const extra = size(line) - (kept.has(index) ? compact(line).length + 1 : 0);
    if (used + extra > room) break;
    used += extra;
    kept.delete(index);
    tailStart--;
  }
  const middle: string[] = [];
  let lostInputs = 0;
  let lostOther = 0;
  for (let index = headEnd; index < tailStart; index++) {
    const line = lines[index]!;
    if (kept.has(index)) middle.push(compact(line));
    else if (line.key && (line.rank ?? 1) === 1) lostInputs++;
    else if (line.key) lostOther++;
  }
  const omitted = tailStart - headEnd - middle.length;
  const note =
    lostInputs > 0
      ? `[… ${omitted} lines of the middle omitted: tool activity, ${lostOther} older replies or failed commands, and the ${lostInputs} oldest inputs or question cards; the other inputs and question cards are kept below …]`
      : lostOther > 0
        ? `[… ${omitted} lines of the middle omitted: tool activity and ${lostOther} older replies or failed commands; every input, question card and failed turn is kept below …]`
        : `[… ${omitted} lines of the middle omitted (tool activity); every input, question card and failure is kept below …]`;
  return [...lines.slice(0, headEnd).map(whole), "", note, "", ...middle, ...lines.slice(tailStart).map(whole)].join("\n");
}

export async function readDigest(bb: BbPluginApi, threadId: string, afterSeq: number, signal?: AbortSignal): Promise<Digest | null> {
  const lines: Line[] = [];
  const push = (text: string, flags: Partial<Line> = {}) => lines.push({ text, key: false, ...flags });
  const skillsInvoked = new Set<string>();
  const skillsRead = new Set<string>();
  const skillsEdited = new Set<string>();
  const botSkills = new Set<string>();
  const selfSaves: string[] = [];
  const commands = new Map<string, { count: number; sample: string }>();
  const signals: Signals = {
    userTurns: 0,
    actions: 0,
    failures: 0,
    corrections: 0,
    skillsUsed: [],
    botSkillsUsed: [],
    otherTurns: 0,
    questionCards: 0,
    nudges: 0,
    failedTurns: 0,
    selfSaved: 0,
  };
  let cursor = afterSeq;
  let read = 0;
  let firstSeq: number | null = null;
  let lastAt: number | null = null;
  let seenUser = false;

  const stamp = (at: number | null): string => {
    if (at === null) return "";
    const date = new Date(at);
    const gap = lastAt === null ? 0 : Math.round((at - lastAt) / 60_000);
    return ` [${pad(date.getHours())}:${pad(date.getMinutes())}${gap >= 1 ? `, +${gap} min` : ""}]`;
  };

  for (;;) {
    const { rows: page, limit, cursor: pageCursor } = await listPage(bb, threadId, cursor, signal);
    cursor = Math.max(cursor, pageCursor);
    for (const row of page) {
      cursor = Math.max(cursor, row.seq);
      firstSeq ??= row.seq;
      const data = row.data as Record<string, unknown>;
      const at = typeof (row as { createdAt?: unknown }).createdAt === "number" ? ((row as { createdAt: number }).createdAt as number) : null;
      if (row.type === "client/turn/requested") {
        const text = userText(data);
        if (text === "") {
          if (data.initiator !== "user") push(`#${row.seq} AUTO-CONTINUE${stamp(at)}`, { input: true });
          lastAt = at ?? lastAt;
          continue;
        }
        const sender = senderOf(data, text);
        if (sender.kind === "user") {
          signals.userTurns++;
          const nudge = isNudge(text);
          if (nudge) signals.nudges!++;
          const first = afterSeq === 0 && !seenUser;
          if (!first && !nudge && isCorrection(text)) signals.corrections++;
          seenUser = true;
          push(`\n#${row.seq} USER${nudge ? " (nudge)" : ""}${stamp(at)}: ${clip(text, 2500)}`, { key: true, input: true });
        } else {
          signals.otherTurns!++;
          const label =
            sender.kind === "automation"
              ? "AUTOMATION PROMPT"
              : sender.kind === "bot"
                ? "MESSAGE FROM ANOTHER BOT OR THREAD"
                : sender.kind === "person"
                  ? `${sender.name.toUpperCase()} (another person in a group chat, not the primary user)`
                  : "SYSTEM";
          push(`\n#${row.seq} ${label}${stamp(at)}: ${clip(text, 1500)}`, { key: true, input: true });
        }
        lastAt = at ?? lastAt;
        continue;
      }
      if (row.type === "turn/completed") {
        const status = str(data.status);
        if (status === "failed" || status === "interrupted") {
          signals.failedTurns!++;
          push(`#${row.seq} TURN ${status.toUpperCase()}${stamp(at)}`, { key: true });
        }
        lastAt = at ?? lastAt;
        continue;
      }
      const item = (data.item ?? {}) as Item;
      switch (item.type) {
        case "agentMessage":
          push(`#${row.seq} ASSISTANT: ${clip(str(item.text), 1500)}`, { assistant: true });
          break;
        case "commandExecution": {
          signals.actions++;
          const failed = item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0);
          if (failed) signals.failures++;
          for (const print of fingerprints(str(item.command))) {
            const seen = commands.get(print);
            if (seen) seen.count++;
            else commands.set(print, { count: 1, sample: oneLine(str(item.command), 300) });
          }
          const head = `#${row.seq} RAN: ${oneLine(str(item.command), 300)}`;
          if (failed) push(`${head}\n  FAILED (exit ${String(item.exitCode ?? "?")}): ${oneLine(tail(str(item.aggregatedOutput), 400), 400)}`, { key: true, rank: 3 });
          else push(head);
          break;
        }
        case "toolCall": {
          signals.actions++;
          const tool = str(item.tool).replace(/^mcp__.+?__/, "");
          const args = (item.arguments ?? {}) as Record<string, unknown>;
          const failed = item.status === "failed";
          if (failed) signals.failures++;
          if (tool === "AskUserQuestion") {
            signals.questionCards!++;
            const questions = (Array.isArray(args.questions) ? (args.questions as Array<Record<string, unknown>>) : []).map((question) => {
              const options = (Array.isArray(question.options) ? (question.options as Array<Record<string, unknown>>) : []).map((option) => str(option.label)).filter(Boolean);
              return `${oneLine(str(question.question), 300)}${options.length > 0 ? ` [${options.join(" | ")}]` : ""}`;
            });
            const open = at !== null && lastAt !== null ? Math.round((at - lastAt) / 60_000) : 0;
            const raw = typeof item.result === "string" ? item.result : JSON.stringify(item.result ?? "");
            const picks = [...raw.matchAll(/"=\s*"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]!);
            const answer = picks.length > 0 ? picks.join(" || ") : raw;
            push(`#${row.seq} QUESTION CARD to user${stamp(at)}: ${clip(questions.join(" || "), 900)}`, {
              key: true,
              keep: `\n  ANSWER${open >= 1 ? ` (card open ${open} min)` : ""}: ${oneLine(answer, 500)}`,
            });
            break;
          }
          if (tool === "Skill" && typeof args.skill === "string") skillsInvoked.add(args.skill.replace(/^.*:/, ""));
          if (tool === "forge_skill_load" && typeof args.name === "string") botSkills.add(args.name);
          if ((tool === "bot_memory_remember" || tool === "bot_memory_update") && !failed && typeof args.content === "string") {
            signals.selfSaved!++;
            if (selfSaves.length < 12) selfSaves.push(oneLine(args.content, 300));
          }
          const head = `#${row.seq} TOOL ${tool}: ${oneLine(JSON.stringify(args), 250)}`;
          if (failed) push(`${head}\n  FAILED: ${oneLine(JSON.stringify(item.result ?? item.error ?? ""), 400)}`, { key: true, rank: 3 });
          else push(head);
          break;
        }
        case "fileRead": {
          signals.actions++;
          const path = str(item.path);
          const skill = skillFromPath(path);
          if (skill) skillsRead.add(skill);
          push(`#${row.seq} READ: ${path}`);
          break;
        }
        case "fileChange": {
          signals.actions++;
          const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
          for (const change of changes) {
            const path = str(change.path);
            const skill = skillFromPath(path);
            if (skill) skillsEdited.add(skill);
            push(`#${row.seq} EDIT (${str(change.kind) || "change"}): ${path}`);
          }
          break;
        }
        case "search":
          signals.actions++;
          push(`#${row.seq} SEARCH: ${oneLine(str(item.query), 200)}`);
          break;
        default:
          break;
      }
      lastAt = at ?? lastAt;
    }
    read += page.length;
    if (page.length < limit || read >= MAX_EVENTS) break;
  }

  if (firstSeq === null) return null;
  for (const name of skillsRead) if (!skillsEdited.has(name)) skillsInvoked.add(name);
  signals.skillsUsed = [...skillsInvoked];
  signals.botSkillsUsed = [...botSkills];
  return { fromSeq: firstSeq, toSeq: cursor, signals, score: scoreOf(signals), transcript: fitTranscript(lines), commands, selfSaves, more: read >= MAX_EVENTS };
}

/**
 * How much a stretch is worth reviewing. A user correction is the strongest signal; failures, sustained tool
 * work, and skill use add to it, along with nudges, failed turns, and question cards. An unattended stretch
 * (an automation run, a message from another bot) is reviewed only when something failed or a skill ran.
 */
export function scoreOf(signals: Signals): number {
  const failedTurns = signals.failedTurns ?? 0;
  const skills = Math.min(signals.skillsUsed.length, 2) + signals.botSkillsUsed.length;
  let work = Math.min(signals.failures, 3) + skills + Math.min(failedTurns, 2);
  if (signals.actions >= 25) work += 2;
  else if (signals.actions >= 8) work += 1;
  if (signals.userTurns === 0) {
    if ((signals.otherTurns ?? 0) === 0) return 0;
    return signals.failures > 0 || failedTurns > 0 || skills > 0 ? work : 0;
  }
  let score = signals.corrections * 2 + work + Math.min(signals.nudges ?? 0, 2);
  const cards = signals.questionCards ?? 0;
  if (cards >= 1) score += 1;
  if (cards >= 3) score += 1;
  if (signals.userTurns >= 3) score += 1;
  return score;
}
