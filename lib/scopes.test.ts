import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createScopeResolver, type ScopeMode } from "./scopes";

function makeBb(opts: {
  bots?: Array<{ id: string; name: string; mainThreadId?: string | null; linkedProjectIds?: string[]; settings?: Record<string, unknown> }>;
  bindings?: Array<{ threadId: string; botId: string }>;
  botsError?: boolean;
  projects?: Array<{ id: string; name: string; kind?: "personal" | "standard"; sources?: Array<{ path: string; isDefault?: boolean }> }>;
  threads?: Record<string, { id: string; projectId: string; parentThreadId?: string | null; sourceThreadId?: string | null }>;
}): BbPluginApi {
  return {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    sdk: {
      plugins: {
        callRpc: async () => {
          if (opts.botsError) throw new Error("Plugin bots-sidebar is not installed");
          return {
            bots: opts.bots ?? [],
            threadBindings: opts.bindings ?? [],
            sections: [],
          };
        },
      },
      projects: {
        list: async () => opts.projects ?? [],
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const t = opts.threads?.[threadId];
          if (!t) throw new Error("HTTP 404: Thread not found");
          return { parentThreadId: null, sourceThreadId: null, ...t };
        },
      },
    },
  } as unknown as BbPluginApi;
}

describe("createScopeResolver", () => {
  it("uses bots automatically when bots-sidebar is installed with bots", async () => {
    const mode: ScopeMode = "auto";
    const bb = makeBb({
      bots: [{ id: "bot_1", name: "Architect", mainThreadId: "thr_main", linkedProjectIds: ["proj_a"] }],
      bindings: [{ threadId: "thr_1", botId: "bot_1" }],
      projects: [{ id: "proj_a", name: "App", sources: [{ path: "/work/app", isDefault: true }] }],
      threads: {
        thr_1: { id: "thr_1", projectId: "proj_a" },
        thr_unbound: { id: "thr_unbound", projectId: "proj_a" },
      },
    });
    const scopes = createScopeResolver(bb, { mode: () => mode });
    await scopes.refresh(true);

    expect(scopes.activeKind()).toBe("bots");
    expect(scopes.list()).toEqual([{ id: "bot_1", name: "Architect", kind: "bot" }]);
    expect(scopes.cached({ id: "thr_1", parentThreadId: null, sourceThreadId: null, projectId: "proj_a" })).toBe("bot_1");
    expect(scopes.cached({ id: "thr_unbound", parentThreadId: null, sourceThreadId: null, projectId: "proj_a" })).toBeNull();
    expect(await scopes.resolve("thr_1")).toBe("bot_1");
    expect(await scopes.resolve("thr_unbound")).toBeNull();
    expect(scopes.projectDirs()).toEqual(["/work/app"]);
  });

  it("falls back to projects automatically when bots-sidebar is missing", async () => {
    const bb = makeBb({
      botsError: true,
      projects: [
        { id: "proj_a", name: "Web App", sources: [{ path: "/work/web", isDefault: true }] },
        { id: "proj_p", name: "Personal", kind: "personal", sources: [{ path: "/work/personal", isDefault: true }] },
      ],
      threads: {
        thr_web: { id: "thr_web", projectId: "proj_a" },
      },
    });
    const scopes = createScopeResolver(bb, { mode: () => "auto" });
    await scopes.refresh(true);

    expect(scopes.activeKind()).toBe("projects");
    expect(scopes.list().map((s) => `${s.name}:${s.kind}`)).toEqual(["Web App:project", "Personal:project"]);
    expect(scopes.cached({ id: "thr_web", parentThreadId: null, sourceThreadId: null, projectId: "proj_a" })).toBe("proj_a");
    expect(await scopes.resolve("thr_web")).toBe("proj_a");
    expect(scopes.find("web app")).toEqual({ id: "proj_a", name: "Web App", kind: "project" });
  });

  it("resolves bots first and falls back to project in 'both' mode", async () => {
    const bb = makeBb({
      bots: [{ id: "bot_1", name: "Designer" }],
      bindings: [{ threadId: "thr_bot", botId: "bot_1" }],
      projects: [{ id: "proj_a", name: "Site", sources: [{ path: "/work/site", isDefault: true }] }],
      threads: {
        thr_bot: { id: "thr_bot", projectId: "proj_a" },
        thr_plain: { id: "thr_plain", projectId: "proj_a" },
      },
    });
    const scopes = createScopeResolver(bb, { mode: () => "both" });
    await scopes.refresh(true);

    expect(scopes.activeKind()).toBe("mixed");
    expect(await scopes.resolve("thr_bot")).toBe("bot_1");
    expect(await scopes.resolve("thr_plain")).toBe("proj_a");
  });
});
