import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { GARDEN_THREAD, NEVER_RAN, openStore, type RunRow } from "./store";

let dir: string | null = null;
let handle: Database.Database | null = null;
afterEach(() => {
  handle?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
  handle = null;
});

function open() {
  dir = mkdtempSync(join(tmpdir(), "forge-store-"));
  handle = new Database(join(dir, "data.db"));
  const fakeBb = {
    storage: {
      database: () => handle!,
      migrate: (db: Database.Database, migrations: string[]) => migrations.forEach((sql) => db.exec(sql)),
    },
  } as unknown as BbPluginApi;
  return openStore(fakeBb);
}

const run = (fields: Partial<RunRow>): RunRow => ({
  id: Math.random().toString(36).slice(2, 14),
  bot_id: "scope_a",
  thread_id: "thr_1",
  from_seq: 0,
  to_seq: 10,
  worker_thread_id: null,
  status: "done",
  score: 4,
  signals: "{}",
  summary: null,
  error: null,
  started_at: Date.now(),
  finished_at: Date.now(),
  ...fields,
});

describe("Forge store", () => {
  it("keeps gardener runs out of the daily review count and the activity line", () => {
    const store = open();
    const since = Date.now() - 60_000;
    store.insertRun(run({}));
    store.insertRun(run({ thread_id: GARDEN_THREAD, signals: JSON.stringify({ garden: true }) }));
    expect(store.reviewsSince(since)).toBe(1);
    expect(store.activitySince(since).reviews).toBe(1);
  });

  it("finds a scope's latest gardener run and lists the week's", () => {
    const store = open();
    const old = Date.now() - 9 * 86_400_000;
    store.insertRun(run({ thread_id: GARDEN_THREAD, started_at: old, summary: "first pass" }));
    store.insertRun(run({ thread_id: GARDEN_THREAD, status: "failed", error: "timed out" }));
    store.insertRun(run({ bot_id: "scope_b", thread_id: GARDEN_THREAD }));
    expect(store.lastGarden("scope_a")?.status).toBe("failed");
    expect(store.lastGarden("scope_c")).toBeUndefined();
    const week = store.weekly(Date.now() - 7 * 86_400_000);
    expect(week.gardens.map((row) => row.bot_id).sort()).toEqual(["scope_a", "scope_b"]);
  });

  it("reports never-loaded skills per scope", () => {
    const store = open();
    const now = Date.now();
    const skill = (name: string, uses: number) =>
      store.insertSkill({ id: name, bot_id: "scope_a", name, description: "d", content: "c", status: "active", status_reason: null, use_count: uses, last_used_at: uses ? now : null, created_at: now, updated_at: now, proposal_id: null });
    skill("one", 0);
    skill("two", 3);
    skill("three", 0);
    expect(store.weekly(now - 1000).neverUsed).toEqual([{ bot_id: "scope_a", active: 3, never: 2 }]);
  });

  it("archives never-loaded skills first, oldest first, before any loaded skill", () => {
    const store = open();
    const day = 86_400_000;
    const now = Date.now();
    const skill = (name: string, createdDaysAgo: number, lastUsedDaysAgo: number | null) =>
      store.insertSkill({
        id: name,
        bot_id: "scope_a",
        name,
        description: "d",
        content: "c",
        status: "active",
        status_reason: null,
        use_count: lastUsedDaysAgo === null ? 0 : 5,
        last_used_at: lastUsedDaysAgo === null ? null : now - lastUsedDaysAgo * day,
        created_at: now - createdDaysAgo * day,
        updated_at: now,
        proposal_id: null,
      });
    skill("loaded-long-ago", 60, 40);
    skill("new-unloaded", 1, null);
    skill("old-unloaded", 20, null);
    skill("loaded-last-week", 60, 3);
    const graceAfter = now - 14 * day;
    expect(store.leastRecentlyUsed("scope_a", graceAfter)?.name).toBe("old-unloaded");
    store.setSkillStatus("old-unloaded", "archived", null, now);
    expect(store.leastRecentlyUsed("scope_a", graceAfter)?.name).toBe("new-unloaded");
    store.setSkillStatus("new-unloaded", "archived", null, now);
    expect(store.leastRecentlyUsed("scope_a", graceAfter)?.name).toBe("loaded-long-ago");
  });

  it("does not count a review whose reviewer never ran toward the daily cap", () => {
    const store = open();
    const since = Date.now() - 60_000;
    store.insertRun(run({}));
    store.insertRun(run({ thread_id: "thr_2", from_seq: 7, status: "failed", error: `${NEVER_RAN}: 429 rate limit` }));
    store.insertRun(run({ thread_id: "thr_2", from_seq: 7, status: "failed", error: `${NEVER_RAN}: provider exited` }));
    store.insertRun(run({ thread_id: "thr_3", status: "failed", error: "Interrupted by a plugin reload" }));
    store.insertRun(run({ thread_id: "thr_4", status: "failed", error: "Reviewer finished without submitting" }));
    expect(store.reviewsSince(since)).toBe(2);
    expect(store.neverRan("thr_2", 7)).toBe(2);
    expect(store.neverRan("thr_2", 8)).toBe(0);
  });

  it("requeues a thread without moving reflected_seq", () => {
    const store = open();
    store.markDirty("thr_9", "scope_a", 1000);
    store.markReflected("thr_9", 40, 1000);
    expect(store.thread("thr_9")).toMatchObject({ reflected_seq: 40, dirty_since: null });
    store.requeue("thr_9", 5000);
    expect(store.thread("thr_9")).toMatchObject({ reflected_seq: 40, dirty_since: 5000 });
  });

  it("leaves a small database alone when compacting", () => {
    const store = open();
    expect(store.compact()).toBe(0);
  });
});
