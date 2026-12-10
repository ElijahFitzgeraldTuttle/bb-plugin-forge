// Long-term memory — a private Mnemosyne memory bank per bot (when Bots Sidebar
// is installed) or per BB project (on plain BB installs).
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PluginCliError, cliCommand, type BbPluginApi, type PluginCliCommand } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AgentSource, DispatchObserver } from "../lib/agents";
import type { Log } from "../lib/log";
import type { ScopeResolver, ThreadLinks } from "../lib/scopes";
import { rpcContract, type Phase } from "./contract";
import { MEMORY_CHANGED } from "./lib/channels";
import { MNEMOSYNE_SPEC, ensureRuntime, runtimeAt, sidecarEnv, type RuntimePaths } from "./lib/runtime";
import { Sidecar } from "./lib/sidecar";

interface Memory {
  id: string;
  content: string;
  importance: number | null;
  timestamp: string | null;
  score: number;
  match: string;
  from?: string;
}

export const MEMORY_TOOLS = ["bot_memory_recall", "bot_memory_remember", "bot_memory_update", "bot_memory_forget", "bot_memory_stats"];

const GUIDANCE_BOT = [
  "Long-term memory: a private, searchable bank (the bot_memory_* tools) that lasts across all your conversations.",
  "- Recall first: at the start of non-trivial work, and when the user refers to past work, call bot_memory_recall with a short phrase or a few names.",
  "- Save as you learn: one self-contained fact per memory, with names and dates. Importance 0.8-1.0 for preferences and decisions, about 0.5 for routine facts.",
  "- Update a memory rather than add a near-duplicate; forget what is wrong or stale. Never save secrets, or what the code or git history already shows.",
  "- bot_read_state / bot_update_state hold the few facts every conversation needs; everything else goes here.",
].join("\n");

const GUIDANCE_PROJECT = [
  "Long-term memory: a searchable Mnemosyne memory bank for this project (the bot_memory_* tools) that persists across conversations.",
  "- Recall first: at the start of non-trivial work, and when the user refers to past work, call bot_memory_recall with a short phrase or a few names.",
  "- Save as you learn: one self-contained fact per memory, with names and dates. Importance 0.8-1.0 for preferences and decisions, about 0.5 for routine facts.",
  "- Update a memory rather than add a near-duplicate; forget what is wrong or stale. Never save secrets, or what the code or git history already shows.",
].join("\n");

const SHORT_MEMORY_MAX_CHARS = 3000;
const SLEEP_EVERY_MS = 12 * 3_600_000;
const SLEEP_TIMEOUT_MS = 30 * 60_000;

interface SleepResult {
  status: string;
  eligible: number;
  summaries: number;
  consolidated?: number;
  summaries_made?: number;
}

const NOT_SCOPED = "This conversation does not belong to an active Forge scope, so there is no memory bank for it.";

function locateSidecarSource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "python", "sidecar.py"), join(here, "..", "memory", "python", "sidecar.py")]) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  }
  throw new Error("memory/python/sidecar.py is missing from the plugin package");
}

function formatMemories(memories: Memory[]): string {
  return memories
    .map((memory) => {
      const day = memory.timestamp?.slice(0, 10) ?? "undated";
      const importance = memory.importance === null ? "" : `, importance ${memory.importance}`;
      const how = memory.match === "recent" ? "recent" : `${memory.match} ${memory.score}`;
      const from = memory.from ? `, from ${memory.from}, read-only` : "";
      return `[${memory.id}] ${memory.content}\n    (${how}, ${day}${importance}${from})`;
    })
    .join("\n");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export interface MemoryApi {
  remember(scopeId: string, content: string, importance: number, source: string): Promise<{ stored: boolean; id?: string; reason?: string }>;
  recall(scopeId: string, query: string, limit: number): Promise<{ memories: Array<{ id: string; content: string; score: number }> }>;
  forget(scopeId: string, id: string): Promise<{ forgotten: boolean }>;
  all(scopeId: string): Promise<Array<{ id: string; content: string; importance: number; timestamp: string; source: string }>>;
  update(scopeId: string, id: string, fields: { content?: string; importance?: number }): Promise<{ updated: boolean; reason?: string }>;
}

export function createMemory(
  bb: BbPluginApi,
  deps: { scopes: ScopeResolver; log: Log; dataDir: string; sleepEnabled: () => boolean },
) {
  const { scopes, log } = deps;
  const target = join(deps.dataDir, "memory", "runtime");
  let sidecar: Sidecar | null = null;
  let phase: Phase = "starting";
  let detail = "";
  let runtime: RuntimePaths | null = null;

  const setPhase = (next: Phase, message = "") => {
    phase = next;
    detail = message;
  };
  const notReady = () =>
    phase === "error"
      ? `Memory is unavailable: ${detail}`
      : phase === "installing"
        ? "Memory is still setting up (installing). The first run installs Mnemosyne and downloads the local embedding model, so this takes a couple of minutes. Try again shortly."
        : `Memory is still setting up (${phase}). After a reload this takes a few seconds: try again in 10 seconds.`;
  const ask = <T>(op: string, args: Record<string, unknown>, timeoutMs?: number) => {
    if (sidecar === null) return Promise.reject(new Error(notReady()));
    return sidecar.call<T>(op, args, timeoutMs);
  };
  const notifyChanged = (scopeId: string) => bb.realtime.publish(MEMORY_CHANGED, { botId: scopeId });

  bb.background.service("memory-runtime", {
    async start(signal) {
      try {
        if (sidecar === null) {
          const paths = (runtime = runtimeAt(target));
          sidecar = new Sidecar({
            python: paths.python,
            script: paths.script,
            cwd: paths.root,
            env: sidecarEnv(paths),
            log: { debug: (message) => log.debug(message), warn: (message) => log.warn(message) },
          });
          setPhase("installing");
          await ensureRuntime(paths, locateSidecarSource(), signal, (message) => log.info(message));
        }
        if (signal.aborted) return;
        setPhase("warming");
        await sidecar.call("warmup", {}, 600_000);
        setPhase("ready");
        log.info(`ready (${MNEMOSYNE_SPEC})`);
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        setPhase("error", message);
        log.error(message);
        void sidecar?.stop();
        sidecar = null;
        throw error;
      }
      while (!signal.aborted) {
        await scopes.refresh(true).catch((error) => log.warn(`scope refresh failed: ${error instanceof Error ? error.message : error}`));
        await sleep(30_000, signal);
      }
    },
  });
  bb.onDispose(() => sidecar?.stop());

  function sleepBank(scopeId: string, options: { dryRun?: boolean; signal?: AbortSignal } = {}): Promise<SleepResult> {
    const paths = runtime;
    if (paths === null || phase !== "ready") return Promise.reject(new Error(notReady()));
    const args = [paths.script, "sleep", scopeId, ...(options.dryRun ? ["--dry-run"] : [])];
    return new Promise((resolve, reject) => {
      execFile(
        paths.python,
        args,
        { env: sidecarEnv(paths), timeout: SLEEP_TIMEOUT_MS, windowsHide: true, maxBuffer: 4_000_000, signal: options.signal },
        (error, stdout, stderr) => {
          for (const line of stderr.split("\n")) if (line.includes("[sidecar]")) log.warn(`sleep ${scopeId}: ${line.replace("[sidecar] ", "").trim()}`);
          const last = stdout.trim().split(/\r?\n/).pop() ?? "";
          try {
            const parsed = JSON.parse(last) as { ok: boolean; result?: SleepResult; error?: string };
            if (parsed.ok && parsed.result) return resolve(parsed.result);
            return reject(new Error(parsed.error ?? "sleep failed"));
          } catch {
            return reject(new Error(error ? `sleep failed: ${error.message}` : `sleep gave no result: ${stderr.slice(-300)}`));
          }
        },
      );
    });
  }

  bb.background.service("memory-sleep", {
    async start(signal) {
      while (!signal.aborted && phase !== "ready") await sleep(5_000, signal);
      await sleep(3 * 60_000, signal);
      while (!signal.aborted) {
        if (deps.sleepEnabled()) {
          for (const scope of scopes.list()) {
            if (signal.aborted) return;
            try {
              const result = await sleepBank(scope.id, { signal });
              if (result.status === "consolidated") {
                log.info(`sleep ${scope.name}: summarised ${result.consolidated} memories into ${result.summaries_made} summaries`);
                notifyChanged(scope.id);
              }
            } catch (error) {
              if (!signal.aborted) log.warn(`sleep ${scope.name} failed: ${error instanceof Error ? error.message : error}`);
            }
          }
        }
        await sleep(SLEEP_EVERY_MS, signal);
      }
    },
  });

  const probing = new Set<string>();
  const botOrigin = new Set<string>();
  function probeBinding(links: ThreadLinks): void {
    if (probing.has(links.id) || scopes.cached(links)) return;
    probing.add(links.id);
    void (async () => {
      try {
        for (let attempt = 0; attempt < 24 && !scopes.cached(links); attempt++) {
          await scopes.refresh(true).catch((error) => log.debug(`scope refresh failed: ${error instanceof Error ? error.message : error}`));
          if (!scopes.cached(links)) await sleep(500, probeAbort.signal);
          if (probeAbort.signal.aborted) return;
        }
      } finally {
        probing.delete(links.id);
        botOrigin.delete(links.id);
      }
    })();
  }
  const probeAbort = new AbortController();
  bb.onDispose(() => probeAbort.abort());

  const dispatch: DispatchObserver = (ctx) => {
    const links: ThreadLinks = { id: ctx.thread.id, parentThreadId: ctx.parentThreadId ?? null, sourceThreadId: null };
    if (!scopes.cached(links)) {
      if (ctx.originPluginId === scopes.pluginId) {
        if (botOrigin.size > 500) botOrigin.clear();
        botOrigin.add(links.id);
      }
      probeBinding(links);
    }
  };
  bb.events.on("thread.created", ({ thread }) => {
    probeBinding({
      id: thread.id,
      parentThreadId: thread.parentThreadId ?? null,
      sourceThreadId: thread.sourceThreadId ?? null,
      projectId: thread.projectId ?? null,
    });
  });

  const agent: AgentSource = {
    part(ctx) {
      if (ctx.origin.kind === "fork") return null;
      const role = ctx.pluginMetadata.role;
      if (role === "reviewer" || role === "builder" || role === "gardener") return null;
      const scopeId = scopes.cached({ ...ctx.thread, projectId: ctx.project.id });
      if (scopeId) {
        const kind = scopes.profile(scopeId)?.kind ?? "bot";
        return { tools: MEMORY_TOOLS, skills: [], instructions: kind === "bot" ? GUIDANCE_BOT : GUIDANCE_PROJECT };
      }
      if (botOrigin.has(ctx.thread.id)) return { tools: MEMORY_TOOLS, skills: [], instructions: GUIDANCE_BOT };
      return null;
    },
  };

  async function bankFor(threadId: string): Promise<{ bank: string } | { error: string }> {
    for (let waited = 0; phase === "warming" && waited < 15_000; waited += 500) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (phase !== "ready") return { error: notReady() };
    const bank = await scopes.resolve(threadId);
    return bank ? { bank } : { error: NOT_SCOPED };
  }
  const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });
  const readOnlyNote = (scopeId: string) =>
    scopes.sources(scopeId).length === 0
      ? ""
      : " Memories marked 'from <name>' are inherited and read-only here: save a corrected fact of your own instead.";

  bb.agents.registerTool({
    name: "bot_memory_recall",
    description: "Search long-term memory by keyword and by meaning. Returns the closest memories with their ids.",
    presentation: { label: { pending: "Searching memory", completed: "Searched memory" } },
    parameters: z.object({
      query: z.string().trim().min(1).max(500).describe("A short natural phrase or a few specific keywords"),
      limit: z.number().int().min(1).max(15).optional().describe("Maximum memories to return (default 6)"),
    }),
    async execute({ query, limit }, ctx) {
      const target = await bankFor(ctx.threadId);
      if ("error" in target) return text(target.error, true);
      const banks = [{ id: target.bank, from: undefined as string | undefined }, ...scopes.sources(target.bank).map((src) => ({ id: src.id, from: src.name }))];
      const found = await Promise.all(
        banks.map(async (bank) => {
          try {
            const result = await ask<{ results: Memory[]; semantic: string }>("recall", { bank: bank.id, query, limit: limit ?? 6 });
            return { results: result.results.map((memory) => ({ ...memory, from: bank.from })), semantic: result.semantic, failed: false };
          } catch (error) {
            if (bank.from === undefined) throw error;
            log.warn(`recall from ${bank.from} failed: ${error instanceof Error ? error.message : error}`);
            return { results: [] as Memory[], semantic: "ok", failed: true };
          }
        }),
      );
      const seen = new Set<string>();
      const results = found
        .flatMap((part) => part.results)
        .sort((a, b) => b.score - a.score)
        .filter((memory) => {
          const key = memory.content.replace(/\s+/g, " ").slice(0, 120).toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, limit ?? 6);
      const skipped = banks.filter((_, index) => found[index]!.failed).map((bank) => bank.from);
      const notes =
        (found.every((part) => part.semantic === "ok") ? "" : "\n(Semantic search was unavailable; these are keyword matches only.)") +
        (skipped.length === 0 ? "" : `\n(Could not search ${skipped.join(", ")} this time.)`);
      if (results.length === 0) return text(`No matching memories.${notes}`);
      return text(`${results.length} memories:\n${formatMemories(results)}${notes}`);
    },
  });

  bb.agents.registerTool({
    name: "bot_memory_remember",
    description:
      "Save one durable, self-contained fact to long-term memory. Never include secrets, tokens, or passwords. Recall first and use bot_memory_update if a memory already covers it.",
    presentation: { label: { pending: "Saving to memory", completed: "Saved to memory" } },
    parameters: z.object({
      content: z.string().trim().min(1).max(2000).describe("The fact, written so it makes sense with no other context"),
      importance: z.number().min(0).max(1).optional().describe("0.8-1.0 durable preference or decision, about 0.5 routine (default 0.6)"),
    }),
    async execute({ content, importance }, ctx) {
      const target = await bankFor(ctx.threadId);
      if ("error" in target) return text(target.error, true);
      const saved = await ask<{ stored: boolean; id?: string; reason?: string }>("remember", {
        bank: target.bank,
        content,
        importance: importance ?? 0.6,
        source: "agent",
      });
      if (saved.stored) notifyChanged(target.bank);
      return saved.stored ? text(`Saved memory ${saved.id}.`) : text(saved.reason ?? "Not saved.", true);
    },
  });

  bb.agents.registerTool({
    name: "bot_memory_update",
    description:
      "Change the text or importance of an existing memory by id from bot_memory_recall. New text replaces the whole memory: keep every preference, rule and decision from the old text unless it is wrong.",
    presentation: { label: { pending: "Updating memory", completed: "Updated memory" } },
    parameters: z
      .object({
        id: z.string().min(1).max(80),
        content: z.string().trim().min(1).max(2000).optional(),
        importance: z.number().min(0).max(1).optional(),
      })
      .refine((value) => value.content !== undefined || value.importance !== undefined, "Provide content, importance, or both"),
    async execute({ id, content, importance }, ctx) {
      const target = await bankFor(ctx.threadId);
      if ("error" in target) return text(target.error, true);
      const result = await ask<{ updated: boolean; reason?: string }>("update", { bank: target.bank, id, content, importance });
      if (result.reason) return text(result.reason, true);
      if (result.updated) notifyChanged(target.bank);
      return result.updated ? text(`Updated memory ${id}.`) : text(`No memory with id ${id} in this bank.${readOnlyNote(target.bank)}`, true);
    },
  });

  bb.agents.registerTool({
    name: "bot_memory_forget",
    description: "Permanently delete one memory by id from bot_memory_recall. Use for wrong or stale facts.",
    presentation: { label: { pending: "Forgetting memory", completed: "Forgot memory" } },
    parameters: z.object({ id: z.string().min(1).max(80) }),
    async execute({ id }, ctx) {
      const target = await bankFor(ctx.threadId);
      if ("error" in target) return text(target.error, true);
      const result = await ask<{ forgotten: boolean }>("forget", { bank: target.bank, id });
      if (result.forgotten) notifyChanged(target.bank);
      return result.forgotten ? text(`Forgot memory ${id}.`) : text(`No memory with id ${id} in this bank.${readOnlyNote(target.bank)}`, true);
    },
  });

  bb.agents.registerTool({
    name: "bot_memory_stats",
    description: "How many memories this long-term memory bank holds.",
    presentation: { label: { pending: "Checking memory", completed: "Checked memory" } },
    parameters: z.object({}),
    async execute(_input, ctx) {
      const target = await bankFor(ctx.threadId);
      if ("error" in target) return text(target.error, true);
      const stats = await ask<{ memories: number }>("stats", { bank: target.bank });
      const sources = scopes.sources(target.bank);
      if (sources.length === 0) return text(`${stats.memories} memories.`);
      const inherited = await Promise.all(
        sources.map(async (src) => `${src.name} ${await ask<{ memories: number }>("stats", { bank: src.id }).then((result) => result.memories, () => "?")}`),
      );
      return text(`${stats.memories} memories of your own. Inherited, read-only: ${inherited.join(", ")}.`);
    },
  });

  const refreshBriefly = () =>
    Promise.race([scopes.refresh().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
  async function knownScope(scopeId: string): Promise<{ id: string; name: string; kind: "bot" | "project" }> {
    if (phase !== "ready") throw new Error(notReady());
    const found = scopes.find(scopeId) ?? (await refreshBriefly(), scopes.find(scopeId));
    if (!found) throw new Error(`Unknown scope ${scopeId}`);
    return found;
  }

  bb.rpc.register(rpcContract, {
    memory_overview: async () => {
      await refreshBriefly();
      const banks = await Promise.all(
        scopes.list().map(async (scope) => ({
          id: scope.id,
          name: scope.name,
          kind: scope.kind,
          memories: phase === "ready" ? await ask<{ memories: number }>("stats", { bank: scope.id }).then((stats) => stats.memories, () => null) : null,
        })),
      );
      return { scopeKind: scopes.activeKind(), phase, detail, banks };
    },
    memory_map: async ({ botId }) => {
      const scope = await knownScope(botId);
      return ask("map", { bank: scope.id, limit: 3000 });
    },
    memory_search: async ({ botId, query }) => {
      const scope = await knownScope(botId);
      const found = await ask<{ results: Memory[] }>("recall", { bank: scope.id, query, limit: 20 });
      return { hits: found.results.map((memory) => ({ id: memory.id, score: memory.score, match: memory.match })) };
    },
    memory_short: async ({ botId }) => {
      const scope = scopes.find(botId) ?? (await refreshBriefly(), scopes.find(botId));
      if (!scope || scope.kind !== "bot") {
        return { content: "", characters: 0, maxCharacters: 0 };
      }
      const file = await bb.sdk.plugins.callRpc({
        pluginId: scopes.pluginId,
        method: "state_read",
        input: { botId: scope.id, file: "MEMORY.md" },
        outputSchema: z.object({ content: z.string() }).passthrough(),
        signal: AbortSignal.timeout(10_000),
      });
      return { content: file.content, characters: file.content.length, maxCharacters: SHORT_MEMORY_MAX_CHARS };
    },
    memory_summaries: async ({ botId }) => {
      const scope = await knownScope(botId);
      return ask("episodes", { bank: scope.id });
    },
    memory_forget: async ({ botId, id }) => api.forget(botId, id),
  });

  const api: MemoryApi = {
    async remember(scopeId, content, importance, source) {
      const scope = await knownScope(scopeId);
      const saved = await ask<{ stored: boolean; id?: string; reason?: string }>("remember", { bank: scope.id, content, importance, source });
      if (saved.stored) notifyChanged(scope.id);
      return saved;
    },
    async recall(scopeId, query, limit) {
      const scope = await knownScope(scopeId);
      const found = await ask<{ results: Memory[] }>("recall", { bank: scope.id, query, limit });
      return { memories: found.results.map((memory) => ({ id: memory.id, content: memory.content, score: memory.score })) };
    },
    async forget(scopeId, id) {
      const scope = await knownScope(scopeId);
      const result = await ask<{ forgotten: boolean }>("forget", { bank: scope.id, id });
      if (result.forgotten) notifyChanged(scope.id);
      return result;
    },
    async all(scopeId) {
      const scope = await knownScope(scopeId);
      const found = await ask<{ results: Array<{ id: string; content: string; importance: number; timestamp: string; source: string }> }>("all", { bank: scope.id, limit: 5000 });
      return found.results;
    },
    async update(scopeId, id, fields) {
      const scope = await knownScope(scopeId);
      const result = await ask<{ updated: boolean; reason?: string }>("update", { bank: scope.id, id, ...fields });
      if (result.updated) notifyChanged(scope.id);
      return result;
    },
  };

  const scopeArg = { name: "target", description: "Bot or project id or exact name (see `bb forge status`)", required: true } as const;
  async function bankForTarget(idOrName: string): Promise<{ id: string; name: string }> {
    if (phase !== "ready") throw new PluginCliError(notReady(), { code: "memory_not_ready" });
    await scopes.refresh(true);
    const scope = scopes.find(idOrName);
    if (!scope) throw new PluginCliError(`No bot or project matches "${idOrName}".`, { code: "scope_not_found", hint: "Run `bb forge status` to see ids and names." });
    return scope;
  }

  const cli: Record<string, PluginCliCommand> = {
    status: cliCommand({
      summary: "Runtime state and memory counts per bot/project",
      positionals: [],
      options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
      async run(input) {
        const banks: Array<{ name: string; id: string; kind: string; memories: number | null }> = [];
        if (phase === "ready") {
          await scopes.refresh(true).catch(() => undefined);
          for (const scope of scopes.list()) {
            const stats = await ask<{ memories: number }>("stats", { bank: scope.id }).catch(() => null);
            banks.push({ name: scope.name, id: scope.id, kind: scope.kind, memories: stats?.memories ?? null });
          }
        }
        const state = { phase, detail, mnemosyne: MNEMOSYNE_SPEC, banks };
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(state) };
        const lines = [`Memory runtime: ${phase}${detail ? ` (${detail})` : ""}`, `Mnemosyne: ${MNEMOSYNE_SPEC}`];
        for (const bank of banks) lines.push(`  ${bank.name} (${bank.id}): ${bank.memories ?? "?"} memories`);
        return { exitCode: 0, stdout: lines.join("\n") };
      },
    }),
    sleep: cliCommand({
      summary: "Summarise week-old memories into the episodic tier (originals stay)",
      positionals: [scopeArg],
      options: {
        "dry-run": { type: "boolean", description: "Only count what is due; make no model calls" },
        json: { type: "boolean", description: "Emit machine-readable JSON" },
      },
      async run(input) {
        const scope = await bankForTarget(input.positionals.target);
        const result = await sleepBank(scope.id, { dryRun: input.options["dry-run"] === true });
        if (result.status === "consolidated") notifyChanged(scope.id);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(result) };
        const out =
          result.status === "consolidated"
            ? `${scope.name}: summarised ${result.consolidated} memories into ${result.summaries_made} summaries (${result.summaries} in all).`
            : `${scope.name}: ${result.eligible} memories are due for a summary; ${result.summaries} summaries so far.`;
        return { exitCode: 0, stdout: out };
      },
    }),
    list: cliCommand({
      summary: "Newest memories in a bank",
      positionals: [scopeArg],
      options: {
        limit: { type: "integer", min: 1, max: 200, default: 20, description: "How many memories to show (1-200)" },
        json: { type: "boolean", description: "Emit machine-readable JSON" },
      },
      async run(input) {
        const scope = await bankForTarget(input.positionals.target);
        const found = await ask<{ results: Memory[] }>("list", { bank: scope.id, limit: input.options.limit });
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(found.results) };
        return { exitCode: 0, stdout: found.results.length === 0 ? `${scope.name} has no memories yet.` : formatMemories(found.results) };
      },
    }),
    recall: cliCommand({
      summary: "Search a bank by keyword and meaning",
      positionals: [scopeArg, { name: "query", description: "What to look for", required: true, variadic: true }],
      options: {
        limit: { type: "integer", min: 1, max: 20, default: 6, description: "How many memories to show (1-20)" },
        json: { type: "boolean", description: "Emit machine-readable JSON" },
      },
      async run(input) {
        const scope = await bankForTarget(input.positionals.target);
        const query = input.positionals.query.join(" ");
        const found = await ask<{ results: Memory[] }>("recall", { bank: scope.id, query, limit: input.options.limit });
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(found.results) };
        return { exitCode: 0, stdout: found.results.length === 0 ? "No matching memories." : formatMemories(found.results) };
      },
    }),
    remember: cliCommand({
      summary: "Save a memory into a bank by hand",
      positionals: [scopeArg, { name: "text", description: "The fact to save", required: true, variadic: true }],
      options: {
        importance: { type: "string", description: "0 to 1 (default 0.6); 0.8+ for durable preferences" },
        json: { type: "boolean", description: "Emit machine-readable JSON" },
      },
      async run(input) {
        const scope = await bankForTarget(input.positionals.target);
        const importance = input.options.importance === undefined ? 0.6 : Number(input.options.importance);
        if (!Number.isFinite(importance) || importance < 0 || importance > 1) {
          throw new PluginCliError("--importance must be a number from 0 to 1", { code: "invalid_importance" });
        }
        const saved = await ask<{ stored: boolean; id?: string; reason?: string }>("remember", {
          bank: scope.id,
          content: input.positionals.text.join(" "),
          importance,
          source: "manual",
        });
        if (saved.stored) notifyChanged(scope.id);
        if (input.options.json) return { exitCode: saved.stored ? 0 : 1, stdout: JSON.stringify(saved) };
        return saved.stored ? { exitCode: 0, stdout: `Saved memory ${saved.id} for ${scope.name}.` } : { exitCode: 1, stderr: saved.reason ?? "Not saved." };
      },
    }),
    forget: cliCommand({
      summary: "Delete one memory from a bank by id",
      positionals: [scopeArg, { name: "id", description: "Memory id from `list` or `recall`", required: true }],
      options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
      async run(input) {
        const scope = await bankForTarget(input.positionals.target);
        const result = await ask<{ forgotten: boolean }>("forget", { bank: scope.id, id: input.positionals.id });
        if (result.forgotten) notifyChanged(scope.id);
        if (input.options.json) return { exitCode: result.forgotten ? 0 : 1, stdout: JSON.stringify(result) };
        return result.forgotten ? { exitCode: 0, stdout: `Forgot ${input.positionals.id}.` } : { exitCode: 1, stderr: `No memory ${input.positionals.id} in ${scope.name}'s bank.` };
      },
    }),
  };

  return { agent, dispatch, api, cli, phase: () => phase };
}
