// Wire contract between forge/server.ts and the Forge page.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** off: never reviewed. memory: memories only. full: memories plus skill fixes, new skills, and tools. */
export const BOT_MODES = ["off", "memory", "full"] as const;
export type BotMode = (typeof BOT_MODES)[number];

export const PROPOSAL_KINDS = [
  "memory",
  "skill.patch",
  "skill.new",
  "tool.request",
  "skill.archive",
  "tool.archive",
  "memory.forget",
  "memory.update",
] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_STATUSES = ["pending", "applied", "rejected", "undone", "failed"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const SKILL_STATUSES = ["active", "archived", "promoted"] as const;
export type SkillStatus = (typeof SKILL_STATUSES)[number];

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const TOOL_NAME = /^[a-z][a-z0-9_]{2,40}$/;

export const TOOL_STATUSES = ["building", "review", "active", "archived", "failed"] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

export const RUN_STATUSES = ["running", "done", "skipped", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

const botId = z.string().min(1).max(120);
const proposalId = z.string().min(1).max(40);

const botSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["bot", "project"]).default("bot"),
  mode: z.enum(BOT_MODES),
  pending: z.number().int(),
});

const proposalSchema = z.object({
  id: z.string(),
  runId: z.string(),
  botId: z.string(),
  botName: z.string(),
  threadId: z.string(),
  kind: z.enum(PROPOSAL_KINDS),
  status: z.enum(PROPOSAL_STATUSES),
  title: z.string(),
  rationale: z.string(),
  body: z.string(),
  content: z.string().nullable(),
  importance: z.number().nullable(),
  patch: z.string().nullable(),
  skillPath: z.string().nullable(),
  note: z.string().nullable(),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
});

const runSchema = z.object({
  id: z.string(),
  botId: z.string(),
  botName: z.string(),
  threadId: z.string(),
  workerThreadId: z.string().nullable(),
  status: z.enum(RUN_STATUSES),
  score: z.number(),
  signals: z.record(z.string(), z.unknown()),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

const skillSchema = z.object({
  id: z.string(),
  botId: z.string(),
  botName: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.enum(SKILL_STATUSES),
  statusReason: z.string().nullable(),
  useCount: z.number().int(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const toolSchema = z.object({
  id: z.string(),
  botId: z.string(),
  botName: z.string(),
  name: z.string(),
  description: z.string(),
  dir: z.string(),
  status: z.enum(TOOL_STATUSES),
  statusReason: z.string().nullable(),
  builderThreadId: z.string().nullable(),
  codeMatches: z.boolean().nullable(),
  useCount: z.number().int(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const toolFileSchema = z.object({ path: z.string(), content: z.string(), truncated: z.boolean() });
const nativeUseSchema = z.object({ botId: z.string(), name: z.string(), uses: z.number().int(), lastUsedAt: z.number() });

const configSchema = z.object({
  idleMinutes: z.number().int().min(1).max(24 * 60),
  dailyReviewCap: z.number().int().min(0).max(500),
  minScore: z.number().min(0).max(50),
  /** Optional provider id for reviewer/gardener threads (empty = BB default). */
  provider: z.string().max(80).default(""),
  /** Optional model id for reviewer/gardener threads (empty = BB default). */
  model: z.string().max(120).default(""),
  defaultMode: z.enum(BOT_MODES),
  pruneDays: z.number().int().min(1).max(365),
  maxSkillsPerBot: z.number().int().min(1).max(100),
  skillLimits: z.record(z.string(), z.number().int().min(1).max(100)).default({}),
  maxToolsPerBot: z.number().int().min(1).max(50),
  autoApprove: z.boolean(),
  gardenDays: z.number().int().min(0).max(90),
});

export const rpcContract = defineRpcContract({
  forge_overview: {
    input: z.object({ botId: botId.nullable() }),
    output: z.object({
      scopeKind: z.enum(["bots", "projects", "mixed"]),
      bots: z.array(botSchema),
      proposals: z.array(proposalSchema),
      runs: z.array(runSchema),
      config: configSchema,
      reviewsToday: z.number().int(),
      lastDay: z.object({
        reviews: z.number().int(),
        skipped: z.number().int(),
        memoriesSaved: z.number().int(),
        duplicates: z.number().int(),
        skillProposals: z.number().int(),
        toolRequests: z.number().int(),
      }),
      skills: z.array(skillSchema),
      nativeUses: z.array(nativeUseSchema),
      tools: z.array(toolSchema),
    }),
  },
  forge_tool_files: { input: z.object({ id: z.string().min(1).max(40) }), output: z.object({ files: z.array(toolFileSchema) }) },
  forge_tool_activate: { input: z.object({ id: z.string().min(1).max(40) }), output: toolSchema },
  forge_tool_set_status: {
    input: z.object({ id: z.string().min(1).max(40), status: z.enum(["active", "archived"]) }),
    output: toolSchema,
  },
  forge_skill_get: { input: z.object({ id: z.string().min(1).max(40) }), output: z.object({ content: z.string() }) },
  forge_skill_set_status: {
    input: z.object({ id: z.string().min(1).max(40), status: z.enum(["active", "archived"]) }),
    output: skillSchema,
  },
  forge_skill_promote: { input: z.object({ id: z.string().min(1).max(40) }), output: z.object({ path: z.string() }) },
  forge_set_mode: { input: z.object({ botId, mode: z.enum(BOT_MODES) }), output: z.object({ ok: z.literal(true) }) },
  forge_approve: { input: z.object({ id: proposalId }), output: proposalSchema },
  forge_reject: { input: z.object({ id: proposalId }), output: proposalSchema },
  forge_undo: { input: z.object({ id: proposalId }), output: proposalSchema },
  forge_review_now: { input: z.object({ threadId: z.string().min(1).max(80) }), output: z.object({ queued: z.boolean(), reason: z.string() }) },
});

export type Overview = z.infer<(typeof rpcContract)["forge_overview"]["output"]>;
export type BotSummary = z.infer<typeof botSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type Run = z.infer<typeof runSchema>;
export type BotSkill = z.infer<typeof skillSchema>;
export type NativeUse = z.infer<typeof nativeUseSchema>;
export type BotTool = z.infer<typeof toolSchema>;
export type ToolFile = z.infer<typeof toolFileSchema>;
export type ForgeConfig = z.infer<typeof configSchema>;
export { configSchema };
