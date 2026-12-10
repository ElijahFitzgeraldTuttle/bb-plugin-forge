// Forge — continuous learning for BB.
//
// When a conversation goes quiet for `idleMinutes`, Forge reads the unreviewed
// stretch of its event log and scores it with cheap signals (user corrections,
// failures, sustained tool work, skills used, nudges, question cards). Stretches
// above `minScore` go to a hidden, single-turn reviewer thread that proposes
// durable improvements through `forge_submit`:
//   - memory        saved straight into the scope's Mnemosyne bank (undoable)
//   - lesson        structured memory with cited transcript evidence
//   - skill.patch   fix to a skill the thread used
//   - skill.new     new learned skill stored in Forge's database
//   - tool.request  spec for a small tested Python/Node script tool
//
// Works per-bot when `bots-sidebar` is installed, or per-project on plain BB.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";
import { PluginCliError, cliCommand, type BbPluginApi, type PluginAgentConfigurationContext, type PluginCliCommand } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AgentSource, DispatchObserver } from "../lib/agents";
import type { Log } from "../lib/log";
import { BOTS_PLUGIN_ID, type ScopeResolver } from "../lib/scopes";
import type { MemoryApi } from "../memory/server";
import {
  BOT_MODES,
  SKILL_NAME,
  TOOL_NAME,
  configSchema,
  rpcContract,
  type BotMode,
  type BotSkill,
  type BotTool,
  type ForgeConfig,
  type Proposal,
  type ProposalStatus,
  type Run,
} from "./contract";
import { isNotFound } from "./errors";
import { describeActivity } from "./lib/activity";
import { FORGE_CHANGED } from "./lib/channels";
import { readDigest, type Digest } from "./lib/digest";
import { TOOL_EFFECTS, notifyUser, sharedSkillHold, toolEffects, type ToolEffects } from "./lib/guards";
import { CONFIDENCE, lessonImportance, lessonProblem, lessonText } from "./lib/lessons";
import {
  BUILDER_INSTRUCTIONS,
  BUILDER_TOOLS,
  GARDENER_INSTRUCTIONS,
  GARDENER_TOOLS,
  REVIEWER_INSTRUCTIONS,
  REVIEWER_TOOLS,
  botSkillInstructions,
  botToolInstructions,
  builderPrompt,
  gardenerPrompt,
  reviewerPrompt,
} from "./lib/prompt";
import { archiveHold, collectSources } from "./lib/references";
import { scanForSecrets } from "./lib/scan";
import { buildSkillMd, parseSkillMd, revisionOf, skillProblems } from "./lib/skills";
import { GARDEN_THREAD, NEVER_RAN, openStore, type ProposalRow, type RunRow, type SkillRow, type ThreadRow, type ToolRow } from "./lib/store";
import { checkArguments, hashTool, readManifest, readToolFiles, runScript } from "./lib/tools";

const DUPLICATE_SCORE = 0.93;
const NEAR_SCORE = 0.8;
const RATE_LIMIT_PAUSE_MS = 30 * 60_000;
const NEVER_RAN_TRIES = 3;
const PACE_HEADROOM = 5;
const NEVER_RAN_PAUSE_MS = 10 * 60_000;
const CONFIG_KEY = "forge.config";
const LAST_PRUNE_KEY = "forge.lastPrune";
export const FORGE_TOOLS = [
  "forge_skill_load",
  "forge_tool_run",
  "forge_tool_submit",
  "forge_recall",
  "forge_skill_read",
  "forge_submit",
  "forge_garden_read",
  "forge_garden_submit",
];
const SWEEP_MS = 60_000;
const REVIEW_TIMEOUT_MS = 15 * 60_000;
const GARDEN_TIMEOUT_MS = 30 * 60_000;
const GARDEN_PAGE_CHARS = 20_000;
const GARDEN_RETRY_MS = 20 * 3_600_000;

export const DEFAULT_CONFIG: ForgeConfig = {
  idleMinutes: 20,
  dailyReviewCap: 10,
  minScore: 3,
  provider: "",
  model: "",
  defaultMode: "full",
  pruneDays: 60,
  maxSkillsPerBot: 15,
  skillLimits: {},
  maxToolsPerBot: 10,
  autoApprove: false,
  gardenDays: 7,
};

const DAY_MS = 86_400_000;
const TOOL_UNUSED_DAYS = 14;
const SKILL_PROTECT_DAYS = 14;
const SKILL_RANK_DAYS = 30;
const TOOL_MIN_THREADS = 3;
const COMMAND_NOISE =
  /^(git (status|diff|log|add|commit|show|push|pull|fetch|checkout|branch|rev-parse|init|config|rm|restore|stash|ls-files)|npm (install|i|run|ci|view)|npx tsc|bb (thread|guide|status|skill|plugin|bots|project)( |$)|node -e|python -c|python3 -c)/;

const EDITABLE_SCOPES = ["bb-project", "bb-user", "shared-project", "shared-user", "provider-project", "provider-user"];

interface NativeSkillRef {
  target?: "native";
  id: string;
  name: string;
  filePath: string;
  projectId: string;
  environmentId: string | null;
}
interface BotSkillRef {
  target: "bot";
  id: string;
  name: string;
  botId: string;
  filePath: string;
}
type SkillRef = NativeSkillRef | BotSkillRef;

interface MemoryPayload {
  content: string;
  importance: number;
}
type SkillPayload = SkillRef & {
  baseRevision: string;
  before: string;
  after: string;
  patch: string;
  held?: string;
};
interface SkillArchivePayload {
  skillId: string;
  name: string;
}
interface ToolArchivePayload {
  toolId: string;
  name: string;
}
interface MemoryForgetPayload {
  memoryId: string;
  content: string;
  importance: number;
}
interface MemoryUpdatePayload {
  memoryId: string;
  before: string;
  after: string;
  importanceBefore: number;
  importanceAfter: number;
  patch: string;
}
interface GardenMemory {
  id: string;
  content: string;
  importance: number;
  timestamp: string;
  source: string;
}
interface GardenContext {
  botId: string;
  botName: string;
  full: boolean;
  memories: Map<string, GardenMemory>;
  pages: string[];
  submitted: boolean;
  attempts: number;
}
interface ToolRequestPayload {
  name: string;
  description: string;
  spec: string;
  effects?: ToolEffects;
}
interface NewSkillPayload {
  name: string;
  description: string;
  content: string;
  alsoHeldBy: string[];
}
interface RunContext {
  botId: string;
  botName: string;
  mode: BotMode;
  skills: Map<string, SkillRef>;
  submitted: boolean;
  touched: boolean;
  attempts: number;
  repeatedThreads?: number;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pad = (value: number) => String(value).padStart(2, "0");
const localDay = (date = new Date()) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const startOfDay = () => {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};
const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

export async function createForge(
  bb: BbPluginApi,
  deps: {
    scopes: ScopeResolver;
    memory: MemoryApi;
    log: Log;
    settingsDefaults: () => Partial<ForgeConfig>;
  },
) {
  const { scopes, log } = deps;
  const store = openStore(bb);
  const toolsRoot = join(bb.server.experimental_dataDir, "forge-tools");
  const runs = new Map<string, RunContext>();
  const forced = new Set<string>();
  const gardens = new Map<string, GardenContext>();
  const forcedGardens = new Set<string>();
  let wake: (() => void) | null = null;

  const notify = () => bb.realtime.publish(FORGE_CHANGED, {});

  async function getConfig(): Promise<ForgeConfig> {
    const saved = await bb.storage.kv.get<Partial<ForgeConfig>>(CONFIG_KEY);
    const parsed = configSchema.safeParse({ ...DEFAULT_CONFIG, ...deps.settingsDefaults(), ...saved });
    return parsed.success ? parsed.data : DEFAULT_CONFIG;
  }
  async function setConfig(patch: Partial<ForgeConfig>): Promise<ForgeConfig> {
    const saved = (await bb.storage.kv.get<Partial<ForgeConfig>>(CONFIG_KEY)) ?? {};
    const next = configSchema.parse({ ...DEFAULT_CONFIG, ...deps.settingsDefaults(), ...saved, ...patch });
    await bb.storage.kv.set(CONFIG_KEY, { ...saved, ...patch });
    return next;
  }
  async function clearOverrides(keys: ReadonlyArray<keyof ForgeConfig>): Promise<void> {
    const saved = await bb.storage.kv.get<Partial<ForgeConfig>>(CONFIG_KEY);
    if (!saved) return;
    const next = { ...saved };
    let changed = false;
    for (const key of keys) {
      if (key in next) {
        delete next[key];
        changed = true;
      }
    }
    if (changed) await bb.storage.kv.set(CONFIG_KEY, next);
  }

  const skillLimit = (config: ForgeConfig, scopeId: string) => config.skillLimits[scopeId] ?? config.maxSkillsPerBot;
  const scopeName = (scopeId: string) => scopes.profile(scopeId)?.name ?? scopeId;
  const liveSources = () => collectSources(bb.server.experimental_dataDir, scopes.projectDirs());

  const remember = (scopeId: string, content: string, importance: number) => deps.memory.remember(scopeId, content, importance, "forge");
  const recall = (scopeId: string, query: string) => deps.memory.recall(scopeId, query, 8);
  const forget = (scopeId: string, id: string) => deps.memory.forget(scopeId, id);

  // --- skills -----------------------------------------------------------------
  async function editableSkills(projectId: string, environmentId: string | null, providerId: string, names: string[]): Promise<Map<string, SkillRef>> {
    const found = new Map<string, SkillRef>();
    if (names.length === 0) return found;
    const { skills } = await bb.sdk.skills.list({ projectId, environmentId });
    for (const name of names) {
      const candidates = skills
        .filter((skill) => skill.name === name && skill.manageable && EDITABLE_SCOPES.includes(skill.scope))
        .filter((skill) => skill.provider === null || skill.provider === providerId)
        .sort((a, b) => EDITABLE_SCOPES.indexOf(a.scope) - EDITABLE_SCOPES.indexOf(b.scope));
      const best = candidates[0];
      if (best) found.set(name, { target: "native", id: best.id, name, filePath: best.filePath, projectId, environmentId });
    }
    return found;
  }
  const botSkillRef = (row: SkillRow): BotSkillRef => ({
    target: "bot",
    id: row.id,
    name: row.name,
    botId: row.bot_id,
    filePath: `forge/${scopeName(row.bot_id)}/${row.name}/SKILL.md`,
  });
  async function readSkill(skill: SkillRef): Promise<{ content: string; revision: string }> {
    if (skill.target === "bot") {
      const row = store.skill(skill.id);
      if (!row || row.status !== "active") throw new Error(`The ${skill.name} skill is no longer active`);
      return { content: row.content, revision: revisionOf(row.content) };
    }
    return bb.sdk.skills.getContent({ projectId: skill.projectId, environmentId: skill.environmentId, skillId: skill.id, path: "SKILL.md" });
  }
  async function writeSkill(skill: SkillRef, content: string, revision: string): Promise<string> {
    if (skill.target === "bot") {
      const parsed = parseSkillMd(content);
      if (!parsed || parsed.name !== skill.name) throw new Error("The new SKILL.md must keep its frontmatter name and description");
      store.setSkillContent(skill.id, content, parsed.description, Date.now());
      return revisionOf(content);
    }
    const updated = await bb.sdk.skills.update({ projectId: skill.projectId, environmentId: skill.environmentId, skillId: skill.id, content, revision });
    return updated.revision;
  }

  function toSkill(row: SkillRow): BotSkill {
    return {
      id: row.id,
      botId: row.bot_id,
      botName: scopeName(row.bot_id),
      name: row.name,
      description: row.description,
      status: row.status,
      statusReason: row.status_reason,
      useCount: row.use_count,
      lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  function requireSkill(id: string): SkillRow {
    const row = store.skill(id);
    if (!row) throw new Error(`No skill ${id}`);
    return row;
  }
  function archiveSkill(id: string, reason: string): BotSkill {
    const row = requireSkill(id);
    if (row.status !== "active") throw new Error(`Skill ${row.name} is ${row.status}`);
    store.setSkillStatus(id, "archived", reason, Date.now());
    notify();
    return toSkill(store.skill(id)!);
  }
  async function restoreSkill(id: string): Promise<BotSkill> {
    const row = requireSkill(id);
    if (row.status === "active") return toSkill(row);
    if (store.activeSkill(row.bot_id, row.name)) throw new Error(`${scopeName(row.bot_id)} already has an active skill named ${row.name}`);
    await makeRoom(row.bot_id, row.name);
    store.setSkillStatus(id, "active", null, Date.now());
    notify();
    return toSkill(store.skill(id)!);
  }
  async function makeRoom(scopeId: string, forName: string): Promise<string[]> {
    const max = skillLimit(await getConfig(), scopeId);
    const archived: string[] = [];
    const sources = liveSources();
    for (let count = store.activeSkills(scopeId).length; count >= max; count--) {
      const next = store.leastRecentlyUsed(scopeId, Date.now() - SKILL_PROTECT_DAYS * DAY_MS);
      if (!next) break;
      const hold = archiveHold(next.name, sources);
      if (hold) {
        log.info(`kept skill ${next.name} over the cap: ${hold}`);
        break;
      }
      store.setSkillStatus(next.id, "archived", `Made room for ${forName}`, Date.now());
      archived.push(next.name);
    }
    return archived;
  }
  async function promoteSkill(id: string): Promise<string> {
    const row = requireSkill(id);
    if (row.status === "promoted") throw new Error(`${row.name} was already promoted`);
    const dir = join(bb.server.experimental_dataDir, "skills", row.name);
    const path = join(dir, "SKILL.md");
    if (existsSync(path)) throw new Error(`A shared skill named ${row.name} already exists at ${path}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path, row.content, { encoding: "utf8", flag: "wx" });
    store.setSkillStatus(id, "promoted", `Shared as ${path}`, Date.now());
    notify();
    return path;
  }

  // --- tools ------------------------------------------------------------------
  function toTool(row: ToolRow): BotTool {
    let codeMatches: boolean | null = null;
    if (row.status === "active" && row.code_hash) {
      try {
        codeMatches = hashTool(row.dir) === row.code_hash;
      } catch {
        codeMatches = false;
      }
    }
    return {
      id: row.id,
      botId: row.bot_id,
      botName: scopeName(row.bot_id),
      name: row.name,
      description: row.description,
      dir: row.dir,
      status: row.status,
      statusReason: row.status_reason,
      builderThreadId: row.builder_thread_id,
      codeMatches,
      useCount: row.use_count,
      lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  function requireTool(id: string): ToolRow {
    const row = store.tool(id);
    if (!row) throw new Error(`No tool ${id}`);
    return row;
  }
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "scope";

  async function startBuild(row: ProposalRow): Promise<void> {
    const payload = JSON.parse(row.payload) as ToolRequestPayload;
    const config = await getConfig();
    if (store.liveTool(row.bot_id, payload.name)) {
      store.setProposal(row.id, "failed", { error: `${scopeName(row.bot_id)} already has a tool named ${payload.name}` }, Date.now());
      return;
    }
    if (store.liveToolCount(row.bot_id) >= config.maxToolsPerBot) {
      store.setProposal(row.id, "failed", { error: `${scopeName(row.bot_id)} is at its limit of ${config.maxToolsPerBot} tools; archive one first` }, Date.now());
      return;
    }
    const dir = join(toolsRoot, slug(scopeName(row.bot_id)), payload.name);
    if (existsSync(dir)) {
      store.setProposal(row.id, "failed", { error: `${dir} already exists; move or delete it first` }, Date.now());
      return;
    }
    await mkdir(dir, { recursive: true });
    const now = Date.now();
    const toolId = randomUUID().slice(0, 12);
    store.insertTool({
      id: toolId,
      bot_id: row.bot_id,
      name: payload.name,
      description: payload.description,
      dir,
      status: "building",
      status_reason: null,
      code_hash: null,
      builder_thread_id: null,
      use_count: 0,
      last_used_at: null,
      created_at: now,
      updated_at: now,
      proposal_id: row.id,
    });
    try {
      const source = await bb.sdk.threads.get({ threadId: row.thread_id });
      const builder = await bb.sdk.threads.spawn({
        projectId: source.projectId,
        environment: source.environmentId ? { type: "reuse", environmentId: source.environmentId } : { type: "project-default" },
        prompt: builderPrompt({ botName: scopeName(row.bot_id), name: payload.name, dir, spec: payload.spec, today: localDay() }),
        title: `Forge: build ${payload.name} for ${scopeName(row.bot_id)}`,
        permissionMode: "auto",
        pluginMetadata: { role: "builder", toolId },
      });
      store.updateTool(toolId, { builder_thread_id: builder.id });
      store.setProposal(row.id, "applied", { toolId, builderThreadId: builder.id }, Date.now());
    } catch (error) {
      store.updateTool(toolId, { status: "failed", status_reason: `Could not start the builder: ${errorText(error)}` });
      store.setProposal(row.id, "failed", { error: `Could not start the builder: ${errorText(error)}` }, Date.now());
    }
  }

  function effectsOf(tool: ToolRow): ToolEffects {
    const proposal = tool.proposal_id ? store.proposal(tool.proposal_id) : undefined;
    try {
      return toolEffects(proposal ? (JSON.parse(proposal.payload) as ToolRequestPayload) : null);
    } catch {
      return "external";
    }
  }
  async function activateTool(id: string): Promise<BotTool> {
    const row = requireTool(id);
    if (row.status !== "review" && row.status !== "active" && row.status !== "archived") throw new Error(`Tool ${row.name} is ${row.status}`);
    const manifest = readManifest(row.dir);
    if (manifest.name !== row.name) throw new Error(`tool.json names it ${manifest.name}, expected ${row.name}`);
    const test = await runScript(row.dir, manifest, manifest.test, "");
    if (test.exitCode !== 0) {
      throw new Error(`Its test failed (exit ${test.exitCode}${test.timedOut ? ", timed out" : ""}): ${(test.stderr || test.stdout).slice(0, 600)}`);
    }
    store.updateTool(id, { status: "active", status_reason: null, code_hash: hashTool(row.dir), description: manifest.description });
    notify();
    return toTool(store.tool(id)!);
  }
  function archiveTool(id: string, reason: string): BotTool {
    const row = requireTool(id);
    if (row.status === "archived") return toTool(row);
    store.updateTool(id, { status: "archived", status_reason: reason });
    notify();
    return toTool(store.tool(id)!);
  }
  async function restoreTool(id: string): Promise<BotTool> {
    const row = requireTool(id);
    if (row.status !== "archived") throw new Error(`Tool ${row.name} is ${row.status}`);
    if (store.liveTool(row.bot_id, row.name)) throw new Error(`${scopeName(row.bot_id)} already has a live tool named ${row.name}`);
    const unchanged =
      row.code_hash !== null &&
      (() => {
        try {
          return hashTool(row.dir) === row.code_hash;
        } catch {
          return false;
        }
      })();
    store.updateTool(
      id,
      unchanged ? { status: "active", status_reason: null } : { status: "review", status_reason: "Files changed since approval; review and activate again" },
    );
    notify();
    return toTool(store.tool(id)!);
  }
  async function runTool(row: ToolRow, args: unknown, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> {
    let current: string;
    try {
      current = hashTool(row.dir);
    } catch (error) {
      return { text: `Tool ${row.name} cannot be read: ${errorText(error)}`, isError: true };
    }
    if (current !== row.code_hash) {
      store.updateTool(row.id, { status: "review", status_reason: "Files changed after activation; review and activate again" });
      notify();
      return { text: `Tool ${row.name} was changed after approval, so it is blocked until reviewed again on the Forge page.`, isError: true };
    }
    const manifest = readManifest(row.dir);
    const problem = checkArguments(manifest, args);
    if (problem) return { text: `Invalid arguments for ${row.name}: ${problem}\nSchema: ${JSON.stringify(manifest.parameters)}`, isError: true };
    store.recordToolUse(row.id, Date.now());
    notify();
    const result = await runScript(row.dir, manifest, manifest.entry, JSON.stringify(args), signal);
    if (result.timedOut) return { text: `${row.name} timed out after ${manifest.timeoutSeconds}s.\n${result.stdout}`.trim(), isError: true };
    if (result.exitCode !== 0) {
      return { text: `${row.name} failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`.trim(), isError: true };
    }
    return { text: result.stdout.trim() || "(no output)", isError: false };
  }

  async function enforceSkillCap(): Promise<void> {
    const config = await getConfig();
    let changed = false;
    for (const scope of scopes.list()) {
      const max = skillLimit(config, scope.id);
      for (let count = store.activeSkills(scope.id).length; count > max; count--) {
        const oldest = store.leastRecentlyUsed(scope.id, Date.now() - SKILL_PROTECT_DAYS * DAY_MS);
        if (!oldest) break;
        store.setSkillStatus(oldest.id, "archived", `Over the limit of ${max} skills`, Date.now());
        log.info(`archived ${oldest.name} of ${scope.name}: over the limit of ${max} skills`);
        changed = true;
      }
    }
    if (changed) notify();
  }

  async function pruneSkills(): Promise<void> {
    const today = localDay();
    if ((await bb.storage.kv.get<string>(LAST_PRUNE_KEY)) === today) return;
    const config = await getConfig();
    const stale = store.staleSkills(Date.now() - config.pruneDays * DAY_MS);
    const sources = stale.length > 0 ? liveSources() : [];
    for (const row of stale) {
      const hold = archiveHold(row.name, sources);
      if (hold) {
        log.info(`kept skill ${row.name}: ${hold}`);
        continue;
      }
      store.setSkillStatus(row.id, "archived", `Not used for ${config.pruneDays} days`, Date.now());
    }
    const staleTools = [
      ...store.staleTools(Date.now() - config.pruneDays * DAY_MS),
      ...store.staleTools(Date.now() - Math.min(TOOL_UNUSED_DAYS, config.pruneDays) * DAY_MS).filter((row) => row.use_count === 0),
    ];
    const archivedTools = new Set<string>();
    for (const row of staleTools) {
      if (archivedTools.has(row.id)) continue;
      archivedTools.add(row.id);
      const days = row.use_count === 0 ? Math.min(TOOL_UNUSED_DAYS, config.pruneDays) : config.pruneDays;
      store.updateTool(row.id, { status: "archived", status_reason: `Not used for ${days} days` });
    }
    if (archivedTools.size > 0) log.info(`archived ${archivedTools.size} unused tools`);
    const dropped = store.pruneCommands(Date.now() - 30 * DAY_MS);
    if (dropped > 0) log.info(`dropped ${dropped} old command fingerprints`);
    try {
      const saved = store.compact();
      if (saved > 0) log.info(`compacted the Forge database, ${Math.round(saved / 1048576)} MB freed`);
    } catch (error) {
      log.warn(`compact failed: ${errorText(error)}`);
    }
    await bb.storage.kv.set(LAST_PRUNE_KEY, today);
    if (stale.length > 0) {
      log.info(`archived ${stale.length} unused skills`);
      notify();
    }
  }

  const activationFailed = new Set<string>();
  async function approveBacklog(): Promise<void> {
    if (!(await getConfig()).autoApprove) return;
    const settled = Date.now() - 2 * SWEEP_MS;
    const pending = store.proposals({ status: "pending", limit: 200 }).filter((row) => row.created_at < settled).reverse();
    let builderStarted = false;
    for (const row of pending) {
      if (row.kind === "tool.request") {
        if (builderStarted) continue;
        builderStarted = true;
      }
      if (row.kind === "skill.patch" && (JSON.parse(row.payload) as SkillPayload).held) continue;
      await approve(row.id).catch((error) => log.warn(`auto-approve ${row.id}: ${errorText(error)}`));
    }
    for (const tool of store
      .tools()
      .filter((row) => row.status === "review" && row.code_hash === null && !activationFailed.has(row.id) && effectsOf(row) !== "external")) {
      await activateTool(tool.id).catch((error) => {
        activationFailed.add(tool.id);
        log.warn(`auto-activate ${tool.name}: ${errorText(error)}`);
      });
    }
  }

  // --- proposals --------------------------------------------------------------
  function toProposal(row: ProposalRow): Proposal {
    const payload = JSON.parse(row.payload) as Partial<
      MemoryPayload & NativeSkillRef & SkillPayload & NewSkillPayload & ToolRequestPayload & MemoryForgetPayload & MemoryUpdatePayload
    >;
    const isMemory = row.kind === "memory" || row.kind === "memory.forget";
    const result = row.result === null ? {} : (JSON.parse(row.result) as Record<string, unknown>);
    const note =
      typeof result.error === "string"
        ? result.error
        : typeof result.duplicateOf === "string"
          ? `Already remembered (${result.duplicateOf})`
          : typeof result.builderThreadId === "string"
            ? `Builder thread ${result.builderThreadId}`
            : typeof result.archived === "string"
              ? `Archived ${result.archived} to make room`
              : typeof result.memoryId === "string"
                ? `Memory ${result.memoryId}`
                : typeof result.revision === "string"
                  ? "Skill updated"
                  : row.status === "pending" && payload.held
                    ? `Waits for you: a shared skill, and ${payload.held}`
                    : row.status === "pending" && payload.alsoHeldBy?.length
                      ? `${payload.alsoHeldBy.join(" and ")} already ${payload.alsoHeldBy.length === 1 ? "has" : "have"} a skill with this name; consider promoting one to a shared skill instead.`
                      : null;
    return {
      id: row.id,
      runId: row.run_id,
      botId: row.bot_id,
      botName: scopeName(row.bot_id),
      threadId: row.thread_id,
      kind: row.kind,
      status: row.status,
      title: row.title,
      rationale: row.rationale,
      body: isMemory ? (payload.content ?? "") : row.kind === "memory.update" ? (payload.after ?? "") : (payload.name ?? ""),
      content: row.kind === "skill.new" ? (payload.content ?? null) : row.kind === "tool.request" ? (payload.spec ?? null) : null,
      importance: isMemory ? (payload.importance ?? null) : row.kind === "memory.update" ? (payload.importanceAfter ?? null) : null,
      patch: row.kind === "skill.patch" || row.kind === "memory.update" ? (payload.patch ?? null) : null,
      skillPath: row.kind === "skill.patch" ? (payload.filePath ?? null) : null,
      note,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    };
  }
  function toRun(row: RunRow): Run {
    return {
      id: row.id,
      botId: row.bot_id,
      botName: scopeName(row.bot_id),
      threadId: row.thread_id,
      workerThreadId: row.worker_thread_id,
      status: row.status,
      score: row.score,
      signals: JSON.parse(row.signals) as Record<string, unknown>,
      summary: row.summary,
      error: row.error,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }
  function requireProposal(id: string, wanted: ProposalStatus[]): ProposalRow {
    const row = store.proposal(id);
    if (!row) throw new Error(`No proposal ${id}`);
    if (!wanted.includes(row.status)) throw new Error(`Proposal ${id} is ${row.status}`);
    return row;
  }

  async function applyMemory(row: ProposalRow): Promise<void> {
    const payload = JSON.parse(row.payload) as MemoryPayload;
    try {
      const known = await recall(row.bot_id, payload.content).then(
        (found) => found.memories[0],
        () => undefined,
      );
      if (known && known.score >= DUPLICATE_SCORE) {
        store.setProposal(row.id, "rejected", { duplicateOf: known.id, score: known.score, matched: known.content.slice(0, 160) }, Date.now());
        return;
      }
      const saved = await remember(row.bot_id, payload.content, payload.importance);
      if (saved.stored && saved.id) {
        const near = known && known.score >= NEAR_SCORE && known.id !== saved.id ? { nearest: known.id, nearestScore: known.score } : {};
        store.setProposal(row.id, "applied", { memoryId: saved.id, ...near }, Date.now());
      } else store.setProposal(row.id, "failed", { error: saved.reason ?? "Mnemosyne did not store it" }, Date.now());
    } catch (error) {
      if (/still setting up|sidecar exited|is starting/i.test(errorText(error))) return;
      store.setProposal(row.id, "failed", { error: `Mnemosyne: ${errorText(error)}` }, Date.now());
    }
  }

  function memoryOutcome(id: string): string {
    const row = store.proposal(id)!;
    if (row.status !== "rejected" || !row.result) return row.status === "pending" ? "pending (memory was starting; retried on the next sweep)" : row.status;
    const result = JSON.parse(row.result) as { duplicateOf?: string; matched?: string };
    return result.duplicateOf ? `not saved, a near-verbatim copy of ${result.duplicateOf} ("${result.matched ?? ""}…")` : row.status;
  }

  async function approve(id: string): Promise<Proposal> {
    const row = requireProposal(id, ["pending"]);
    if (row.kind === "memory") {
      await applyMemory(row);
    } else if (row.kind === "skill.new") {
      await applyNewSkill(row);
    } else if (row.kind === "tool.request") {
      await startBuild(row);
    } else if (row.kind === "skill.archive" || row.kind === "tool.archive" || row.kind === "memory.forget" || row.kind === "memory.update") {
      try {
        await applyGarden(row);
      } catch (error) {
        store.setProposal(row.id, "failed", { error: errorText(error) }, Date.now());
      }
    } else {
      const payload = JSON.parse(row.payload) as SkillPayload;
      try {
        const current = await readSkill(payload);
        if (current.revision !== payload.baseRevision) {
          store.setProposal(row.id, "failed", { error: "The skill changed after this fix was proposed, so it was not applied." }, Date.now());
        } else {
          const revision = await writeSkill(payload, payload.after, payload.baseRevision);
          store.setProposal(row.id, "applied", { revision }, Date.now());
        }
      } catch (error) {
        store.setProposal(row.id, "failed", { error: errorText(error) }, Date.now());
      }
    }
    notify();
    return toProposal(store.proposal(id)!);
  }

  async function applyNewSkill(row: ProposalRow): Promise<void> {
    const payload = JSON.parse(row.payload) as NewSkillPayload;
    if (store.activeSkill(row.bot_id, payload.name)) {
      store.setProposal(row.id, "failed", { error: `${scopeName(row.bot_id)} already has a skill named ${payload.name}` }, Date.now());
      return;
    }
    const made = await makeRoom(row.bot_id, payload.name);
    const archived = made.length > 0 ? made.join(", ") : undefined;
    const now = Date.now();
    const skillId = randomUUID().slice(0, 12);
    store.insertSkill({
      id: skillId,
      bot_id: row.bot_id,
      name: payload.name,
      description: payload.description,
      content: payload.content,
      status: "active",
      status_reason: null,
      use_count: 0,
      last_used_at: null,
      created_at: now,
      updated_at: now,
      proposal_id: row.id,
    });
    store.setProposal(row.id, "applied", { skillId, ...(archived ? { archived } : {}) }, now);
  }

  async function applyGarden(row: ProposalRow): Promise<void> {
    const reason = `Gardener: ${row.rationale}`.slice(0, 300);
    const now = Date.now();
    if (row.kind === "skill.archive") {
      const payload = JSON.parse(row.payload) as SkillArchivePayload;
      const skill = store.skill(payload.skillId);
      if (!skill || skill.status !== "active") return store.setProposal(row.id, "failed", { error: `${payload.name} is no longer active` }, now);
      store.setSkillStatus(skill.id, "archived", reason, now);
      return store.setProposal(row.id, "applied", { skillId: skill.id }, now);
    }
    if (row.kind === "tool.archive") {
      const payload = JSON.parse(row.payload) as ToolArchivePayload;
      const tool = store.tool(payload.toolId);
      if (!tool || tool.status !== "active") return store.setProposal(row.id, "failed", { error: `${payload.name} is no longer active` }, now);
      store.updateTool(tool.id, { status: "archived", status_reason: reason });
      return store.setProposal(row.id, "applied", { toolId: tool.id }, now);
    }
    if (row.kind === "memory.forget") {
      const payload = JSON.parse(row.payload) as MemoryForgetPayload;
      const done = await forget(row.bot_id, payload.memoryId);
      return store.setProposal(row.id, done.forgotten ? "applied" : "failed", done.forgotten ? { memoryId: payload.memoryId } : { error: "That memory is already gone" }, now);
    }
    const payload = JSON.parse(row.payload) as MemoryUpdatePayload;
    const done = await deps.memory.update(row.bot_id, payload.memoryId, { content: payload.after, importance: payload.importanceAfter });
    store.setProposal(row.id, done.updated ? "applied" : "failed", done.updated ? { memoryId: payload.memoryId } : { error: done.reason ?? "That memory is no longer in the bank" }, now);
  }

  async function settle(id: string, autoApprove: boolean): Promise<string> {
    if (!autoApprove) return "waiting for review";
    const decided = await approve(id).catch((error) => {
      log.warn(`auto-approve ${id}: ${errorText(error)}`);
      return null;
    });
    return decided === null ? "waiting for review" : decided.status === "applied" ? "applied" : `${decided.status}${decided.note ? ` (${decided.note})` : ""}`;
  }

  function reject(id: string): Proposal {
    requireProposal(id, ["pending"]);
    store.setProposal(id, "rejected", null, Date.now());
    notify();
    return toProposal(store.proposal(id)!);
  }

  async function undo(id: string): Promise<Proposal> {
    const row = requireProposal(id, ["applied"]);
    const result = JSON.parse(row.result ?? "{}") as { memoryId?: string; revision?: string; skillId?: string; toolId?: string; restoredAs?: string };
    if (row.kind === "skill.archive") {
      const skill = result.skillId ? store.skill(result.skillId) : undefined;
      if (skill?.status === "archived") {
        if (store.activeSkill(row.bot_id, skill.name)) throw new Error(`${scopeName(row.bot_id)} already has an active skill named ${skill.name}`);
        await makeRoom(row.bot_id, skill.name);
        store.setSkillStatus(skill.id, "active", null, Date.now());
      }
    } else if (row.kind === "tool.archive") {
      const tool = result.toolId ? store.tool(result.toolId) : undefined;
      if (tool?.status === "archived") await restoreTool(tool.id);
    } else if (row.kind === "memory.forget") {
      const payload = JSON.parse(row.payload) as MemoryForgetPayload;
      const saved = await remember(row.bot_id, payload.content, payload.importance);
      if (!saved.stored || !saved.id) throw new Error(saved.reason ?? "Mnemosyne did not store it");
      result.restoredAs = saved.id;
    } else if (row.kind === "memory.update") {
      const payload = JSON.parse(row.payload) as MemoryUpdatePayload;
      const done = await deps.memory.update(row.bot_id, payload.memoryId, { content: payload.before, importance: payload.importanceBefore });
      if (!done.updated) throw new Error(done.reason ?? "That memory is no longer in the bank");
    } else if (row.kind === "memory") {
      if (!result.memoryId) throw new Error("This memory has no Mnemosyne id to remove");
      await forget(row.bot_id, result.memoryId);
    } else if (row.kind === "tool.request") {
      const tool = result.toolId ? store.tool(result.toolId) : undefined;
      if (tool && tool.status !== "archived") store.updateTool(tool.id, { status: "archived", status_reason: "Undone from Forge" });
    } else if (row.kind === "skill.new") {
      const skill = result.skillId ? store.skill(result.skillId) : undefined;
      if (skill?.status === "promoted") throw new Error("This skill was promoted to a shared skill; remove it from ~/.bb/skills by hand.");
      if (skill?.status === "active") store.setSkillStatus(skill.id, "archived", "Undone from Forge", Date.now());
    } else {
      const payload = JSON.parse(row.payload) as SkillPayload;
      const current = await readSkill(payload);
      if (current.revision !== result.revision) throw new Error("The skill changed after this fix was applied; undo it by hand.");
      await writeSkill(payload, payload.before, current.revision);
    }
    store.setProposal(id, "undone", row.result === null && !result.restoredAs ? null : result, Date.now());
    notify();
    return toProposal(store.proposal(id)!);
  }

  // --- reviews ----------------------------------------------------------------
  function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (wake === done) wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }
  function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
  }

  let pausedUntil = 0;
  let neverRanInARow = 0;
  const forcedLater = new Map<string, number>();

  function overBudget(config: ForgeConfig): boolean {
    const allowed = Math.min(config.dailyReviewCap, Math.ceil((config.dailyReviewCap * (new Date().getHours() + 1)) / 24) + PACE_HEADROOM);
    return store.reviewsSince(startOfDay()) >= allowed;
  }

  async function workerError(threadId: string): Promise<{ text: string; rateLimited: boolean; until: number | null }> {
    try {
      const rows = await bb.sdk.threads.events.list({ threadId, afterSeq: "0", limit: "100", order: "asc", types: ["provider/error", "system/error"] });
      const last = rows[rows.length - 1];
      if (!last) return { text: "it ended without calling a tool", rateLimited: false, until: null };
      const data = last.data as Record<string, unknown>;
      const detail = [data.message, data.detail]
        .filter((part): part is string => typeof part === "string")
        .join(": ")
        .replace(/\s+/g, " ");
      const info = (data.errorInfo ?? {}) as Record<string, unknown>;
      const rateLimited = info.category === "rate-limit" || /\b429\b|rate limit/i.test(detail);
      const at = /available at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(detail);
      const until = at ? Date.parse(at[1]!) : Number.NaN;
      return {
        text: detail.slice(0, 200) || "unknown error",
        rateLimited,
        until: Number.isFinite(until) ? Math.min(until + 60_000, Date.now() + 6 * 3_600_000) : null,
      };
    } catch (error) {
      return { text: `could not read its error (${errorText(error)})`.slice(0, 200), rateLimited: false, until: null };
    }
  }

  function neverRan(row: ThreadRow, digest: Digest, runId: string, cause: string, force: boolean, idleMs: number): void {
    const tries = store.neverRan(row.thread_id, digest.fromSeq) + 1;
    store.updateRun(runId, { status: "failed", error: `${NEVER_RAN}: ${cause}`.slice(0, 400), finished_at: Date.now() });
    if (tries >= NEVER_RAN_TRIES) {
      store.markReflected(row.thread_id, digest.toSeq, row.dirty_since);
      if (digest.more) store.requeue(row.thread_id, Date.now() - idleMs);
    } else if (force) {
      forcedLater.set(row.thread_id, Date.now() + NEVER_RAN_PAUSE_MS);
    } else store.requeue(row.thread_id, Date.now());
    if (++neverRanInARow >= 2) pausedUntil = Math.max(pausedUntil, Date.now() + NEVER_RAN_PAUSE_MS);
  }

  /** Optional provider/model overrides for reviewer & gardener spawns; blank uses BB's default. */
  function workerExecution(config: ForgeConfig): { providerId?: string; model?: string } {
    const providerId = config.provider.trim();
    const model = config.model.trim();
    return {
      ...(providerId !== "" ? { providerId } : {}),
      ...(model !== "" ? { model } : {}),
    };
  }

  async function review(row: ThreadRow, force: boolean, signal: AbortSignal): Promise<void> {
    const config = await getConfig();
    const mode = store.mode(row.bot_id, config.defaultMode);
    if (mode === "off" && !force) return store.clearDirty(row.thread_id);
    if (!force && Date.now() < pausedUntil) return;
    if (!force && overBudget(config)) return;
    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try {
      thread = await bb.sdk.threads.get({ threadId: row.thread_id });
    } catch (error) {
      if (isNotFound(error)) return store.clearDirty(row.thread_id);
      throw error;
    }
    if (thread.deletedAt !== null) return store.clearDirty(row.thread_id);
    if (thread.status !== "idle" && thread.status !== "error") return;

    let digest: Digest | null;
    try {
      digest = await readDigest(bb, row.thread_id, row.reflected_seq, signal);
    } catch (error) {
      if (signal.aborted) return;
      const message = `Digest failed: ${errorText(error)}`;
      log.error(`digest of ${row.thread_id} failed: ${errorText(error)}`);
      store.insertRun({
        id: randomUUID().slice(0, 12),
        bot_id: row.bot_id,
        thread_id: row.thread_id,
        from_seq: row.reflected_seq,
        to_seq: row.reflected_seq,
        worker_thread_id: null,
        status: "failed",
        score: 0,
        signals: JSON.stringify({ userTurns: 0, actions: 0, failures: 0, corrections: 0, skillsUsed: [], botSkillsUsed: [] }),
        summary: null,
        error: message,
        started_at: Date.now(),
        finished_at: Date.now(),
      });
      store.clearDirty(row.thread_id);
      return notify();
    }
    if (digest === null) return store.markReflected(row.thread_id, row.reflected_seq, row.dirty_since);
    if (!force && digest.score >= config.minScore && overBudget(config)) return;
    if (store.neverRan(row.thread_id, digest.fromSeq) === 0) {
      for (const name of digest.signals.skillsUsed) store.recordUse(row.bot_id, "native", name, row.thread_id, Date.now());
      store.recordCommands(row.bot_id, row.thread_id, digest.commands, Date.now());
    }
    const run: RunRow = {
      id: randomUUID().slice(0, 12),
      bot_id: row.bot_id,
      thread_id: row.thread_id,
      from_seq: digest.fromSeq,
      to_seq: digest.toSeq,
      worker_thread_id: null,
      status: "running",
      score: digest.score,
      signals: JSON.stringify(digest.signals),
      summary: null,
      error: null,
      started_at: Date.now(),
      finished_at: null,
    };
    if (!force && digest.score < config.minScore) {
      store.insertRun({ ...run, status: "skipped", summary: `Score ${digest.score} is below ${config.minScore}`, finished_at: Date.now() });
      store.markReflected(row.thread_id, digest.toSeq, row.dirty_since);
      if (digest.more) store.requeue(row.thread_id, Date.now() - config.idleMinutes * 60_000);
      return notify();
    }

    const name = scopeName(row.bot_id);
    const scopeKind = scopes.profile(row.bot_id)?.kind ?? "bot";
    const skills =
      mode === "full"
        ? await editableSkills(thread.projectId, thread.environmentId, thread.providerId, digest.signals.skillsUsed).catch((error) => {
            log.warn(`skill lookup failed: ${errorText(error)}`);
            return new Map<string, SkillRef>();
          })
        : new Map<string, SkillRef>();
    if (mode === "full") {
      for (const skillName of digest.signals.botSkillsUsed) {
        const own = store.activeSkill(row.bot_id, skillName);
        if (own) skills.set(skillName, botSkillRef(own));
      }
    }
    const ownSkills = store.activeSkills(row.bot_id);
    const ownTools = store.tools(row.bot_id).filter((tool) => tool.status === "building" || tool.status === "review" || tool.status === "active");
    const repeated = store
      .repeatedCommands(row.bot_id, Date.now() - 30 * DAY_MS, 40)
      .filter((command) => !COMMAND_NOISE.test(command.fingerprint) && (command.threads >= 2 || command.runs >= 4))
      .slice(0, 10);
    store.insertRun(run);
    runs.set(run.id, {
      botId: row.bot_id,
      botName: name,
      mode,
      skills,
      submitted: false,
      touched: false,
      attempts: 0,
      repeatedThreads: Math.max(0, ...repeated.map((command) => command.threads)),
    });
    notify();

    let workerId: string | null = null;
    const environmentPath = (thread as { environmentPath?: string | null }).environmentPath ?? null;
    const reuse = thread.environmentId !== null && thread.environmentId !== undefined && (environmentPath === null || existsSync(environmentPath));
    try {
      const spawnReviewer = (environment: { type: "reuse"; environmentId: string } | { type: "project-default" }) =>
        bb.sdk.threads.spawn({
          projectId: thread.projectId,
          environment,
          prompt: reviewerPrompt({
            botName: name,
            scopeKind,
            mode,
            digest,
            editableSkills: [...skills.keys()],
            botSkills: ownSkills.map((skill) => ({ name: skill.name, description: skill.description })),
            skillRoom: Math.max(0, skillLimit(config, row.bot_id) - ownSkills.length),
            botTools: ownTools.map((tool) => ({ name: tool.name, description: tool.description, status: tool.status })),
            toolRoom: Math.max(0, config.maxToolsPerBot - ownTools.length),
            repeated,
            autoApprove: config.autoApprove,
            today: localDay(),
          }),
          title: `Forge review: ${name}`,
          visibility: "hidden",
          ...workerExecution(config),
          permissionMode: "auto",
          pluginMetadata: { role: "reviewer", runId: run.id },
        });
      const worker = reuse
        ? await spawnReviewer({ type: "reuse", environmentId: thread.environmentId! }).catch((error: unknown) => {
            if (!/Environment unavailable|\b409\b/i.test(errorText(error))) throw error;
            log.info(`reviewer for ${row.thread_id}: its checkout is unavailable, using the project default`);
            return spawnReviewer({ type: "project-default" });
          })
        : await spawnReviewer({ type: "project-default" });
      workerId = worker.id;
      store.updateRun(run.id, { worker_thread_id: worker.id });

      const started = Date.now();
      let sawWork = false;
      while (!signal.aborted && Date.now() - started < REVIEW_TIMEOUT_MS && !runs.get(run.id)?.submitted) {
        await pause(4000, signal);
        const state = await bb.sdk.threads.get({ threadId: worker.id });
        if (state.status === "active" || state.status === "starting" || state.status === "pending") sawWork = true;
        else if (state.status === "error" || (state.status === "idle" && (sawWork || Date.now() - started > 90_000))) break;
      }
      if (signal.aborted) {
        store.updateRun(run.id, { status: "failed", error: "Interrupted by a plugin reload", finished_at: Date.now() });
        return;
      }
      const context = runs.get(run.id);
      const submitted = context?.submitted === true;
      if (!submitted && context?.touched !== true) {
        const cause = await workerError(worker.id);
        neverRan(row, digest, run.id, cause.text, force, config.idleMinutes * 60_000);
        if (cause.rateLimited) {
          pausedUntil = Math.max(pausedUntil, cause.until ?? Date.now() + RATE_LIMIT_PAUSE_MS);
          log.warn(`reviews paused until ${new Date(pausedUntil).toLocaleTimeString()}: the reviewer was rate limited`);
        }
        return;
      }
      neverRanInARow = 0;
      forcedLater.delete(row.thread_id);
      store.updateRun(run.id, {
        status: submitted ? "done" : "failed",
        error: submitted ? null : Date.now() - started >= REVIEW_TIMEOUT_MS ? "Reviewer timed out" : "Reviewer finished without submitting",
        finished_at: Date.now(),
      });
      store.markReflected(row.thread_id, digest.toSeq, row.dirty_since);
      if (digest.more) store.requeue(row.thread_id, Date.now() - config.idleMinutes * 60_000);
    } catch (error) {
      log.error(`review of ${row.thread_id} failed: ${errorText(error)}`);
      if (runs.get(run.id)?.touched === true) {
        store.updateRun(run.id, { status: "failed", error: errorText(error), finished_at: Date.now() });
        store.markReflected(row.thread_id, digest.toSeq, row.dirty_since);
      } else {
        neverRan(row, digest, run.id, errorText(error), force, config.idleMinutes * 60_000);
      }
    } finally {
      runs.delete(run.id);
      if (workerId) await cleanupWorker(workerId);
      notify();
    }
  }

  async function cleanupWorker(threadId: string): Promise<void> {
    await bb.sdk.threads.archive({ threadId }).catch((error) => log.debug(`archive ${threadId}: ${errorText(error)}`));
    await bb.sdk.threads.stop({ threadId }).catch((error) => log.debug(`stop ${threadId}: ${errorText(error)}`));
  }

  // --- gardener ---------------------------------------------------------------
  function sharedSkills(): Array<{ name: string; description: string }> {
    const root = join(bb.server.experimental_dataDir, "skills");
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "SKILL.md")))
        .map((entry) => parseSkillMd(readFileSync(join(root, entry.name, "SKILL.md"), "utf8")))
        .filter((meta): meta is { name: string; description: string } => meta !== null)
        .map((meta) => ({ name: meta.name, description: meta.description.slice(0, 200) }));
    } catch {
      return [];
    }
  }
  function memoryPages(memories: GardenMemory[]): string[] {
    const pages: string[] = [];
    let current: string[] = [];
    let size = 0;
    for (const memory of memories) {
      const block = `[${memory.id}] ${String(memory.timestamp ?? "").slice(0, 10)} · importance ${memory.importance ?? "?"} · ${memory.source}\n${memory.content}`;
      if (size + block.length > GARDEN_PAGE_CHARS && current.length > 0) {
        pages.push(current.join("\n\n"));
        current = [];
        size = 0;
      }
      current.push(block);
      size += block.length + 2;
    }
    if (current.length > 0) pages.push(current.join("\n\n"));
    return pages;
  }
  async function projectFor(scopeId: string): Promise<string | null> {
    const profile = scopes.profile(scopeId);
    if (profile?.kind === "project") return profile.id;
    const linked = profile?.linkedProjectIds ?? [];
    if (linked.length > 0) return linked[0]!;
    for (const run of store.recentRuns(20, scopeId)) {
      if (run.thread_id === GARDEN_THREAD) continue;
      const thread = await bb.sdk.threads.get({ threadId: run.thread_id }).catch(() => null);
      if (thread && thread.deletedAt === null) return thread.projectId;
    }
    return null;
  }
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  async function garden(scopeId: string, force: boolean, signal: AbortSignal): Promise<void> {
    const config = await getConfig();
    const name = scopeName(scopeId);
    const mode = store.mode(scopeId, config.defaultMode);
    const run: RunRow = {
      id: randomUUID().slice(0, 12),
      bot_id: scopeId,
      thread_id: GARDEN_THREAD,
      from_seq: 0,
      to_seq: 0,
      worker_thread_id: null,
      status: "running",
      score: 0,
      signals: JSON.stringify({ garden: true }),
      summary: null,
      error: null,
      started_at: Date.now(),
      finished_at: null,
    };
    const record = (status: "skipped" | "failed", note: string) => {
      store.insertRun({ ...run, status, ...(status === "skipped" ? { summary: note } : { error: note }), finished_at: Date.now() });
      notify();
    };
    if (mode === "off" && !force) return record("skipped", "Forge is off for this target");
    let memories: GardenMemory[];
    try {
      memories = await deps.memory.all(scopeId);
    } catch (error) {
      if (/still setting up/i.test(errorText(error))) {
        if (force) forcedGardens.add(scopeId);
        return;
      }
      return record("failed", `Could not read the memory bank: ${errorText(error)}`);
    }
    const full = mode !== "memory";
    const skills = store.activeSkills(scopeId);
    const tools = store.tools(scopeId).filter((tool) => tool.status === "active");
    run.signals = JSON.stringify({ garden: true, memories: memories.length, skills: skills.length, tools: tools.length });
    if (!force && (full ? skills.length + tools.length : 0) < 5 && memories.length < 30) {
      return record("skipped", `Too little to tidy: ${memories.length} memories, ${skills.length} skills, ${tools.length} tools`);
    }
    const projectId = await projectFor(scopeId);
    if (!projectId) return record("failed", "No project to run the gardener in (no linked project and no reviewed threads)");

    const pages = memoryPages(memories);
    store.insertRun(run);
    gardens.set(run.id, { botId: scopeId, botName: name, full, memories: new Map(memories.map((memory) => [memory.id, memory])), pages, submitted: false, attempts: 0 });
    notify();
    const item = (row: { name: string; description: string; use_count: number; last_used_at: number | null; created_at: number }) => ({
      name: row.name,
      description: row.description,
      uses: row.use_count,
      lastUsed: row.last_used_at === null ? null : day(row.last_used_at),
      created: day(row.created_at),
    });
    let workerId: string | null = null;
    try {
      const worker = await bb.sdk.threads.spawn({
        projectId,
        environment: { type: "project-default" },
        prompt: gardenerPrompt({
          botName: name,
          today: localDay(),
          full,
          autoApprove: config.autoApprove,
          skills: skills.map(item),
          tools: tools.map(item),
          shared: full ? sharedSkills() : [],
          memoryCount: memories.length,
          pages: pages.length,
        }),
        title: `Forge garden: ${name}`,
        visibility: "hidden",
        ...workerExecution(config),
        permissionMode: "auto",
        pluginMetadata: { role: "gardener", runId: run.id },
      });
      workerId = worker.id;
      store.updateRun(run.id, { worker_thread_id: worker.id });
      const started = Date.now();
      let sawWork = false;
      while (!signal.aborted && Date.now() - started < GARDEN_TIMEOUT_MS && !gardens.get(run.id)?.submitted) {
        await pause(4000, signal);
        const state = await bb.sdk.threads.get({ threadId: worker.id });
        if (state.status === "active" || state.status === "starting" || state.status === "pending") sawWork = true;
        else if (state.status === "error" || (state.status === "idle" && (sawWork || Date.now() - started > 90_000))) break;
      }
      if (signal.aborted) {
        store.updateRun(run.id, { status: "failed", error: "Interrupted by a plugin reload", finished_at: Date.now() });
        return;
      }
      const submitted = gardens.get(run.id)?.submitted === true;
      store.updateRun(run.id, {
        status: submitted ? "done" : "failed",
        error: submitted ? null : Date.now() - started >= GARDEN_TIMEOUT_MS ? "Gardener timed out" : "Gardener finished without submitting",
        finished_at: Date.now(),
      });
    } catch (error) {
      log.error(`gardener for ${name} failed: ${errorText(error)}`);
      store.updateRun(run.id, { status: "failed", error: errorText(error), finished_at: Date.now() });
    } finally {
      gardens.delete(run.id);
      if (workerId) await cleanupWorker(workerId);
      notify();
    }
  }

  async function gardenDue(signal: AbortSignal): Promise<void> {
    const config = await getConfig();
    if (config.gardenDays === 0) return;
    const hour = new Date().getHours();
    const night = hour >= 2 && hour < 6;
    const every = config.gardenDays * DAY_MS;
    for (const scope of scopes.list()) {
      if (store.mode(scope.id, config.defaultMode) === "off") continue;
      const last = store.lastGarden(scope.id);
      if (last?.status === "running") continue;
      const age = last ? Date.now() - last.started_at : Number.POSITIVE_INFINITY;
      if (last?.status === "failed" ? age < GARDEN_RETRY_MS : age < every) continue;
      const overdue = last !== undefined && age >= every + 2 * DAY_MS;
      if (!night && !overdue) continue;
      await garden(scope.id, false, signal);
      return;
    }
  }

  bb.background.service("forge-reviewer", {
    async start(signal) {
      for (const stale of store.staleRunning()) {
        store.updateRun(stale.id, { status: "failed", error: "Interrupted by a plugin reload", finished_at: Date.now() });
        if (stale.worker_thread_id) await cleanupWorker(stale.worker_thread_id);
      }
      while (!signal.aborted) {
        try {
          await scopes.refresh(true).catch((error) => log.debug(`scope refresh failed: ${errorText(error)}`));
          await pruneSkills();
          await enforceSkillCap();
          await approveBacklog();
          for (const [threadId, notBefore] of [...forcedLater]) {
            if (Date.now() < Math.max(notBefore, pausedUntil)) continue;
            forcedLater.delete(threadId);
            forced.add(threadId);
          }
          for (const threadId of [...forced]) {
            forced.delete(threadId);
            const row = store.thread(threadId);
            if (row) await review(row, true, signal).catch((error) => log.error(`review of ${row.thread_id} failed: ${errorText(error)}`));
            if (signal.aborted) return;
          }
          const config = await getConfig();
          for (const row of store.dueThreads(Date.now() - config.idleMinutes * 60_000)) {
            if (forced.has(row.thread_id) || forcedLater.has(row.thread_id)) continue;
            await review(row, false, signal).catch((error) => log.error(`review of ${row.thread_id} failed: ${errorText(error)}`));
            if (signal.aborted) return;
          }
          for (const scopeId of [...forcedGardens]) {
            forcedGardens.delete(scopeId);
            await garden(scopeId, true, signal);
            if (signal.aborted) return;
          }
          await gardenDue(signal);
        } catch (error) {
          log.error(`sweep failed: ${errorText(error)}`);
        }
        await sleep(SWEEP_MS, signal);
      }
    },
  });

  bb.events.on("thread.idle", async ({ thread }) => {
    if (thread.originPluginId === bb.pluginId) {
      const tool = store.toolByBuilder(thread.id);
      if (tool?.status === "building") {
        store.updateTool(tool.id, { status_reason: "The builder stopped without submitting. Open its thread to see why, or tell it to continue." });
        notify();
      }
      return;
    }
    const scopeId = await scopes.resolve(thread.id).catch(() => null);
    if (!scopeId) return;
    store.markDirty(thread.id, scopeId, Date.now());
  });

  // --- agent surface ----------------------------------------------------------
  const botOrigin = new Set<string>();
  const dispatch: DispatchObserver = (ctx) => {
    if (ctx.originPluginId === BOTS_PLUGIN_ID && !scopes.cached({ id: ctx.thread.id, parentThreadId: ctx.parentThreadId ?? null, sourceThreadId: null })) {
      if (botOrigin.size > 500) botOrigin.clear();
      botOrigin.add(ctx.thread.id);
      void scopes.refresh(true).catch(() => undefined);
    }
  };

  function roleOf(ctx: PluginAgentConfigurationContext): "reviewer" | "builder" | "gardener" | null {
    const role = ctx.pluginMetadata.role;
    if (role === "reviewer" || role === "builder" || role === "gardener") return role;
    if (store.toolByBuilder(ctx.thread.id)) return "builder";
    const run = store.runByWorker(ctx.thread.id);
    if (run?.status === "running") return run.thread_id === GARDEN_THREAD ? "gardener" : "reviewer";
    return null;
  }

  function withInherited<T extends { name: string }>(scopeId: string, rows: (id: string) => T[]): Array<{ row: T; from: string | null }> {
    const seen = new Set<string>();
    const out: Array<{ row: T; from: string | null }> = [];
    const take = (row: T, from: string | null) => {
      if (seen.has(row.name)) return;
      seen.add(row.name);
      out.push({ row, from });
    };
    for (const row of rows(scopeId)) take(row, null);
    const inherited = scopes.sources(scopeId).map((src) => ({ from: src.name, rows: rows(src.id) }));
    for (let index = 0; inherited.some((source) => index < source.rows.length); index++) {
      for (const source of inherited) if (index < source.rows.length) take(source.rows[index]!, source.from);
    }
    return out;
  }

  const byRecent = <T extends { last_used_at: number | null; created_at: number }>(rows: T[]) =>
    [...rows].sort((a, b) => Math.max(b.last_used_at ?? 0, b.created_at) - Math.max(a.last_used_at ?? 0, a.created_at));

  const byUseful = (rows: SkillRow[]): SkillRow[] => {
    const now = Date.now();
    const tier = (row: SkillRow) =>
      row.use_count > 0 && (row.last_used_at ?? 0) >= now - SKILL_RANK_DAYS * DAY_MS ? 0 : row.use_count === 0 && row.created_at >= now - 3 * DAY_MS ? 1 : row.use_count > 0 ? 2 : 3;
    return [...rows].sort((a, b) => tier(a) - tier(b) || Math.max(b.last_used_at ?? 0, b.created_at) - Math.max(a.last_used_at ?? 0, a.created_at));
  };

  const skillsFor = (scopeId: string) => withInherited(scopeId, (id) => byUseful(store.activeSkills(id)));
  const toolsFor = (scopeId: string) =>
    withInherited(scopeId, (id) => {
      const rows = byRecent(store.activeTools(id));
      return [...rows.filter((row) => row.use_count > 0), ...rows.filter((row) => row.use_count === 0)];
    });
  const tagged = (description: string, from: string | null) => (from ? `(from ${from}) ${description}` : description);

  const agent: AgentSource = {
    flexible: true,
    part(ctx, room) {
      const role = roleOf(ctx);
      if (role === "reviewer") return { tools: REVIEWER_TOOLS, skills: [], instructions: REVIEWER_INSTRUCTIONS };
      if (role === "builder") return { tools: BUILDER_TOOLS, skills: [], instructions: BUILDER_INSTRUCTIONS };
      if (role === "gardener") return { tools: GARDENER_TOOLS, skills: [], instructions: GARDENER_INSTRUCTIONS };
      if (ctx.origin.kind === "fork") return null;
      const botTools = ["forge_skill_load", "forge_tool_run"];
      const scopeId = scopes.cached({ ...ctx.thread, projectId: ctx.project.id });
      if (scopeId) {
        const budget = Math.min(4000, room);
        const toolText = botToolInstructions(
          toolsFor(scopeId).map(({ row, from }) => ({ name: row.name, description: tagged(row.description, from) })),
          Math.floor(budget / 3),
        );
        const skillRoom = Math.min(3900, budget - (toolText === "" ? 0 : toolText.length + 2));
        const skillText = botSkillInstructions(
          skillsFor(scopeId).map(({ row, from }) => ({ name: row.name, description: tagged(row.description, from) })),
          skillRoom,
        );
        const instructions = [skillText, toolText].filter(Boolean).join("\n\n").slice(0, budget);
        return { tools: botTools, skills: ["forge"], ...(instructions ? { instructions } : {}) };
      }
      if (botOrigin.has(ctx.thread.id)) return { tools: botTools, skills: ["forge"], instructions: botSkillInstructions(null) };
      return null;
    },
  };

  bb.agents.registerTool({
    name: "forge_skill_load",
    description: "Load one of your learned Forge skills by name and follow it. Call with no name to list your skills.",
    presentation: { label: { pending: "Loading skill", completed: "Loaded skill" } },
    parameters: z.object({ name: z.string().min(1).max(120).optional().describe("Skill name; omit to list your skills") }),
    async execute({ name }, ctx) {
      const scopeId = await scopes.resolve(ctx.threadId).catch(() => null);
      if (!scopeId) return text("This conversation does not belong to an active Forge scope, so it has no Forge skills.", true);
      const own = skillsFor(scopeId);
      const archived = store
        .skills(scopeId)
        .filter((row) => row.status === "archived" && !own.some((entry) => entry.row.name === row.name))
        .sort((a, b) => b.updated_at - a.updated_at)
        .filter((row, index, rows) => rows.findIndex((other) => other.name === row.name) === index)
        .filter((row) => /^(Made room for |Over the limit of |Not used for )/.test(row.status_reason ?? ""));
      const shelf = () => {
        if (archived.length === 0) return "";
        const names: string[] = [];
        for (const row of archived) {
          if (names.join(", ").length + row.name.length > 600) break;
          names.push(row.name);
        }
        return `\nArchived to stay under your skill limit (load one by name to bring it back): ${names.join(", ")}${names.length < archived.length ? ", ..." : ""}`;
      };
      const listing = () =>
        (own.length === 0 ? "You have no skills yet." : own.map(({ row, from }) => `- ${row.name}: ${tagged(row.description, from)}`).join("\n")) + shelf();
      if (name === undefined) return text(listing());
      const skill = own.find(({ row }) => row.name === name)?.row;
      if (!skill) {
        const shelved = archived.find((row) => row.name === name);
        if (shelved) {
          try {
            await restoreSkill(shelved.id);
          } catch (error) {
            return text(`Could not bring back the archived skill ${JSON.stringify(name)}: ${errorText(error)}`, true);
          }
          store.recordUse(shelved.bot_id, "bot", shelved.name, ctx.threadId, Date.now());
          notify();
          return text(`(Restored from the archive.)\n\n${shelved.content}`);
        }
        const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2);
        const close = archived
          .map((row) => ({ row, hits: words.filter((word) => `${row.name} ${row.description}`.toLowerCase().includes(word)).length }))
          .filter((entry) => entry.hits > 0)
          .sort((a, b) => b.hits - a.hits)
          .slice(0, 3)
          .map((entry) => `- ${entry.row.name} (archived): ${entry.row.description}`);
        return text(`You have no skill named ${JSON.stringify(name)}.${close.length > 0 ? `\nClosest archived skills:\n${close.join("\n")}` : ""}\n${listing()}`, true);
      }
      store.recordUse(skill.bot_id, "bot", skill.name, ctx.threadId, Date.now());
      notify();
      return text(skill.content);
    },
  });

  async function runFor(threadId: string): Promise<{ run: RunRow; context: RunContext } | null> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const run = store.runByWorker(threadId);
      const context = run ? runs.get(run.id) : undefined;
      if (run && context && run.status === "running") {
        context.touched = true;
        return { run, context };
      }
      if (run) return null;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  }
  const NOT_A_REVIEW = "This tool only works inside a running Forge review.";

  bb.agents.registerTool({
    name: "forge_tool_run",
    description:
      "Run one of your Forge tools by name with its arguments. Call with a name and no arguments to see that tool's argument schema; with no name to list your tools.",
    presentation: { label: { pending: "Running tool", completed: "Ran tool" } },
    parameters: z
      .object({
        name: z.string().min(1).max(60).optional().describe("Tool name; omit to list your tools"),
        arguments: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments, matching its schema"),
      })
      .passthrough(),
    async execute(input, ctx) {
      const { name, arguments: nested, ...loose } = input as { name?: string; arguments?: Record<string, unknown> } & Record<string, unknown>;
      let args = nested ?? (Object.keys(loose).length > 0 ? loose : undefined);
      const scopeId = await scopes.resolve(ctx.threadId).catch(() => null);
      if (!scopeId) return text("This conversation does not belong to an active Forge scope, so it has no Forge tools.", true);
      const tools = toolsFor(scopeId);
      const listing = () =>
        tools.length === 0 ? "You have no tools yet." : tools.map(({ row, from }) => `- ${row.name}: ${tagged(row.description, from)}`).join("\n");
      if (name === undefined) return text(listing());
      const tool = tools.find(({ row }) => row.name === name)?.row;
      if (!tool) return text(`You have no active tool named ${JSON.stringify(name)}.\n${listing()}`, true);
      if (nested === undefined && args !== undefined) {
        try {
          const declared = Object.keys(((readManifest(tool.dir).parameters ?? {}) as { properties?: Record<string, unknown> }).properties ?? {});
          if (!Object.keys(args).every((key) => declared.includes(key))) args = undefined;
        } catch {
          args = undefined;
        }
      }
      if (args === undefined) {
        try {
          const manifest = readManifest(tool.dir);
          return text(`${tool.name}: ${manifest.description}\nArguments (JSON Schema): ${JSON.stringify(manifest.parameters)}`);
        } catch (error) {
          return text(errorText(error), true);
        }
      }
      const result = await runTool(tool, args, ctx.signal);
      return text(result.text, result.isError);
    },
  });

  async function toolForBuilder(threadId: string): Promise<ToolRow | null> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const tool = store.toolByBuilder(threadId);
      if (tool) return tool;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  }

  bb.agents.registerTool({
    name: "forge_tool_submit",
    description:
      "Finish building your Forge tool. Forge checks tool.json and runs the test; fix any problem it reports and submit again. Pass ok=false with the reason if the tool cannot be built safely.",
    presentation: { label: { pending: "Submitting tool", completed: "Submitted tool" } },
    parameters: z.object({
      ok: z.boolean().describe("true when the tool is built and its test passes"),
      summary: z.string().trim().min(1).max(1500).describe("What you built, how you tested it, and anything the user should check"),
    }),
    async execute({ ok, summary }, ctx) {
      const tool = await toolForBuilder(ctx.threadId);
      if (!tool) return text("This tool only works in a Forge builder thread.", true);
      if (tool.status !== "building") return text(`This tool is already ${tool.status}.`, true);
      if (!ok) {
        store.updateTool(tool.id, { status: "failed", status_reason: summary });
        notify();
        return text("Recorded that the tool could not be built. You are done.");
      }
      let manifest;
      try {
        manifest = readManifest(tool.dir);
      } catch (error) {
        return text(`${errorText(error)}. Fix it and submit again.`, true);
      }
      if (manifest.name !== tool.name) return text(`tool.json name must be ${JSON.stringify(tool.name)}. Fix it and submit again.`, true);
      const test = await runScript(tool.dir, manifest, manifest.test, "");
      if (test.exitCode !== 0) {
        return text(`The test failed (exit ${test.exitCode}${test.timedOut ? ", timed out" : ""}):\n${(test.stderr || test.stdout).slice(0, 3000)}\nFix it and submit again.`, true);
      }
      store.updateTool(tool.id, { status: "review", status_reason: summary, description: manifest.description });
      notify();
      const autoApprove = (await getConfig()).autoApprove;
      if (autoApprove && effectsOf(tool) === "external") {
        store.updateTool(tool.id, { status_reason: `Waits for review: it can change things outside its own output. ${summary}`.slice(0, 600) });
        notify();
        notifyUser(bb, "Forge: a tool waits for you", `${scopeName(tool.bot_id)}'s new tool ${tool.name} can change external state. Review it on the Forge page.`, (line) => log.debug(line));
        return text(`Submitted. Forge ran the test and it passed. ${tool.name} can change things outside its own output, so it waits on the Forge page for review before activation. You are done; stop now.`);
      }
      if (autoApprove) {
        try {
          await activateTool(tool.id);
          return text(`Submitted. Forge ran the test, it passed, and ${tool.name} is now active. You are done; stop now.`);
        } catch (error) {
          log.warn(`auto-activate ${tool.name}: ${errorText(error)}`);
          return text(`Submitted. The test passed but activating failed (${errorText(error)}), so ${tool.name} waits on the Forge page. You are done; stop now.`);
        }
      }
      notifyUser(bb, "Forge: a tool is ready to review", `${scopeName(tool.bot_id)}'s new tool ${tool.name} passed its test. Review and activate it on the Forge page.`, (line) => log.debug(line));
      return text("Submitted. Forge ran the test and it passed. It is now waiting for review and activation on the Forge page. You are done; stop now.");
    },
  });

  bb.agents.registerTool({
    name: "forge_recall",
    description: "Search existing long-term memory for this scope, to avoid proposing something already known.",
    presentation: { label: { pending: "Checking memory", completed: "Checked memory" } },
    parameters: z.object({ query: z.string().trim().min(1).max(300).describe("A few keywords or a short phrase") }),
    async execute({ query }, ctx) {
      const found = await runFor(ctx.threadId);
      if (!found) return text(NOT_A_REVIEW, true);
      try {
        const { memories } = await recall(found.context.botId, query);
        return text(memories.length === 0 ? "No matching memories." : memories.map((memory) => `[${memory.id}] ${memory.content}`).join("\n"));
      } catch (error) {
        return text(`Memory search failed: ${errorText(error)}`, true);
      }
    },
  });

  bb.agents.registerTool({
    name: "forge_skill_read",
    description: "Read the current SKILL.md of a skill this review may fix.",
    presentation: { label: { pending: "Reading skill", completed: "Read skill" } },
    parameters: z.object({ skill: z.string().min(1).max(120).describe("Skill name from the review brief") }),
    async execute({ skill }, ctx) {
      const found = await runFor(ctx.threadId);
      if (!found) return text(NOT_A_REVIEW, true);
      const ref = found.context.skills.get(skill);
      if (!ref) return text(`"${skill}" is not a skill this review may fix.`, true);
      const content = await readSkill(ref);
      return text(content.content);
    },
  });

  const submission = z.object({
    summary: z.string().trim().min(1).max(600).describe("One sentence on what happened in the stretch"),
    memories: z
      .array(
        z.object({
          content: z.string().trim().min(10).max(1200).describe("The fact, self-contained, with names and absolute dates"),
          importance: z.number().min(0).max(1),
          why: z.string().trim().min(1).max(400).describe("What in the transcript shows this"),
        }),
      )
      .max(5),
    lessons: z
      .array(
        z.object({
          cue: z.string().trim().min(10).max(300).describe("The shape of situation this applies to, general enough to fire on a different task"),
          lesson: z.string().trim().min(10).max(600).describe("The operation to perform, stated so it can be applied and checked"),
          evidence: z.string().trim().min(10).max(600).describe("Event numbers from the transcript (like #412) and the contrast they show"),
          confidence: z.enum(CONFIDENCE).describe("high: an execution contrast shows it. medium: one clear instance. low: a guess, which is not saved"),
        }),
      )
      .max(2)
      .default([]),
    skillFixes: z
      .array(
        z.object({
          skill: z.string().min(1).max(120),
          why: z.string().trim().min(1).max(600).describe("What went wrong and how the change prevents it"),
          content: z.string().min(20).max(100_000).describe("The complete new SKILL.md"),
        }),
      )
      .max(2),
    newSkills: z
      .array(
        z.object({
          name: z.string().regex(SKILL_NAME, "lowercase words joined by hyphens").max(64),
          description: z.string().trim().min(10).max(300).describe("What the skill does and when to use it, in one sentence"),
          body: z.string().trim().min(40).max(20_000).describe("The procedure in Markdown, without frontmatter"),
          why: z.string().trim().min(1).max(600).describe("What in the transcript shows this procedure is non-obvious and will recur"),
        }),
      )
      .max(1)
      .default([]),
    toolRequests: z
      .array(
        z.object({
          name: z.string().regex(TOOL_NAME, "snake_case, 3 to 41 characters").describe("snake_case tool name"),
          description: z.string().trim().min(10).max(300).describe("One sentence: what the tool does and when to call it"),
          arguments: z.string().trim().min(1).max(2000).describe("Each argument: name, type, required or optional, meaning"),
          behavior: z.string().trim().min(20).max(4000).describe("Exactly what it does, step by step, and what it returns"),
          replaces: z.array(z.string().max(400)).max(10).describe("Command lines from the transcript this tool replaces"),
          sideEffects: z.string().trim().min(1).max(1000).describe("Files written, network calls, anything irreversible; or 'none'"),
          effects: z
            .enum(TOOL_EFFECTS)
            .default("external")
            .describe("none: it only reads. own-files: writes only its own output files. external: changes anything else. When unsure, external"),
          why: z.string().trim().min(1).max(600).describe("What in the transcript or repeated commands shows the need"),
        }),
      )
      .max(1)
      .default([]),
  });

  bb.agents.registerTool({
    name: "forge_submit",
    description:
      "Submit this review's result: a summary plus proposed memories, lessons, skill fixes, new skills and tool requests. Call once; empty lists are fine. If it returns problems with your items, fix them and call once more.",
    presentation: { label: { pending: "Submitting review", completed: "Submitted review" } },
    parameters: submission,
    async execute(input, ctx) {
      const found = await runFor(ctx.threadId);
      if (!found) return text(NOT_A_REVIEW, true);
      const { run, context } = found;
      if (context.submitted) return text("This review was already submitted.", true);

      const rejects = new Map<string, string[]>();
      const flag = (key: string, problems: string[]) => {
        if (problems.length > 0) rejects.set(key, problems);
      };
      const secrets = (value: string) => scanForSecrets(value).map((kind) => `it contains ${kind}; never put credentials in a memory, skill or tool`);
      input.memories.forEach((memory, index) => flag(`memory ${index + 1}`, secrets(memory.content)));
      input.lessons.forEach((lesson, index) => {
        const problem = lessonProblem(lesson);
        flag(`lesson ${index + 1}`, [...(problem ? [problem] : []), ...secrets(lessonText(lesson))]);
      });
      for (const fix of input.skillFixes) {
        const ref = context.mode === "full" ? context.skills.get(fix.skill) : undefined;
        if (!ref) continue;
        const current = await readSkill(ref).catch(() => null);
        const keepName = (current && parseSkillMd(current.content)?.name) || fix.skill;
        flag(`skill fix ${fix.skill}`, [...skillProblems(fix.content, keepName), ...secrets(fix.content)]);
      }
      for (const skill of input.newSkills) {
        flag(`new skill ${skill.name}`, [...skillProblems(buildSkillMd(skill.name, skill.description, skill.body), skill.name), ...secrets(`${skill.description}\n${skill.body}`)]);
      }
      for (const request of input.toolRequests) {
        flag(`tool ${request.name}`, secrets([request.description, request.arguments, request.behavior, request.sideEffects, ...request.replaces].join("\n")));
      }
      if (rejects.size > 0 && context.attempts === 0) {
        context.attempts = 1;
        const lines = [...rejects].map(([key, problems]) => `- ${key}: ${problems.join("; ")}`);
        return text(`Not submitted yet. Fix these, then call forge_submit once more with the corrected result (anything still failing is dropped):\n${lines.join("\n")}`, true);
      }
      const dropped = (key: string) => (rejects.has(key) ? `${key}: dropped (${rejects.get(key)!.join("; ")})` : null);

      context.submitted = true;
      const now = Date.now();
      const base = { run_id: run.id, bot_id: run.bot_id, thread_id: run.thread_id, result: null, created_at: now, decided_at: null };
      const outcomes: string[] = [];
      const autoApprove = (await getConfig()).autoApprove;

      for (const [index, lesson] of input.lessons.entries()) {
        const skipped = dropped(`lesson ${index + 1}`);
        if (skipped) {
          outcomes.push(skipped);
          continue;
        }
        const row: ProposalRow = {
          ...base,
          id: randomUUID().slice(0, 12),
          kind: "memory",
          status: "pending",
          title: `Lesson: ${lesson.cue}`.slice(0, 120),
          rationale: lesson.evidence,
          payload: JSON.stringify({ content: lessonText(lesson), importance: lessonImportance(lesson.confidence) } satisfies MemoryPayload),
        };
        store.insertProposal(row);
        await applyMemory(row);
        outcomes.push(`lesson: ${memoryOutcome(row.id)}`);
      }

      for (const [index, memory] of input.memories.entries()) {
        const skipped = dropped(`memory ${index + 1}`);
        if (skipped) {
          outcomes.push(skipped);
          continue;
        }
        const row: ProposalRow = {
          ...base,
          id: randomUUID().slice(0, 12),
          kind: "memory",
          status: "pending",
          title: memory.content.slice(0, 120),
          rationale: memory.why,
          payload: JSON.stringify({ content: memory.content, importance: memory.importance } satisfies MemoryPayload),
        };
        store.insertProposal(row);
        await applyMemory(row);
        outcomes.push(`memory: ${memoryOutcome(row.id)}`);
      }

      for (const fix of input.skillFixes) {
        const ref = context.mode === "full" ? context.skills.get(fix.skill) : undefined;
        if (!ref) {
          outcomes.push(`skill ${fix.skill}: not allowed in this review`);
          continue;
        }
        const skippedFix = dropped(`skill fix ${fix.skill}`);
        if (skippedFix) {
          outcomes.push(skippedFix);
          continue;
        }
        try {
          const current = await readSkill(ref);
          if (current.content === fix.content) {
            outcomes.push(`skill ${fix.skill}: no change`);
            continue;
          }
          const patch = createTwoFilesPatch(ref.filePath, ref.filePath, current.content, fix.content, "current", "proposed", { context: 3 });
          const id = randomUUID().slice(0, 12);
          const held = ref.target === "bot" ? null : sharedSkillHold(current.content, fix.content, (content) => parseSkillMd(content)?.description);
          store.insertProposal({
            ...base,
            id,
            kind: "skill.patch",
            status: "pending",
            title: `Fix the ${fix.skill} skill`,
            rationale: fix.why,
            payload: JSON.stringify({ ...ref, baseRevision: current.revision, before: current.content, after: fix.content, patch, ...(held ? { held } : {}) } satisfies SkillPayload),
          });
          if (held && autoApprove) {
            outcomes.push(`skill ${fix.skill}: waiting for approval (a shared skill, and ${held})`);
            notifyUser(bb, "Forge: a skill fix waits for you", `A fix to the shared skill ${fix.skill} is waiting: ${held}. Approve or reject it on the Forge page.`, (line) => log.debug(line));
            continue;
          }
          outcomes.push(`skill ${fix.skill}: ${await settle(id, autoApprove)}`);
        } catch (error) {
          outcomes.push(`skill ${fix.skill}: ${errorText(error)}`);
        }
      }

      for (const skill of input.newSkills) {
        if (context.mode !== "full") {
          outcomes.push(`new skill ${skill.name}: not allowed in this review`);
          continue;
        }
        const skippedSkill = dropped(`new skill ${skill.name}`);
        if (skippedSkill) {
          outcomes.push(skippedSkill);
          continue;
        }
        if (store.activeSkill(run.bot_id, skill.name)) {
          outcomes.push(`new skill ${skill.name}: already has a skill with this name`);
          continue;
        }
        const alsoHeldBy = store.sameNameElsewhere(run.bot_id, skill.name).map((other) => scopeName(other.bot_id));
        const id = randomUUID().slice(0, 12);
        store.insertProposal({
          ...base,
          id,
          kind: "skill.new",
          status: "pending",
          title: `New skill: ${skill.name}`,
          rationale: skill.why,
          payload: JSON.stringify({
            name: skill.name,
            description: skill.description,
            content: buildSkillMd(skill.name, skill.description, skill.body),
            alsoHeldBy,
          } satisfies NewSkillPayload),
        });
        outcomes.push(`new skill ${skill.name}: ${await settle(id, autoApprove)}`);
      }

      const toolConfig = await getConfig();
      for (const request of input.toolRequests) {
        if (context.mode !== "full") {
          outcomes.push(`tool ${request.name}: not allowed in this review`);
          continue;
        }
        const skippedTool = dropped(`tool ${request.name}`);
        if (skippedTool) {
          outcomes.push(skippedTool);
          continue;
        }
        if (store.liveTool(run.bot_id, request.name)) {
          outcomes.push(`tool ${request.name}: already has a tool with this name`);
          continue;
        }
        if ((context.repeatedThreads ?? 0) < TOOL_MIN_THREADS) {
          outcomes.push(`tool ${request.name}: not built. No command sequence has been run in ${TOOL_MIN_THREADS} separate conversations in the last 30 days yet; ask again once it has`);
          continue;
        }
        if (store.liveToolCount(run.bot_id) >= toolConfig.maxToolsPerBot) {
          outcomes.push(`tool ${request.name}: at its tool limit`);
          continue;
        }
        const spec = [
          `# ${request.name}`,
          "",
          request.description,
          "",
          "## Arguments",
          request.arguments,
          "",
          "## Behavior",
          request.behavior,
          "",
          "## Side effects",
          request.sideEffects,
          ...(request.replaces.length > 0 ? ["", "## Commands it replaces", ...request.replaces.map((line) => `- \`${line.replace(/`/g, "'")}\``)] : []),
        ].join("\n");
        const id = randomUUID().slice(0, 12);
        store.insertProposal({
          ...base,
          id,
          kind: "tool.request",
          status: "pending",
          title: `New tool: ${request.name}`,
          rationale: request.why,
          payload: JSON.stringify({ name: request.name, description: request.description, spec, effects: request.effects } satisfies ToolRequestPayload),
        });
        outcomes.push(`tool ${request.name}: ${await settle(id, autoApprove)}`);
      }

      store.updateRun(run.id, { summary: input.summary });
      notify();
      return text(`Submitted. ${outcomes.length === 0 ? "Nothing proposed." : outcomes.join("; ")}. Your work is done; stop now.`);
    },
  });

  // --- gardener tools ---------------------------------------------------------
  async function gardenFor(threadId: string): Promise<{ run: RunRow; context: GardenContext } | null> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const run = store.runByWorker(threadId);
      const context = run ? gardens.get(run.id) : undefined;
      if (run && context && run.status === "running") return { run, context };
      if (run) return null;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  }
  const NOT_A_GARDEN = "This tool only works inside a running Forge gardener.";

  bb.agents.registerTool({
    name: "forge_garden_read",
    description: "Read one page of memories (page, from 1), or the full SKILL.md of one learned skill (skill).",
    presentation: { label: { pending: "Reading", completed: "Read" } },
    parameters: z.object({
      page: z.number().int().min(1).max(1000).optional().describe("Memory page number, from 1"),
      skill: z.string().min(1).max(120).optional().describe("Name of one learned skill"),
    }),
    async execute({ page, skill }, ctx) {
      const found = await gardenFor(ctx.threadId);
      if (!found) return text(NOT_A_GARDEN, true);
      const { context } = found;
      if (skill !== undefined) {
        const row = store.activeSkill(context.botId, skill);
        return row ? text(row.content) : text(`"${skill}" is not an active learned skill.`, true);
      }
      if (context.pages.length === 0) return text("No memories in this bank.");
      const index = (page ?? 1) - 1;
      if (index >= context.pages.length) return text(`There are only ${context.pages.length} pages.`, true);
      return text(`Memories, page ${index + 1} of ${context.pages.length} (oldest first):\n\n${context.pages[index]}`);
    },
  });

  const why = z.string().trim().min(1).max(400).describe("What is wrong with it, in one sentence");
  const gardenSubmission = z.object({
    summary: z.string().trim().min(1).max(600).describe("One sentence on what you changed and why"),
    forgetMemories: z.array(z.object({ id: z.string().min(1).max(80), why })).max(25).default([]),
    rewriteMemories: z
      .array(
        z.object({
          ids: z.array(z.string().min(1).max(80)).min(1).max(6).describe("Memories this replaces: the first keeps the new text, the others are forgotten"),
          content: z.string().trim().min(10).max(2000).describe("The new text: self-contained, with names and absolute dates"),
          importance: z.number().min(0).max(1),
          why,
        }),
      )
      .max(15)
      .default([]),
    archiveSkills: z.array(z.object({ name: z.string().min(1).max(120), why })).max(10).default([]),
    mergeSkills: z
      .array(
        z.object({
          sources: z.array(z.string().min(1).max(120)).min(2).max(6).describe("Skills this replaces; they are archived"),
          name: z.string().regex(SKILL_NAME, "lowercase words joined by hyphens").max(64),
          description: z.string().trim().min(10).max(300).describe("What the skill does and when to load it, in one sentence"),
          body: z.string().trim().min(40).max(20_000).describe("The merged procedure in Markdown, without frontmatter"),
          why,
        }),
      )
      .max(3)
      .default([]),
    describeSkills: z
      .array(z.object({ name: z.string().min(1).max(120), description: z.string().trim().min(10).max(300).describe("The new one-sentence description"), why }))
      .max(5)
      .default([]),
    archiveTools: z.array(z.object({ name: z.string().min(1).max(60), why })).max(3).default([]),
  });

  bb.agents.registerTool({
    name: "forge_garden_submit",
    description:
      "Submit this gardening pass: a summary plus memories to forget or rewrite, skills to archive, merge or re-describe, and tools to archive. Call once; empty lists are fine. If it returns problems, fix them and call once more.",
    presentation: { label: { pending: "Submitting", completed: "Submitted" } },
    parameters: gardenSubmission,
    async execute(input, ctx) {
      const found = await gardenFor(ctx.threadId);
      if (!found) return text(NOT_A_GARDEN, true);
      const { run, context } = found;
      if (context.submitted) return text("This pass was already submitted.", true);

      const now = Date.now();
      const rejects = new Map<string, string[]>();
      const flag = (key: string, problems: string[]) => {
        if (problems.length > 0) rejects.set(key, problems);
      };
      const secrets = (value: string) => scanForSecrets(value).map((kind) => `it contains ${kind}; never put credentials in a memory or skill`);
      const savedAt = (memory: GardenMemory) => Date.parse(memory.timestamp);
      const recentMemory = (memory: GardenMemory) => now - savedAt(memory) < 7 * DAY_MS;
      const recentSkill = (row: { created_at: number; last_used_at: number | null }) =>
        now - row.created_at < 14 * DAY_MS || (row.last_used_at !== null && now - row.last_used_at < 14 * DAY_MS);
      const memoryIds = new Set<string>();
      const skillNames = new Set<string>();
      const once = (seen: Set<string>, key: string, problems: string[], label: string) => {
        if (seen.has(key)) problems.push(`${label} appears twice in this submission`);
        seen.add(key);
      };
      const memoriesOnly = context.full ? [] : ["this scope learns memories only"];
      const sources = input.archiveSkills.length > 0 ? liveSources() : [];

      input.forgetMemories.forEach((item, index) => {
        const problems: string[] = [];
        const memory = context.memories.get(item.id);
        if (!memory) problems.push(`there is no memory ${item.id} in the bank`);
        else if (recentMemory(memory)) problems.push(`it was saved on ${day(savedAt(memory))}, under 7 days ago, so it stays`);
        once(memoryIds, item.id, problems, `memory ${item.id}`);
        flag(`forget ${index + 1} (${item.id})`, problems);
      });
      input.rewriteMemories.forEach((item, index) => {
        const problems = secrets(item.content);
        item.ids.forEach((id, position) => {
          const memory = context.memories.get(id);
          if (!memory) problems.push(`there is no memory ${id} in the bank`);
          else if (position > 0 && recentMemory(memory)) problems.push(`${id} was saved under 7 days ago and cannot be merged away; list it first`);
          once(memoryIds, id, problems, `memory ${id}`);
        });
        flag(`rewrite ${index + 1}`, problems);
      });
      for (const item of input.archiveSkills) {
        const problems = [...memoriesOnly];
        const row = store.activeSkill(context.botId, item.name);
        if (!row) problems.push(`"${item.name}" is not an active learned skill`);
        else if (recentSkill(row)) problems.push("it was created or loaded in the last 14 days, so it stays");
        else {
          const hold = archiveHold(item.name, sources);
          if (hold) problems.push(`${hold}, so it stays`);
        }
        once(skillNames, item.name, problems, `skill ${item.name}`);
        flag(`archive skill ${item.name}`, problems);
      }
      for (const item of input.mergeSkills) {
        const problems = [...memoriesOnly];
        for (const source of item.sources) {
          if (!store.activeSkill(context.botId, source)) problems.push(`"${source}" is not an active learned skill`);
          once(skillNames, source, problems, `skill ${source}`);
        }
        if (store.activeSkill(context.botId, item.name) && !item.sources.includes(item.name)) {
          problems.push(`already has a skill named ${item.name}; pick another name or list it as a source`);
        }
        problems.push(...skillProblems(buildSkillMd(item.name, item.description, item.body), item.name), ...secrets(`${item.description}\n${item.body}`));
        flag(`merge into ${item.name}`, problems);
      }
      for (const item of input.describeSkills) {
        const problems = [...memoriesOnly, ...secrets(item.description)];
        if (!store.activeSkill(context.botId, item.name)) problems.push(`"${item.name}" is not an active learned skill`);
        once(skillNames, item.name, problems, `skill ${item.name}`);
        flag(`describe ${item.name}`, problems);
      }
      for (const item of input.archiveTools) {
        const problems = [...memoriesOnly];
        const tool = store.liveTool(context.botId, item.name);
        if (!tool || tool.status !== "active") problems.push(`"${item.name}" is not an active tool`);
        else if (recentSkill(tool)) problems.push("it was created or used in the last 14 days, so it stays");
        flag(`archive tool ${item.name}`, problems);
      }
      if (rejects.size > 0 && context.attempts === 0) {
        context.attempts = 1;
        const lines = [...rejects].map(([key, problems]) => `- ${key}: ${problems.join("; ")}`);
        return text(`Not submitted yet. Fix these, then call forge_garden_submit once more (anything still failing is dropped):\n${lines.join("\n")}`, true);
      }
      const dropped = (key: string) => (rejects.has(key) ? `${key}: dropped (${rejects.get(key)!.join("; ")})` : null);

      context.submitted = true;
      const autoApprove = (await getConfig()).autoApprove;
      const base = { run_id: run.id, bot_id: run.bot_id, thread_id: ctx.threadId, result: null, created_at: now, decided_at: null };
      const outcomes: string[] = [];
      const add = async (label: string, row: Pick<ProposalRow, "kind" | "title" | "rationale" | "payload">): Promise<ProposalRow> => {
        const id = randomUUID().slice(0, 12);
        store.insertProposal({ ...base, ...row, title: row.title.slice(0, 120), id, status: "pending" });
        outcomes.push(`${label}: ${await settle(id, autoApprove)}`);
        return store.proposal(id)!;
      };
      const skip = (key: string) => {
        const note = dropped(key);
        if (note) outcomes.push(note);
        return note !== null;
      };

      for (const item of input.archiveSkills) {
        if (skip(`archive skill ${item.name}`)) continue;
        const row = store.activeSkill(context.botId, item.name)!;
        await add(`archive ${item.name}`, {
          kind: "skill.archive",
          title: `Archive skill: ${item.name}`,
          rationale: item.why,
          payload: JSON.stringify({ skillId: row.id, name: item.name } satisfies SkillArchivePayload),
        });
      }
      for (const item of input.mergeSkills) {
        if (skip(`merge into ${item.name}`)) continue;
        for (const source of item.sources) {
          const row = store.activeSkill(context.botId, source);
          if (!row) continue;
          await add(`archive ${source}`, {
            kind: "skill.archive",
            title: `Archive skill: ${source} (merged into ${item.name})`,
            rationale: item.why,
            payload: JSON.stringify({ skillId: row.id, name: source } satisfies SkillArchivePayload),
          });
        }
        await add(`merged skill ${item.name}`, {
          kind: "skill.new",
          title: `Merged skill: ${item.name} (from ${item.sources.join(", ")})`,
          rationale: item.why,
          payload: JSON.stringify({
            name: item.name,
            description: item.description,
            content: buildSkillMd(item.name, item.description, item.body),
            alsoHeldBy: [],
          } satisfies NewSkillPayload),
        });
      }
      for (const item of input.describeSkills) {
        if (skip(`describe ${item.name}`)) continue;
        const row = store.activeSkill(context.botId, item.name);
        if (!row) continue;
        const ref = botSkillRef(row);
        const current = await readSkill(ref);
        const body = current.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
        const after = buildSkillMd(row.name, item.description, body);
        if (after === current.content) {
          outcomes.push(`describe ${item.name}: no change`);
          continue;
        }
        const patch = createTwoFilesPatch(ref.filePath, ref.filePath, current.content, after, "current", "proposed", { context: 3 });
        await add(`describe ${item.name}`, {
          kind: "skill.patch",
          title: `Rewrite the ${item.name} description`,
          rationale: item.why,
          payload: JSON.stringify({ ...ref, baseRevision: current.revision, before: current.content, after, patch } satisfies SkillPayload),
        });
      }
      for (const item of input.archiveTools) {
        if (skip(`archive tool ${item.name}`)) continue;
        const tool = store.liveTool(context.botId, item.name);
        if (!tool) continue;
        await add(`archive tool ${item.name}`, {
          kind: "tool.archive",
          title: `Archive tool: ${item.name}`,
          rationale: item.why,
          payload: JSON.stringify({ toolId: tool.id, name: item.name } satisfies ToolArchivePayload),
        });
      }
      for (const [index, item] of input.rewriteMemories.entries()) {
        if (skip(`rewrite ${index + 1}`)) continue;
        const [first, ...rest] = item.ids as [string, ...string[]];
        const memory = context.memories.get(first)!;
        const patch = createTwoFilesPatch("memory", "memory", `${memory.content}\n`, `${item.content}\n`, "current", "proposed", { context: 3 });
        const rewritten = await add(`rewrite ${first}`, {
          kind: "memory.update",
          title: `${rest.length > 0 ? `Merge ${item.ids.length} memories` : "Rewrite memory"}: ${item.content}`,
          rationale: item.why,
          payload: JSON.stringify({
            memoryId: first,
            before: memory.content,
            after: item.content,
            importanceBefore: memory.importance ?? 0.6,
            importanceAfter: item.importance,
            patch,
          } satisfies MemoryUpdatePayload),
        });
        if (autoApprove && rewritten.status !== "applied") {
          if (rest.length > 0) outcomes.push(`kept ${rest.join(", ")}: the merged text was not saved`);
          continue;
        }
        for (const id of rest) {
          const gone = context.memories.get(id)!;
          await add(`forget ${id}`, {
            kind: "memory.forget",
            title: `Forget (merged into ${first}): ${gone.content}`,
            rationale: item.why,
            payload: JSON.stringify({ memoryId: id, content: gone.content, importance: gone.importance ?? 0.6 } satisfies MemoryForgetPayload),
          });
        }
      }
      for (const [index, item] of input.forgetMemories.entries()) {
        if (skip(`forget ${index + 1} (${item.id})`)) continue;
        const memory = context.memories.get(item.id)!;
        await add(`forget ${item.id}`, {
          kind: "memory.forget",
          title: `Forget: ${memory.content}`,
          rationale: item.why,
          payload: JSON.stringify({ memoryId: item.id, content: memory.content, importance: memory.importance ?? 0.6 } satisfies MemoryForgetPayload),
        });
      }

      store.updateRun(run.id, { summary: input.summary });
      notify();
      return text(`Submitted. ${outcomes.length === 0 ? "Nothing changed." : outcomes.join("; ")}. Your work is done; stop now.`);
    },
  });

  // --- RPC --------------------------------------------------------------------
  const refreshBriefly = () => Promise.race([scopes.refresh().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 3000))]);

  async function overview(scopeId: string | null) {
    await refreshBriefly();
    const config = await getConfig();
    const pending = store.pendingCounts();
    return {
      scopeKind: scopes.activeKind(),
      bots: scopes.list().map((scope) => ({
        id: scope.id,
        name: scope.name,
        kind: scope.kind,
        mode: store.mode(scope.id, config.defaultMode),
        pending: pending.get(scope.id) ?? 0,
      })),
      proposals: store.proposals({ botId: scopeId ?? undefined, limit: 150 }).map(toProposal),
      runs: store.recentRuns(40, scopeId ?? undefined).map(toRun),
      config,
      reviewsToday: store.reviewsSince(startOfDay()),
      lastDay: store.activitySince(Date.now() - 24 * 60 * 60 * 1000),
      skills: store.skills(scopeId ?? undefined).map(toSkill),
      tools: store.tools(scopeId ?? undefined).map(toTool),
      nativeUses: store.nativeUses(scopeId ?? undefined).map((use) => ({ botId: use.bot_id, name: use.name, uses: use.uses, lastUsedAt: use.last_used_at })),
    };
  }

  async function queueReview(threadId: string): Promise<{ queued: boolean; reason: string }> {
    const scopeId = await scopes.resolve(threadId).catch(() => null);
    if (!scopeId) return { queued: false, reason: "That thread does not belong to an active Forge scope." };
    if (!store.thread(threadId)) store.markDirty(threadId, scopeId, Date.now());
    forcedLater.delete(threadId);
    forced.add(threadId);
    wake?.();
    return { queued: true, reason: `Queued a review of ${threadId} for ${scopeName(scopeId)}.` };
  }

  bb.rpc.register(rpcContract, {
    forge_overview: ({ botId }) => overview(botId),
    forge_set_mode: async ({ botId, mode }) => {
      store.setMode(botId, mode);
      notify();
      return { ok: true as const };
    },
    forge_approve: ({ id }) => approve(id),
    forge_reject: async ({ id }) => reject(id),
    forge_undo: ({ id }) => undo(id),
    forge_review_now: ({ threadId }) => queueReview(threadId),
    forge_skill_get: async ({ id }) => ({ content: requireSkill(id).content }),
    forge_skill_set_status: ({ id, status }) => (status === "archived" ? archiveSkill(id, "Archived from Forge") : restoreSkill(id)),
    forge_skill_promote: async ({ id }) => ({ path: await promoteSkill(id) }),
    forge_tool_files: async ({ id }) => ({ files: readToolFiles(requireTool(id).dir) }),
    forge_tool_activate: ({ id }) => activateTool(id),
    forge_tool_set_status: ({ id, status }) => (status === "archived" ? Promise.resolve(archiveTool(id, "Archived from Forge")) : restoreTool(id)),
  });

  // --- CLI --------------------------------------------------------------------
  async function targetFor(idOrName: string): Promise<{ id: string; name: string }> {
    await scopes.refresh(true);
    const found = scopes.find(idOrName);
    if (!found) throw new PluginCliError(`No bot or project matches "${idOrName}".`, { code: "scope_not_found", hint: "Run `bb forge status` to see ids and names." });
    return found;
  }
  const json = { type: "boolean", description: "Emit machine-readable JSON" } as const;
  const idArgument = { name: "id", description: "Proposal id from `bb forge list`", required: true } as const;
  const formatProposal = (proposal: Proposal) =>
    `[${proposal.id}] ${proposal.status.padEnd(8)} ${proposal.kind.padEnd(11)} ${proposal.botName}: ${proposal.kind === "memory" ? proposal.body : proposal.title}` +
    (proposal.note && proposal.status === "failed" ? `\n    (${proposal.note})` : "");
  const decide = (action: (id: string) => Promise<Proposal> | Proposal, verb: string) =>
    cliCommand({
      summary: `${verb} a proposal`,
      positionals: [idArgument],
      options: { json },
      async run(input) {
        try {
          const proposal = await action(input.positionals.id);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(proposal) : formatProposal(proposal) };
        } catch (error) {
          throw new PluginCliError(errorText(error), { code: "proposal_error" });
        }
      },
    });
  const skillAction = (action: (id: string) => Promise<BotSkill>, summary: string) =>
    cliCommand({
      summary,
      positionals: [{ name: "id", description: "Skill id from `bb forge skills`", required: true }],
      options: { json },
      async run(input) {
        try {
          const skill = await action(input.positionals.id);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(skill) : `${skill.botName}/${skill.name}: ${skill.status}` };
        } catch (error) {
          throw new PluginCliError(errorText(error), { code: "skill_error" });
        }
      },
    });
  const toolAction = (action: (id: string) => Promise<BotTool>, summary: string) =>
    cliCommand({
      summary,
      positionals: [{ name: "id", description: "Tool id from `bb forge tools`", required: true }],
      options: { json },
      async run(input) {
        try {
          const tool = await action(input.positionals.id);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(tool) : `${tool.botName}/${tool.name}: ${tool.status}` };
        } catch (error) {
          throw new PluginCliError(errorText(error), { code: "tool_error" });
        }
      },
    });

  const cli: Record<string, PluginCliCommand> = {
    status: cliCommand({
      summary: "Learning modes, settings, and today's review count",
      positionals: [],
      options: { json },
      async run(input) {
        const state = await overview(null);
        const summary = { scopeKind: state.scopeKind, config: state.config, reviewsToday: state.reviewsToday, lastDay: state.lastDay, targets: state.bots };
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(summary) };
        const modelText = [state.config.provider, state.config.model].filter(Boolean).join("/") || "BB default";
        const lines = [
          `Scope mode: ${state.scopeKind}`,
          `Reviews today: ${state.reviewsToday} of ${state.config.dailyReviewCap}`,
          `Last 24 hours: ${describeActivity(state.lastDay)}`,
          `Idle before review: ${state.config.idleMinutes} min; min score ${state.config.minScore}; reviewer ${modelText}; default mode ${state.config.defaultMode}`,
          `Auto-approve: ${state.config.autoApprove ? "on (skill fixes, new skills and safe tools apply at once; undo on the Forge page)" : "off (skill fixes, new skills and tools wait for you)"}`,
          ...state.bots.map((bot) => `  ${bot.name} (${bot.id}, ${bot.kind}): ${bot.mode}, ${bot.pending} waiting`),
        ];
        return { exitCode: 0, stdout: lines.join("\n") };
      },
    }),
    list: cliCommand({
      summary: "Recent proposals, newest first",
      positionals: [],
      options: {
        bot: { type: "string", description: "Only this bot or project (id or exact name)" },
        pending: { type: "boolean", description: "Only proposals waiting for review" },
        limit: { type: "integer", min: 1, max: 150, default: 30, description: "How many to show" },
        json,
      },
      async run(input) {
        const target = input.options.bot ? await targetFor(input.options.bot) : null;
        const rows = store.proposals({ botId: target?.id, status: input.options.pending ? "pending" : undefined, limit: input.options.limit }).map(toProposal);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        return { exitCode: 0, stdout: rows.length === 0 ? "No proposals." : rows.map(formatProposal).join("\n") };
      },
    }),
    show: cliCommand({
      summary: "One proposal in full, with the diff for a skill fix",
      positionals: [idArgument],
      options: { json },
      async run(input) {
        const row = store.proposal(input.positionals.id);
        if (!row) throw new PluginCliError(`No proposal ${input.positionals.id}`, { code: "proposal_not_found" });
        const proposal = toProposal(row);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(proposal) };
        const lines = [formatProposal(proposal), `Why: ${proposal.rationale}`, `From thread ${proposal.threadId}, run ${proposal.runId}`];
        if (proposal.patch) lines.push("", proposal.patch);
        if (proposal.content) lines.push("", proposal.content);
        if (proposal.note && proposal.status === "pending") lines.push(`Note: ${proposal.note}`);
        return { exitCode: 0, stdout: lines.join("\n") };
      },
    }),
    approve: decide(approve, "Approve"),
    reject: decide(reject, "Reject"),
    undo: decide(undo, "Undo an applied"),
    mode: cliCommand({
      summary: "Set how much a bot or project learns: off, memory, or full",
      positionals: [
        { name: "target", description: "Bot or project id or exact name", required: true },
        { name: "mode", description: "off | memory | full", required: true },
      ],
      options: { json },
      async run(input) {
        const mode = z.enum(BOT_MODES).safeParse(input.positionals.mode);
        if (!mode.success) throw new PluginCliError("mode must be off, memory, or full", { code: "invalid_mode" });
        const target = await targetFor(input.positionals.target);
        store.setMode(target.id, mode.data);
        notify();
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ target: target.id, mode: mode.data }) : `${target.name}: ${mode.data}` };
      },
    }),
    garden: cliCommand({
      summary: "Tidy one bot/project's memories, skills and tools now; runs in the background",
      positionals: [{ name: "target", description: "Bot or project id or exact name", required: true }],
      options: { json },
      async run(input) {
        const target = await targetFor(input.positionals.target);
        forcedGardens.add(target.id);
        wake?.();
        const reason = `Queued a gardener run for ${target.name}. It starts within a minute and takes several minutes; follow it with \`bb forge runs\` and \`bb forge list --bot "${target.name}"\`.`;
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ queued: true, reason }) : reason };
      },
    }),
    week: cliCommand({
      summary: "Summary of what Forge saved, applied, archived and gardened over the last N days",
      positionals: [],
      options: { days: { type: "integer", min: 1, max: 60, default: 7, description: "How many days back" }, json },
      async run(input) {
        const days = input.options.days;
        const since = Date.now() - days * DAY_MS;
        const data = store.weekly(since);
        if (input.options.json) {
          const named = <T extends { bot_id: string }>(rows: T[]) => rows.map((row) => ({ ...row, target: scopeName(row.bot_id) }));
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              since: day(since),
              autoApprove: (await getConfig()).autoApprove,
              proposals: named(data.proposals),
              archivedSkills: named(data.archivedSkills),
              neverUsed: named(data.neverUsed),
              tools: named(data.tools),
              gardens: data.gardens.map(toRun),
            }),
          };
        }
        const LABEL: Record<string, string> = {
          "memory/applied": "memories saved",
          "memory/rejected": "duplicate memories refused",
          "skill.new/applied": "new skills",
          "skill.patch/applied": "skill fixes",
          "tool.request/applied": "tools requested",
          "skill.archive/applied": "skills archived by the gardener",
          "tool.archive/applied": "tools archived by the gardener",
          "memory.forget/applied": "memories forgotten by the gardener",
          "memory.update/applied": "memories rewritten by the gardener",
        };
        const ids = [...new Set([...data.proposals, ...data.archivedSkills, ...data.neverUsed, ...data.tools, ...data.gardens].map((row) => row.bot_id))];
        const lines = [`Forge, last ${days} days (since ${day(since)}). Undo anything on the Forge page under Learned, or with \`bb forge undo <id>\`.`];
        for (const id of ids.sort((a, b) => scopeName(a).localeCompare(scopeName(b)))) {
          lines.push("", scopeName(id));
          const counts = data.proposals
            .filter((row) => row.bot_id === id)
            .map((row) => `${row.n} ${LABEL[`${row.kind}/${row.status}`] ?? `${row.kind} ${row.status}`}`);
          if (counts.length > 0) lines.push(`  ${counts.join(", ")}`);
          const archived = data.archivedSkills.filter((row) => row.bot_id === id);
          if (archived.length > 0) lines.push(`  skills archived: ${archived.map((row) => `${row.name} (${row.status_reason ?? "archived"})`).join("; ")}`);
          const never = data.neverUsed.find((row) => row.bot_id === id);
          if (never && never.never > 0) lines.push(`  never loaded: ${never.never} of ${never.active} active skills`);
          const tools = data.tools.filter((row) => row.bot_id === id);
          if (tools.length > 0) lines.push(`  tools: ${tools.map((row) => `${row.name} (${row.status}, used ${row.use_count}x)`).join("; ")}`);
          for (const run of data.gardens.filter((row) => row.bot_id === id)) {
            lines.push(`  gardener ${day(run.started_at)}: ${run.status}${run.summary ? `: ${run.summary}` : run.error ? `: ${run.error}` : ""}`);
          }
        }
        return { exitCode: 0, stdout: lines.join("\n") };
      },
    }),
    review: cliCommand({
      summary: "Review a thread now, ignoring the idle wait, score, and daily cap",
      positionals: [{ name: "thread", description: "Thread id", required: true }],
      options: { json },
      async run(input) {
        const result = await queueReview(input.positionals.thread);
        return { exitCode: result.queued ? 0 : 1, stdout: input.options.json ? JSON.stringify(result) : result.reason };
      },
    }),
    skills: cliCommand({
      summary: "Learned skills with use counts (active only unless --all)",
      positionals: [],
      options: {
        bot: { type: "string", description: "Only this bot or project (id or exact name)" },
        all: { type: "boolean", description: "Include archived and promoted skills" },
        json,
      },
      async run(input) {
        const target = input.options.bot ? await targetFor(input.options.bot) : null;
        const rows = store
          .skills(target?.id)
          .filter((row) => input.options.all || row.status === "active")
          .map(toSkill);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        const lines = rows.map(
          (skill) =>
            `[${skill.id}] ${skill.status.padEnd(8)} ${skill.botName}/${skill.name}  used ${skill.useCount}x` +
            (skill.lastUsedAt ? `, last ${new Date(skill.lastUsedAt).toLocaleDateString()}` : ", never") +
            `\n    ${skill.description}` +
            (skill.statusReason ? `\n    (${skill.statusReason})` : ""),
        );
        return { exitCode: 0, stdout: lines.length === 0 ? "No skills." : lines.join("\n") };
      },
    }),
    "skill-show": cliCommand({
      summary: "Print one learned skill's SKILL.md",
      positionals: [{ name: "id", description: "Skill id from `bb forge skills`", required: true }],
      options: {},
      async run(input) {
        const row = store.skill(input.positionals.id);
        if (!row) throw new PluginCliError(`No skill ${input.positionals.id}`, { code: "skill_not_found" });
        return { exitCode: 0, stdout: row.content };
      },
    }),
    archive: cliCommand({
      summary: "Archive a learned skill. Without --yes it only says what it would do",
      positionals: [{ name: "id", description: "Skill id from `bb forge skills`", required: true }],
      options: {
        yes: { type: "boolean", description: "Go ahead and archive" },
        force: { type: "boolean", description: "Archive even though AGENTS.md/CLAUDE.md names the skill" },
        json,
      },
      async run(input) {
        try {
          const row = requireSkill(input.positionals.id);
          const hold = archiveHold(row.name, liveSources());
          const line = `${scopeName(row.bot_id)}/${row.name} (${row.use_count} loads, last loaded ${row.last_used_at ? new Date(row.last_used_at).toISOString().slice(0, 10) : "never"})`;
          if (hold && !input.options.force) {
            throw new PluginCliError(`Not archived: ${hold}. Use --yes --force only if that is out of date.`, { code: "skill_in_use" });
          }
          if (!input.options.yes) {
            return { exitCode: 1, stdout: `Would archive ${line}${hold ? ` (${hold})` : ""}. Nothing changed. Re-run with --yes to archive it.` };
          }
          const skill = archiveSkill(input.positionals.id, "Archived from the CLI");
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(skill) : `${skill.botName}/${skill.name}: ${skill.status}` };
        } catch (error) {
          if (error instanceof PluginCliError) throw error;
          throw new PluginCliError(errorText(error), { code: "skill_error" });
        }
      },
    }),
    restore: skillAction(restoreSkill, "Restore an archived skill"),
    promote: cliCommand({
      summary: "Copy a learned skill into shared BB skills (~/.bb/skills) so every thread sees it",
      positionals: [{ name: "id", description: "Skill id from `bb forge skills`", required: true }],
      options: { json },
      async run(input) {
        try {
          const path = await promoteSkill(input.positionals.id);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ path }) : `Promoted to ${path}` };
        } catch (error) {
          throw new PluginCliError(errorText(error), { code: "skill_error" });
        }
      },
    }),
    tools: cliCommand({
      summary: "Learned script tools with status and use counts",
      positionals: [],
      options: { bot: { type: "string", description: "Only this bot or project (id or exact name)" }, json },
      async run(input) {
        const target = input.options.bot ? await targetFor(input.options.bot) : null;
        const rows = store.tools(target?.id).map(toTool);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        const lines = rows.map(
          (tool) =>
            `[${tool.id}] ${tool.status.padEnd(8)} ${tool.botName}/${tool.name}  used ${tool.useCount}x` +
            (tool.codeMatches === false ? "  FILES CHANGED" : "") +
            `\n    ${tool.description}\n    ${tool.dir}` +
            (tool.statusReason ? `\n    (${tool.statusReason.slice(0, 300)})` : ""),
        );
        return { exitCode: 0, stdout: lines.length === 0 ? "No tools." : lines.join("\n") };
      },
    }),
    "tool-show": cliCommand({
      summary: "Print every file of a tool, for review",
      positionals: [{ name: "id", description: "Tool id from `bb forge tools`", required: true }],
      options: {},
      async run(input) {
        const row = store.tool(input.positionals.id);
        if (!row) throw new PluginCliError(`No tool ${input.positionals.id}`, { code: "tool_not_found" });
        const files = readToolFiles(row.dir);
        return { exitCode: 0, stdout: files.map((file) => `===== ${file.path}${file.truncated ? " (truncated)" : ""}\n${file.content}`).join("\n\n") };
      },
    }),
    "tool-activate": toolAction(activateTool, "Run a tool's test and activate it (after reading its code)"),
    "tool-archive": toolAction(async (id) => archiveTool(id, "Archived from the CLI"), "Hide a tool"),
    "tool-restore": toolAction(restoreTool, "Bring back an archived tool (back to review if its files changed)"),
    "tool-run": cliCommand({
      summary: "Run an active tool by id with JSON arguments",
      positionals: [
        { name: "id", description: "Tool id from `bb forge tools`", required: true },
        { name: "args", description: "JSON object of arguments (default {})", required: false },
      ],
      options: {},
      async run(input) {
        const row = store.tool(input.positionals.id);
        if (!row) throw new PluginCliError(`No tool ${input.positionals.id}`, { code: "tool_not_found" });
        if (row.status !== "active") throw new PluginCliError(`Tool ${row.name} is ${row.status}`, { code: "tool_not_active" });
        let args: unknown;
        try {
          args = JSON.parse(input.positionals.args ?? "{}");
        } catch {
          throw new PluginCliError("args must be a JSON object", { code: "invalid_args" });
        }
        const result = await runTool(row, args);
        return result.isError ? { exitCode: 1, stderr: result.text } : { exitCode: 0, stdout: result.text };
      },
    }),
    runs: cliCommand({
      summary: "Recent review runs, including skipped ones",
      positionals: [],
      options: { limit: { type: "integer", min: 1, max: 40, default: 15, description: "How many to show" }, json },
      async run(input) {
        const rows = store.recentRuns(input.options.limit).map(toRun);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        const lines = rows.map(
          (run) =>
            `${new Date(run.startedAt).toLocaleString()}  ${run.status.padEnd(7)} score ${run.score}  ${run.botName}  ${run.threadId}` +
            (run.summary || run.error ? `\n    ${run.error ?? run.summary}` : ""),
        );
        return { exitCode: 0, stdout: lines.length === 0 ? "No runs yet." : lines.join("\n") };
      },
    }),
    config: cliCommand({
      summary: "Show or change a setting: idleMinutes, dailyReviewCap, minScore, provider, model, defaultMode, pruneDays, maxSkillsPerBot, skillLimits, maxToolsPerBot, autoApprove, gardenDays",
      positionals: [
        { name: "key", description: "Setting name", required: false },
        { name: "value", description: "New value (pass \"\" to clear provider/model)", required: false },
      ],
      options: { json },
      async run(input) {
        const { key, value } = input.positionals;
        if (key === undefined) return { exitCode: 0, stdout: JSON.stringify(await getConfig(), null, input.options.json ? 0 : 2) };
        if (!(key in DEFAULT_CONFIG)) throw new PluginCliError(`Unknown setting ${key}`, { code: "invalid_setting" });
        if (value === undefined) throw new PluginCliError("Give a value", { code: "invalid_setting" });
        const kind = typeof DEFAULT_CONFIG[key as keyof ForgeConfig];
        const flag = /^(true|on|yes)$/i.test(value) ? true : /^(false|off|no)$/i.test(value) ? false : undefined;
        if (kind === "boolean" && flag === undefined) throw new PluginCliError(`${key} takes on or off`, { code: "invalid_setting" });
        let typed: unknown = kind === "number" ? Number(value) : kind === "boolean" ? flag : value;
        if (kind === "object") {
          try {
            typed = JSON.parse(value);
          } catch {
            throw new PluginCliError(`${key} takes JSON, for example '{"scope_id":20}'`, { code: "invalid_setting" });
          }
        }
        try {
          const next = await setConfig({ [key]: typed } as Partial<ForgeConfig>);
          notify();
          return { exitCode: 0, stdout: JSON.stringify(next, null, input.options.json ? 0 : 2) };
        } catch (error) {
          throw new PluginCliError(errorText(error), { code: "invalid_setting" });
        }
      },
    }),
  };

  return { agent, dispatch, cli, clearOverrides, notify };
}
