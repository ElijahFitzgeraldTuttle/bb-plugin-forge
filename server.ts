// bb-plugin-forge — standalone continuous learning & semantic memory for BB.
//
// Bundles:
//   - Forge (forge/): reviews idle threads to learn durable memories, skills,
//     and script tools, plus a weekly gardener that tidies each bank.
//   - Memory (memory/): local Mnemosyne semantic memory banks (Python sidecar
//     with local embeddings) and the Memory sidebar page.
//   - Hybrid scope resolver (lib/scopes.ts): learns per-bot when Bots Sidebar
//     (`bots-sidebar`) is installed, or per-project on plain BB installs.
import { dirname } from "node:path";
import { defineCli, type BbPluginApi, type PluginCliCommand } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { composeConfigure, composeDispatch } from "./lib/agents";
import { scopedLog } from "./lib/log";
import { createScopeResolver, SCOPE_MODES, type ScopeMode } from "./lib/scopes";
import { createForge, DEFAULT_CONFIG } from "./forge/server";
import type { ForgeConfig } from "./forge/contract";
import { createMemory } from "./memory/server";

export default async function plugin(bb: BbPluginApi) {
  const dataDir = dirname(bb.storage.database().name);

  const settings = bb.settings.define({
    scopeMode: {
      type: "select",
      label: "Learning scope",
      description:
        "auto: learn per bot when Bots Sidebar is installed, or per BB project otherwise. Pick bots, projects, or both to override.",
      options: [...SCOPE_MODES],
      default: "auto",
    },
    defaultMode: {
      type: "select",
      label: "Default learning mode",
      description: "off: do not review. memory: save memories only. full: memories, skill fixes, new skills, and script tools.",
      options: ["off", "memory", "full"],
      default: DEFAULT_CONFIG.defaultMode,
    },
    autoApprove: {
      type: "boolean",
      label: "Auto-approve proposals",
      description:
        "Apply skill fixes, new skills, and read-only tools immediately without waiting on the Forge page. Shared-skill rewrites and external tools still wait for review.",
      default: DEFAULT_CONFIG.autoApprove,
    },
    reviewerProvider: {
      type: "string",
      label: "Reviewer provider (optional)",
      description: "Provider id for background reviewer and gardener threads (for example claude-code). Leave blank to use BB's default provider.",
      default: "",
    },
    reviewerModel: {
      type: "string",
      label: "Reviewer model (optional)",
      description: "Model id for background reviewer and gardener threads (for example claude-sonnet-5-5). Leave blank to use BB's default model.",
      default: "",
    },
    idleMinutes: {
      type: "number",
      label: "Idle minutes before review",
      description: "Wait this many quiet minutes after a thread goes idle before reviewing it (1-1440).",
      experimental_schema: z.number().int().min(1).max(24 * 60),
      default: DEFAULT_CONFIG.idleMinutes,
    },
    dailyReviewCap: {
      type: "number",
      label: "Daily review cap",
      description: "Maximum background reviewer threads per day, paced across the day (0-500).",
      experimental_schema: z.number().int().min(0).max(500),
      default: DEFAULT_CONFIG.dailyReviewCap,
    },
    minScore: {
      type: "number",
      label: "Minimum review score",
      description: "Skip routine threads scoring below this threshold (0-50).",
      experimental_schema: z.number().min(0).max(50),
      default: DEFAULT_CONFIG.minScore,
    },
    gardenDays: {
      type: "number",
      label: "Weekly gardener interval (days)",
      description: "Tidy each bank's memories, skills, and tools every N days between 2 and 6 AM local time (0 turns it off).",
      experimental_schema: z.number().int().min(0).max(90),
      default: DEFAULT_CONFIG.gardenDays,
    },
    pruneDays: {
      type: "number",
      label: "Unused skill archive days",
      description: "Archive learned skills that have not been loaded for this many days (1-365).",
      experimental_schema: z.number().int().min(1).max(365),
      default: DEFAULT_CONFIG.pruneDays,
    },
    maxSkillsPerBot: {
      type: "number",
      label: "Max active skills per scope",
      description: "Maximum active learned skills per bot or project before least-used ones archive (1-100).",
      experimental_schema: z.number().int().min(1).max(100),
      default: DEFAULT_CONFIG.maxSkillsPerBot,
    },
    maxToolsPerBot: {
      type: "number",
      label: "Max tools per scope",
      description: "Maximum Forge script tools per bot or project (1-50).",
      experimental_schema: z.number().int().min(1).max(50),
      default: DEFAULT_CONFIG.maxToolsPerBot,
    },
    enableMemorySleep: {
      type: "boolean",
      label: "Background episodic memory summaries",
      description: "Optional: summarize week-old memories in the background using the local `claude` CLI. Off by default.",
      default: false,
    },
  });

  let currentSettings = await settings.get();
  const toForgeDefaults = (s: typeof currentSettings): Partial<ForgeConfig> => ({
    defaultMode: s.defaultMode === "off" || s.defaultMode === "memory" ? s.defaultMode : "full",
    autoApprove: s.autoApprove === true,
    provider: typeof s.reviewerProvider === "string" ? s.reviewerProvider.trim() : "",
    model: typeof s.reviewerModel === "string" ? s.reviewerModel.trim() : "",
    idleMinutes: typeof s.idleMinutes === "number" ? s.idleMinutes : DEFAULT_CONFIG.idleMinutes,
    dailyReviewCap: typeof s.dailyReviewCap === "number" ? s.dailyReviewCap : DEFAULT_CONFIG.dailyReviewCap,
    minScore: typeof s.minScore === "number" ? s.minScore : DEFAULT_CONFIG.minScore,
    gardenDays: typeof s.gardenDays === "number" ? s.gardenDays : DEFAULT_CONFIG.gardenDays,
    pruneDays: typeof s.pruneDays === "number" ? s.pruneDays : DEFAULT_CONFIG.pruneDays,
    maxSkillsPerBot: typeof s.maxSkillsPerBot === "number" ? s.maxSkillsPerBot : DEFAULT_CONFIG.maxSkillsPerBot,
    maxToolsPerBot: typeof s.maxToolsPerBot === "number" ? s.maxToolsPerBot : DEFAULT_CONFIG.maxToolsPerBot,
  });

  const scopes = createScopeResolver(bb, {
    mode: () => {
      const m = currentSettings.scopeMode;
      return m === "bots" || m === "projects" || m === "both" ? (m as ScopeMode) : "auto";
    },
  });

  const memory = createMemory(bb, {
    scopes,
    log: scopedLog(bb.log, "memory"),
    dataDir,
    sleepEnabled: () => currentSettings.enableMemorySleep === true,
  });
  const forge = await createForge(bb, {
    scopes,
    memory: memory.api,
    log: scopedLog(bb.log, "forge"),
    settingsDefaults: () => toForgeDefaults(currentSettings),
  });

  settings.onChange((next) => {
    const prev = currentSettings;
    currentSettings = next;
    const changed: Array<keyof ForgeConfig> = [];
    if (next.defaultMode !== prev.defaultMode) changed.push("defaultMode");
    if (next.autoApprove !== prev.autoApprove) changed.push("autoApprove");
    if (next.reviewerProvider !== prev.reviewerProvider) changed.push("provider");
    if (next.reviewerModel !== prev.reviewerModel) changed.push("model");
    if (next.idleMinutes !== prev.idleMinutes) changed.push("idleMinutes");
    if (next.dailyReviewCap !== prev.dailyReviewCap) changed.push("dailyReviewCap");
    if (next.minScore !== prev.minScore) changed.push("minScore");
    if (next.gardenDays !== prev.gardenDays) changed.push("gardenDays");
    if (next.pruneDays !== prev.pruneDays) changed.push("pruneDays");
    if (next.maxSkillsPerBot !== prev.maxSkillsPerBot) changed.push("maxSkillsPerBot");
    if (next.maxToolsPerBot !== prev.maxToolsPerBot) changed.push("maxToolsPerBot");
    if (changed.length > 0) void forge.clearOverrides(changed).then(() => forge.notify());
    if (next.scopeMode !== prev.scopeMode) void scopes.refresh(true).then(() => forge.notify());
  });

  const configureThread = composeConfigure([forge.agent, memory.agent]);
  bb.agents.configure((ctx) => configureThread(ctx));
  bb.experimental_hooks.on(
    "message.dispatch",
    composeDispatch([memory.dispatch, forge.dispatch], (message) => bb.log.warn(message)),
  );

  const memoryCommands: Record<string, PluginCliCommand> = {};
  for (const [name, command] of Object.entries(memory.cli)) {
    memoryCommands[`memory ${name}`] = { ...command, aliases: [`bot-memory ${name}`] };
  }
  bb.cli.register(
    defineCli({
      name: "forge",
      summary: "Review what your bots and projects learn from conversations",
      commands: { ...forge.cli, ...memoryCommands },
    }),
  );
}
