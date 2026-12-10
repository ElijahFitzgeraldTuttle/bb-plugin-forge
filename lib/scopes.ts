// Maps every thread to its learning scope:
//   - When the Bots Sidebar plugin (`bots-sidebar`) is installed and has bots,
//     threads bound to a bot learn per-bot (including meta-bot `inherits`).
//   - On plain BB installs without Bots Sidebar (or when `scopeMode` is set to
//     "projects" or "both"), threads fall back to per-project learning using
//     BB's own project list.
//
// `bb.agents.configure` is synchronous, so a cache is kept warm for it; tool
// calls, idle handlers, and the CLI use the async path that can refresh.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const BOTS_PLUGIN_ID = "bots-sidebar";
const MIN_REFRESH_INTERVAL_MS = 2_000;
const RPC_TIMEOUT_MS = 10_000;

export const SCOPE_MODES = ["auto", "bots", "projects", "both"] as const;
export type ScopeMode = (typeof SCOPE_MODES)[number];
export type ScopeKind = "bot" | "project";
export type ActiveScopeKind = "bots" | "projects" | "mixed";

/** Optional Bots Sidebar setting for a meta bot that inherits from source bots. */
export const INHERITS_SETTING = "inherits";
export const MAX_SOURCES = 12;

const botSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    mainThreadId: z.string().nullable().optional(),
    role: z.string().optional(),
    hostId: z.string().nullable().optional(),
    sectionId: z.string().nullable().optional(),
    order: z.number().optional(),
    linkedProjectIds: z.array(z.string()).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const botsListSchema = z.object({
  bots: z.array(botSchema),
  threadBindings: z.array(z.object({ threadId: z.string(), botId: z.string() })),
  sections: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()).optional(),
});

export interface ThreadLinks {
  id: string;
  parentThreadId: string | null;
  sourceThreadId: string | null;
  projectId?: string | null;
}

export interface ScopeProfile {
  id: string;
  name: string;
  kind: ScopeKind;
  role: string;
  hostId: string | null;
  sectionId: string | null;
  order: number;
  linkedProjectIds: string[];
  /** Local filesystem root for project scopes, when available. */
  projectPath: string | null;
  /** Raw `inherits` entries for meta bots (empty for plain projects). */
  inherits: string[];
}

export interface BotSection {
  id: string;
  name: string;
}

export interface ScopeResolver {
  refresh(force?: boolean): Promise<void>;
  /** Cache-only lookup for synchronous callers (`bb.agents.configure`). */
  cached(thread: ThreadLinks): string | null;
  /** Authoritative lookup: refreshes the cache and walks parent/source threads. */
  resolve(threadId: string): Promise<string | null>;
  /** Find a scope by id or case-insensitive exact name. */
  find(idOrName: string): { id: string; name: string; kind: ScopeKind } | null;
  list(): Array<{ id: string; name: string; kind: ScopeKind }>;
  /** A scope's cached profile, by id or exact name. */
  profile(idOrName: string): ScopeProfile | null;
  /** Source scopes this scope inherits from (cache only). Empty for non-meta bots and projects. */
  sources(scopeId: string): ScopeProfile[];
  /** What kind of scopes are currently active, for UI copy and labels. */
  activeKind(): ActiveScopeKind;
  /** All known local project directories on this machine (for live-reference checks). */
  projectDirs(): string[];
  pluginId: string;
}

export function readInherits(settings: Record<string, unknown> | undefined): string[] {
  const value = settings?.[INHERITS_SETTING];
  const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  return list.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
}

export function resolveReference(reference: string, bots: readonly ScopeProfile[], sections: readonly BotSection[]): ScopeProfile[] {
  const wanted = reference.trim().toLowerCase();
  if (wanted.startsWith("section:")) {
    const key = wanted.slice("section:".length).trim();
    const section = sections.find((candidate) => candidate.id.toLowerCase() === key || candidate.name.toLowerCase() === key);
    if (!section) return [];
    return bots.filter((bot) => bot.sectionId === section.id).sort((a, b) => a.order - b.order);
  }
  const bot = bots.find((candidate) => candidate.id.toLowerCase() === wanted) ?? bots.find((candidate) => candidate.name.toLowerCase() === wanted);
  return bot ? [bot] : [];
}

export function expandSources(scopeId: string, scopes: readonly ScopeProfile[], sections: readonly BotSection[]): ScopeProfile[] {
  const byId = new Map(scopes.map((scope) => [scope.id, scope]));
  const root = byId.get(scopeId);
  if (!root || root.inherits.length === 0) return [];
  const out: ScopeProfile[] = [];
  const seen = new Set([scopeId]);
  const queue: ScopeProfile[] = [root];
  while (queue.length > 0 && out.length < MAX_SOURCES) {
    const current = queue.shift()!;
    for (const reference of current.inherits) {
      for (const source of resolveReference(reference, scopes, sections)) {
        if (seen.has(source.id) || out.length >= MAX_SOURCES) continue;
        seen.add(source.id);
        out.push(source);
        queue.push(source);
      }
    }
  }
  return out;
}

export function createScopeResolver(bb: BbPluginApi, options: { mode: () => ScopeMode }): ScopeResolver {
  const bindings = new Map<string, string>();
  const botProfiles = new Map<string, ScopeProfile>();
  const projectProfiles = new Map<string, ScopeProfile>();
  let sectionList: BotSection[] = [];
  let botsAvailable = false;
  let refreshedAt = 0;
  let inflight: Promise<void> | null = null;

  function useBots(): boolean {
    const mode = options.mode();
    if (mode === "projects") return false;
    if (mode === "bots" || mode === "both") return true;
    return botsAvailable && botProfiles.size > 0;
  }

  function useProjects(): boolean {
    const mode = options.mode();
    if (mode === "bots") return false;
    if (mode === "projects" || mode === "both") return true;
    return !botsAvailable || botProfiles.size === 0;
  }

  async function loadBots(): Promise<void> {
    try {
      const listing = await bb.sdk.plugins.callRpc({
        pluginId: BOTS_PLUGIN_ID,
        method: "bots_list",
        input: null,
        outputSchema: botsListSchema,
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      botProfiles.clear();
      bindings.clear();
      listing.bots.forEach((bot, index) => {
        botProfiles.set(bot.id, {
          id: bot.id,
          name: bot.name,
          kind: "bot",
          role: bot.role ?? "",
          hostId: bot.hostId ?? null,
          sectionId: bot.sectionId ?? null,
          order: bot.order ?? index,
          linkedProjectIds: bot.linkedProjectIds ?? [],
          projectPath: null,
          inherits: readInherits(bot.settings),
        });
        if (bot.mainThreadId) bindings.set(bot.mainThreadId, bot.id);
      });
      for (const binding of listing.threadBindings) bindings.set(binding.threadId, binding.botId);
      sectionList = (listing.sections ?? []).map(({ id, name }) => ({ id, name }));
      botsAvailable = true;
    } catch {
      botsAvailable = false;
      botProfiles.clear();
      bindings.clear();
      sectionList = [];
    }
  }

  async function loadProjects(): Promise<void> {
    try {
      type Listed = {
        id: string;
        name: string;
        kind?: "personal" | "standard";
        sources?: Array<{ path?: string; isDefault?: boolean; hostId?: string }>;
      };
      const projects = (await bb.sdk.projects.list({})) as unknown as Listed[];
      projectProfiles.clear();
      projects.forEach((project, index) => {
        const sources = project.sources ?? [];
        const chosen = sources.find((source) => source.isDefault) ?? sources[0];
        projectProfiles.set(project.id, {
          id: project.id,
          name: project.name || (project.kind === "personal" ? "Personal" : project.id),
          kind: "project",
          role: "",
          hostId: chosen?.hostId ?? null,
          sectionId: null,
          order: index,
          linkedProjectIds: [project.id],
          projectPath: chosen?.path ?? null,
          inherits: [],
        });
      });
    } catch (error) {
      bb.log.debug(`scopes: projects.list unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function load(): Promise<void> {
    await Promise.all([loadBots(), loadProjects()]);
    refreshedAt = Date.now();
  }

  async function refresh(force = false): Promise<void> {
    if (inflight) return inflight;
    if (!force && Date.now() - refreshedAt < MIN_REFRESH_INTERVAL_MS) return;
    inflight = load().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  function activeProfiles(): ScopeProfile[] {
    const out: ScopeProfile[] = [];
    if (useBots()) out.push(...botProfiles.values());
    if (useProjects()) {
      for (const project of projectProfiles.values()) {
        if (!botProfiles.has(project.id)) out.push(project);
      }
    }
    return out;
  }

  function cached(thread: ThreadLinks): string | null {
    if (useBots()) {
      const bound =
        bindings.get(thread.id) ??
        (thread.parentThreadId ? bindings.get(thread.parentThreadId) : undefined) ??
        (thread.sourceThreadId ? bindings.get(thread.sourceThreadId) : undefined);
      if (bound) return bound;
    }
    if (useProjects() && thread.projectId) {
      if (projectProfiles.size === 0 || projectProfiles.has(thread.projectId)) return thread.projectId;
    }
    return null;
  }

  async function resolve(threadId: string): Promise<string | null> {
    const seen = new Set<string>();
    let fallbackProjectId: string | null = null;
    for (const forceRefresh of [false, true]) {
      await refresh(forceRefresh);
      let current: string | null = threadId;
      while (current && !seen.has(current)) {
        seen.add(current);
        if (useBots()) {
          const direct = bindings.get(current);
          if (direct) return direct;
        }
        const thread = await bb.sdk.threads.get({ threadId: current });
        fallbackProjectId ??= thread.projectId ?? null;
        if (useBots()) {
          const inherited = (thread.parentThreadId && bindings.get(thread.parentThreadId)) || (thread.sourceThreadId && bindings.get(thread.sourceThreadId));
          if (inherited) return inherited;
        }
        current = thread.parentThreadId ?? thread.sourceThreadId ?? null;
      }
      if (useProjects() && fallbackProjectId) return fallbackProjectId;
      seen.clear();
    }
    return useProjects() ? fallbackProjectId : null;
  }

  function list(): Array<{ id: string; name: string; kind: ScopeKind }> {
    return activeProfiles().map(({ id, name, kind }) => ({ id, name, kind }));
  }

  function profile(idOrName: string): ScopeProfile | null {
    const wanted = idOrName.trim().toLowerCase();
    const all = activeProfiles();
    return (
      all.find((scope) => scope.id.toLowerCase() === wanted) ??
      all.find((scope) => scope.name.toLowerCase() === wanted) ??
      botProfiles.get(idOrName) ??
      projectProfiles.get(idOrName) ??
      null
    );
  }

  function find(idOrName: string): { id: string; name: string; kind: ScopeKind } | null {
    const found = profile(idOrName);
    return found ? { id: found.id, name: found.name, kind: found.kind } : null;
  }

  function activeKind(): ActiveScopeKind {
    const b = useBots() && botProfiles.size > 0;
    const p = useProjects();
    if (b && p) return "mixed";
    if (b) return "bots";
    return "projects";
  }

  function projectDirs(): string[] {
    const dirs: string[] = [];
    for (const project of projectProfiles.values()) {
      if (project.projectPath && !dirs.includes(project.projectPath)) dirs.push(project.projectPath);
    }
    return dirs;
  }

  const sources = (scopeId: string) => expandSources(scopeId, [...botProfiles.values()], sectionList);

  return { refresh, cached, resolve, find, list, profile, sources, activeKind, projectDirs, pluginId: BOTS_PLUGIN_ID };
}
