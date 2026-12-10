// Wire contract between memory/server.ts and the Memory page.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const PHASES = ["starting", "installing", "warming", "ready", "error"] as const;
export type Phase = (typeof PHASES)[number];

const botId = z.string().min(1).max(120);

const bankSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["bot", "project"]).default("bot"),
  memories: z.number().int().nullable(),
});
const overviewSchema = z.object({
  scopeKind: z.enum(["bots", "projects", "mixed"]),
  phase: z.enum(PHASES),
  detail: z.string(),
  banks: z.array(bankSchema),
});

const pointSchema = z.object({
  id: z.string(),
  content: z.string(),
  importance: z.number().nullable(),
  timestamp: z.string().nullable(),
  source: z.string().nullable(),
  x: z.number(),
  y: z.number(),
});
const mapSchema = z.object({ total: z.number().int(), projection: z.enum(["pca", "none"]), points: z.array(pointSchema) });
const shortSchema = z.object({ content: z.string(), characters: z.number().int(), maxCharacters: z.number().int() });
const summarySchema = z.object({ id: z.string(), content: z.string(), timestamp: z.string().nullable(), memories: z.number().int() });
const hitSchema = z.object({ id: z.string(), score: z.number(), match: z.string() });

export const rpcContract = defineRpcContract({
  memory_overview: { input: z.null(), output: overviewSchema },
  memory_map: { input: z.object({ botId }), output: mapSchema },
  memory_search: { input: z.object({ botId, query: z.string().trim().min(1).max(500) }), output: z.object({ hits: z.array(hitSchema) }) },
  memory_short: { input: z.object({ botId }), output: shortSchema },
  memory_summaries: { input: z.object({ botId }), output: z.object({ summaries: z.array(summarySchema) }) },
  memory_forget: { input: z.object({ botId, id: z.string().min(1).max(80) }), output: z.object({ forgotten: z.boolean() }) },
});

export type Overview = z.infer<typeof overviewSchema>;
export type BankSummary = z.infer<typeof bankSchema>;
export type MapPoint = z.infer<typeof pointSchema>;
export type MemoryMap = z.infer<typeof mapSchema>;
export type ShortMemory = z.infer<typeof shortSchema>;
export type Summary = z.infer<typeof summarySchema>;
export type SearchHit = z.infer<typeof hitSchema>;
