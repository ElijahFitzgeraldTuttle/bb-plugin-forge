// Forge's SQLite state: which threads have unreviewed activity, every review
// run, every proposal it produced, learned skills & tools, and per-scope modes.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotMode, ProposalKind, ProposalStatus, RunStatus, SkillStatus, ToolStatus } from "../contract";

export interface ThreadRow {
  thread_id: string;
  bot_id: string;
  dirty_since: number | null;
  reflected_seq: number;
}

/** `thread_id` of a gardener run: it reviews a scope's whole store, not one conversation. */
export const GARDEN_THREAD = "garden";
/** Start of a run's error text when its reviewer thread never got to work, so the stretch is retried. */
export const NEVER_RAN = "Reviewer never ran";

export interface RunRow {
  id: string;
  bot_id: string;
  thread_id: string;
  from_seq: number;
  to_seq: number;
  worker_thread_id: string | null;
  status: RunStatus;
  score: number;
  signals: string;
  summary: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface ProposalRow {
  id: string;
  run_id: string;
  bot_id: string;
  thread_id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  title: string;
  rationale: string;
  payload: string;
  result: string | null;
  created_at: number;
  decided_at: number | null;
}

export interface SkillRow {
  id: string;
  bot_id: string;
  name: string;
  description: string;
  content: string;
  status: SkillStatus;
  status_reason: string | null;
  use_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  proposal_id: string | null;
}

export interface ToolRow {
  id: string;
  bot_id: string;
  name: string;
  description: string;
  dir: string;
  status: ToolStatus;
  status_reason: string | null;
  code_hash: string | null;
  builder_thread_id: string | null;
  use_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  proposal_id: string | null;
}

export const MIGRATIONS = [
  `CREATE TABLE threads (
    thread_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    dirty_since INTEGER,
    reflected_seq INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    from_seq INTEGER NOT NULL,
    to_seq INTEGER NOT NULL,
    worker_thread_id TEXT,
    status TEXT NOT NULL,
    score REAL NOT NULL,
    signals TEXT NOT NULL,
    summary TEXT,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  )`,
  `CREATE INDEX runs_started ON runs (started_at)`,
  `CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    payload TEXT NOT NULL,
    result TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  )`,
  `CREATE INDEX proposals_created ON proposals (created_at)`,
  `CREATE TABLE bot_modes (bot_id TEXT PRIMARY KEY, mode TEXT NOT NULL)`,
  `CREATE TABLE bot_skills (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    status_reason TEXT,
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    proposal_id TEXT
  )`,
  `CREATE UNIQUE INDEX bot_skills_active_name ON bot_skills (bot_id, name) WHERE status = 'active'`,
  `CREATE TABLE skill_uses (bot_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, thread_id TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX skill_uses_bot ON skill_uses (bot_id, kind, name)`,
  `CREATE TABLE bot_tools (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    dir TEXT NOT NULL,
    status TEXT NOT NULL,
    status_reason TEXT,
    code_hash TEXT,
    builder_thread_id TEXT,
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    proposal_id TEXT
  )`,
  `CREATE TABLE command_uses (bot_id TEXT NOT NULL, fingerprint TEXT NOT NULL, sample TEXT NOT NULL, thread_id TEXT NOT NULL, count INTEGER NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX command_uses_bot ON command_uses (bot_id, at)`,
];

export function openStore(bb: BbPluginApi) {
  const db = bb.storage.database();
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_size_limit = 16777216");
  bb.storage.migrate(db, MIGRATIONS);

  return {
    markDirty(threadId: string, botId: string, at: number): void {
      db.prepare(
        `INSERT INTO threads (thread_id, bot_id, dirty_since) VALUES (?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET bot_id = excluded.bot_id, dirty_since = excluded.dirty_since`,
      ).run(threadId, botId, at);
    },
    dueThreads(before: number): ThreadRow[] {
      return db.prepare(`SELECT * FROM threads WHERE dirty_since IS NOT NULL AND dirty_since <= ? ORDER BY dirty_since`).all(before) as ThreadRow[];
    },
    thread(threadId: string): ThreadRow | undefined {
      return db.prepare(`SELECT * FROM threads WHERE thread_id = ?`).get(threadId) as ThreadRow | undefined;
    },
    markReflected(threadId: string, seq: number, dirtyAtStart: number | null): void {
      db.prepare(
        `UPDATE threads SET reflected_seq = MAX(reflected_seq, ?),
           dirty_since = CASE WHEN dirty_since IS ? THEN NULL ELSE dirty_since END
         WHERE thread_id = ?`,
      ).run(seq, dirtyAtStart, threadId);
    },
    clearDirty(threadId: string): void {
      db.prepare(`UPDATE threads SET dirty_since = NULL WHERE thread_id = ?`).run(threadId);
    },
    requeue(threadId: string, at: number): void {
      db.prepare(`UPDATE threads SET dirty_since = ? WHERE thread_id = ?`).run(at, threadId);
    },
    neverRan(threadId: string, fromSeq: number): number {
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM runs WHERE thread_id = ? AND from_seq = ? AND status = 'failed' AND error LIKE '${NEVER_RAN}%'`)
        .get(threadId, fromSeq) as { n: number };
      return row.n;
    },

    insertRun(run: RunRow): void {
      db.prepare(
        `INSERT INTO runs (id, bot_id, thread_id, from_seq, to_seq, worker_thread_id, status, score, signals, summary, error, started_at, finished_at)
         VALUES (@id, @bot_id, @thread_id, @from_seq, @to_seq, @worker_thread_id, @status, @score, @signals, @summary, @error, @started_at, @finished_at)`,
      ).run(run);
    },
    updateRun(id: string, fields: Partial<Pick<RunRow, "worker_thread_id" | "status" | "summary" | "error" | "finished_at">>): void {
      const keys = Object.keys(fields) as Array<keyof typeof fields>;
      if (keys.length === 0) return;
      db.prepare(`UPDATE runs SET ${keys.map((key) => `${key} = @${key}`).join(", ")} WHERE id = @id`).run({ ...fields, id });
    },
    run(id: string): RunRow | undefined {
      return db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as RunRow | undefined;
    },
    runByWorker(workerThreadId: string): RunRow | undefined {
      return db.prepare(`SELECT * FROM runs WHERE worker_thread_id = ?`).get(workerThreadId) as RunRow | undefined;
    },
    recentRuns(limit: number, botId?: string): RunRow[] {
      return botId
        ? (db.prepare(`SELECT * FROM runs WHERE bot_id = ? ORDER BY started_at DESC LIMIT ?`).all(botId, limit) as RunRow[])
        : (db.prepare(`SELECT * FROM runs ORDER BY started_at DESC LIMIT ?`).all(limit) as RunRow[]);
    },
    reviewsSince(since: number): number {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM runs WHERE started_at >= ? AND status != 'skipped' AND thread_id != '${GARDEN_THREAD}'
             AND NOT (status = 'failed' AND (COALESCE(error, '') LIKE '${NEVER_RAN}%' OR COALESCE(error, '') = 'Interrupted by a plugin reload'))`,
        )
        .get(since) as { n: number };
      return row.n;
    },
    lastGarden(botId: string): RunRow | undefined {
      return db.prepare(`SELECT * FROM runs WHERE bot_id = ? AND thread_id = '${GARDEN_THREAD}' ORDER BY started_at DESC LIMIT 1`).get(botId) as RunRow | undefined;
    },
    weekly(since: number): {
      proposals: Array<{ bot_id: string; kind: string; status: string; n: number }>;
      archivedSkills: Array<{ bot_id: string; name: string; status_reason: string | null; use_count: number }>;
      neverUsed: Array<{ bot_id: string; active: number; never: number }>;
      tools: Array<{ bot_id: string; name: string; status: string; use_count: number; created_at: number }>;
      gardens: RunRow[];
    } {
      return {
        proposals: db
          .prepare(`SELECT bot_id, kind, status, COUNT(*) AS n FROM proposals WHERE created_at >= ? GROUP BY bot_id, kind, status ORDER BY bot_id, kind, status`)
          .all(since) as Array<{ bot_id: string; kind: string; status: string; n: number }>,
        archivedSkills: db
          .prepare(`SELECT bot_id, name, status_reason, use_count FROM bot_skills WHERE status = 'archived' AND updated_at >= ? ORDER BY bot_id, name`)
          .all(since) as Array<{ bot_id: string; name: string; status_reason: string | null; use_count: number }>,
        neverUsed: db
          .prepare(`SELECT bot_id, COUNT(*) AS active, SUM(use_count = 0) AS never FROM bot_skills WHERE status = 'active' GROUP BY bot_id ORDER BY never DESC`)
          .all() as Array<{ bot_id: string; active: number; never: number }>,
        tools: db
          .prepare(`SELECT bot_id, name, status, use_count, created_at FROM bot_tools WHERE updated_at >= ? OR created_at >= ? ORDER BY bot_id, name`)
          .all(since, since) as Array<{ bot_id: string; name: string; status: string; use_count: number; created_at: number }>,
        gardens: db.prepare(`SELECT * FROM runs WHERE thread_id = '${GARDEN_THREAD}' AND started_at >= ? ORDER BY started_at`).all(since) as RunRow[],
      };
    },
    activitySince(since: number): {
      reviews: number;
      skipped: number;
      memoriesSaved: number;
      duplicates: number;
      skillProposals: number;
      toolRequests: number;
    } {
      const count = (sql: string) => (db.prepare(sql).get(since) as { n: number }).n;
      return {
        reviews: count(`SELECT COUNT(*) AS n FROM runs WHERE started_at >= ? AND status = 'done' AND thread_id != '${GARDEN_THREAD}'`),
        skipped: count(`SELECT COUNT(*) AS n FROM runs WHERE started_at >= ? AND status = 'skipped'`),
        memoriesSaved: count(`SELECT COUNT(*) AS n FROM proposals WHERE created_at >= ? AND kind = 'memory' AND status = 'applied'`),
        duplicates: count(`SELECT COUNT(*) AS n FROM proposals WHERE created_at >= ? AND kind = 'memory' AND status = 'rejected' AND result LIKE '%duplicateOf%'`),
        skillProposals: count(`SELECT COUNT(*) AS n FROM proposals WHERE created_at >= ? AND kind IN ('skill.new', 'skill.patch')`),
        toolRequests: count(`SELECT COUNT(*) AS n FROM proposals WHERE created_at >= ? AND kind = 'tool.request'`),
      };
    },
    staleRunning(): RunRow[] {
      return db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[];
    },

    insertProposal(proposal: ProposalRow): void {
      db.prepare(
        `INSERT INTO proposals (id, run_id, bot_id, thread_id, kind, status, title, rationale, payload, result, created_at, decided_at)
         VALUES (@id, @run_id, @bot_id, @thread_id, @kind, @status, @title, @rationale, @payload, @result, @created_at, @decided_at)`,
      ).run(proposal);
    },
    setProposal(id: string, status: ProposalStatus, result: unknown, decidedAt: number | null): void {
      db.prepare(`UPDATE proposals SET status = ?, result = ?, decided_at = ? WHERE id = ?`).run(
        status,
        result === null ? null : JSON.stringify(result),
        decidedAt,
        id,
      );
    },
    proposal(id: string): ProposalRow | undefined {
      return db.prepare(`SELECT * FROM proposals WHERE id = ?`).get(id) as ProposalRow | undefined;
    },
    proposals(filter: { botId?: string; status?: ProposalStatus; limit: number }): ProposalRow[] {
      const where: string[] = [];
      const args: unknown[] = [];
      if (filter.botId) {
        where.push("bot_id = ?");
        args.push(filter.botId);
      }
      if (filter.status) {
        where.push("status = ?");
        args.push(filter.status);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      return db.prepare(`SELECT * FROM proposals ${clause} ORDER BY created_at DESC LIMIT ?`).all(...args, filter.limit) as ProposalRow[];
    },
    pendingCounts(): Map<string, number> {
      const rows = db.prepare(`SELECT bot_id, COUNT(*) AS n FROM proposals WHERE status = 'pending' GROUP BY bot_id`).all() as Array<{ bot_id: string; n: number }>;
      return new Map(rows.map((row) => [row.bot_id, row.n]));
    },

    // --- skills ---
    insertSkill(skill: SkillRow): void {
      db.prepare(
        `INSERT INTO bot_skills (id, bot_id, name, description, content, status, status_reason, use_count, last_used_at, created_at, updated_at, proposal_id)
         VALUES (@id, @bot_id, @name, @description, @content, @status, @status_reason, @use_count, @last_used_at, @created_at, @updated_at, @proposal_id)`,
      ).run(skill);
    },
    skill(id: string): SkillRow | undefined {
      return db.prepare(`SELECT * FROM bot_skills WHERE id = ?`).get(id) as SkillRow | undefined;
    },
    activeSkill(botId: string, name: string): SkillRow | undefined {
      return db.prepare(`SELECT * FROM bot_skills WHERE bot_id = ? AND name = ? AND status = 'active'`).get(botId, name) as SkillRow | undefined;
    },
    activeSkills(botId: string): SkillRow[] {
      return db.prepare(`SELECT * FROM bot_skills WHERE bot_id = ? AND status = 'active' ORDER BY name`).all(botId) as SkillRow[];
    },
    sameNameElsewhere(botId: string, name: string): SkillRow[] {
      return db.prepare(`SELECT * FROM bot_skills WHERE bot_id != ? AND name = ? AND status = 'active'`).all(botId, name) as SkillRow[];
    },
    skills(botId?: string): SkillRow[] {
      return botId
        ? (db.prepare(`SELECT * FROM bot_skills WHERE bot_id = ? ORDER BY status, name`).all(botId) as SkillRow[])
        : (db.prepare(`SELECT * FROM bot_skills ORDER BY status, name`).all() as SkillRow[]);
    },
    setSkillContent(id: string, content: string, description: string, at: number): void {
      db.prepare(`UPDATE bot_skills SET content = ?, description = ?, updated_at = ? WHERE id = ?`).run(content, description, at, id);
    },
    setSkillStatus(id: string, status: SkillStatus, reason: string | null, at: number): void {
      db.prepare(`UPDATE bot_skills SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?`).run(status, reason, at, id);
    },
    staleSkills(before: number): SkillRow[] {
      return db.prepare(`SELECT * FROM bot_skills WHERE status = 'active' AND COALESCE(last_used_at, created_at) < ?`).all(before) as SkillRow[];
    },
    leastRecentlyUsed(botId: string, graceAfter = 0): SkillRow | undefined {
      return db
        .prepare(
          `SELECT * FROM bot_skills WHERE bot_id = ? AND status = 'active'
           ORDER BY (use_count > 0), (use_count = 0 AND created_at >= ?), COALESCE(last_used_at, created_at) LIMIT 1`,
        )
        .get(botId, graceAfter) as SkillRow | undefined;
    },
    recordUse(botId: string, kind: "bot" | "native", name: string, threadId: string, at: number): void {
      db.prepare(`INSERT INTO skill_uses (bot_id, kind, name, thread_id, at) VALUES (?, ?, ?, ?, ?)`).run(botId, kind, name, threadId, at);
      if (kind === "bot") {
        db.prepare(`UPDATE bot_skills SET use_count = use_count + 1, last_used_at = ? WHERE bot_id = ? AND name = ? AND status = 'active'`).run(at, botId, name);
      }
    },
    nativeUses(botId?: string): Array<{ bot_id: string; name: string; uses: number; last_used_at: number }> {
      const sql = `SELECT bot_id, name, COUNT(DISTINCT thread_id) AS uses, MAX(at) AS last_used_at FROM skill_uses WHERE kind = 'native' ${botId ? "AND bot_id = ?" : ""} GROUP BY bot_id, name ORDER BY uses DESC`;
      return (botId ? db.prepare(sql).all(botId) : db.prepare(sql).all()) as Array<{ bot_id: string; name: string; uses: number; last_used_at: number }>;
    },

    // --- tools ---
    insertTool(tool: ToolRow): void {
      db.prepare(
        `INSERT INTO bot_tools (id, bot_id, name, description, dir, status, status_reason, code_hash, builder_thread_id, use_count, last_used_at, created_at, updated_at, proposal_id)
         VALUES (@id, @bot_id, @name, @description, @dir, @status, @status_reason, @code_hash, @builder_thread_id, @use_count, @last_used_at, @created_at, @updated_at, @proposal_id)`,
      ).run(tool);
    },
    tool(id: string): ToolRow | undefined {
      return db.prepare(`SELECT * FROM bot_tools WHERE id = ?`).get(id) as ToolRow | undefined;
    },
    toolByBuilder(threadId: string): ToolRow | undefined {
      return db.prepare(`SELECT * FROM bot_tools WHERE builder_thread_id = ?`).get(threadId) as ToolRow | undefined;
    },
    liveTool(botId: string, name: string): ToolRow | undefined {
      return db
        .prepare(`SELECT * FROM bot_tools WHERE bot_id = ? AND name = ? AND status IN ('building', 'review', 'active') ORDER BY created_at DESC LIMIT 1`)
        .get(botId, name) as ToolRow | undefined;
    },
    activeTools(botId: string): ToolRow[] {
      return db.prepare(`SELECT * FROM bot_tools WHERE bot_id = ? AND status = 'active' ORDER BY name`).all(botId) as ToolRow[];
    },
    liveToolCount(botId: string): number {
      return (db.prepare(`SELECT COUNT(*) AS n FROM bot_tools WHERE bot_id = ? AND status IN ('building', 'review', 'active')`).get(botId) as { n: number }).n;
    },
    tools(botId?: string): ToolRow[] {
      return botId
        ? (db.prepare(`SELECT * FROM bot_tools WHERE bot_id = ? ORDER BY status, name`).all(botId) as ToolRow[])
        : (db.prepare(`SELECT * FROM bot_tools ORDER BY status, name`).all() as ToolRow[]);
    },
    updateTool(id: string, fields: Partial<Pick<ToolRow, "description" | "status" | "status_reason" | "code_hash" | "builder_thread_id">>): void {
      const keys = Object.keys(fields) as Array<keyof typeof fields>;
      if (keys.length === 0) return;
      db.prepare(`UPDATE bot_tools SET ${keys.map((key) => `${key} = @${key}`).join(", ")}, updated_at = @updated_at WHERE id = @id`).run({
        ...fields,
        updated_at: Date.now(),
        id,
      });
    },
    recordToolUse(id: string, at: number): void {
      db.prepare(`UPDATE bot_tools SET use_count = use_count + 1, last_used_at = ? WHERE id = ?`).run(at, id);
    },
    staleTools(before: number): ToolRow[] {
      return db.prepare(`SELECT * FROM bot_tools WHERE status = 'active' AND COALESCE(last_used_at, updated_at) < ?`).all(before) as ToolRow[];
    },

    // --- command fingerprints ---
    recordCommands(botId: string, threadId: string, commands: Map<string, { count: number; sample: string }>, at: number): void {
      const insert = db.prepare(`INSERT INTO command_uses (bot_id, fingerprint, sample, thread_id, count, at) VALUES (?, ?, ?, ?, ?, ?)`);
      db.transaction(() => {
        for (const [fingerprint, { count, sample }] of commands) insert.run(botId, fingerprint, sample, threadId, count, at);
      })();
    },
    pruneCommands(before: number): number {
      return db.prepare(`DELETE FROM command_uses WHERE at < ?`).run(before).changes;
    },
    compact(): number {
      const pageSize = db.pragma("page_size", { simple: true }) as number;
      const pages = db.pragma("page_count", { simple: true }) as number;
      const free = db.pragma("freelist_count", { simple: true }) as number;
      if (free * pageSize < 32 * 1024 * 1024 || free * 2 < pages) return 0;
      db.exec("VACUUM");
      db.pragma("wal_checkpoint(TRUNCATE)");
      return (pages - (db.pragma("page_count", { simple: true }) as number)) * pageSize;
    },
    repeatedCommands(botId: string, since: number, limit: number): Array<{ fingerprint: string; threads: number; runs: number; sample: string }> {
      return db
        .prepare(
          `SELECT fingerprint, COUNT(DISTINCT thread_id) AS threads, SUM(count) AS runs, MAX(sample) AS sample
           FROM command_uses WHERE bot_id = ? AND at >= ?
           GROUP BY fingerprint ORDER BY threads DESC, runs DESC LIMIT ?`,
        )
        .all(botId, since, limit) as Array<{ fingerprint: string; threads: number; runs: number; sample: string }>;
    },

    mode(botId: string, fallback: BotMode): BotMode {
      const row = db.prepare(`SELECT mode FROM bot_modes WHERE bot_id = ?`).get(botId) as { mode: BotMode } | undefined;
      return row?.mode ?? fallback;
    },
    setMode(botId: string, mode: BotMode): void {
      db.prepare(`INSERT INTO bot_modes (bot_id, mode) VALUES (?, ?) ON CONFLICT (bot_id) DO UPDATE SET mode = excluded.mode`).run(botId, mode);
    },
  };
}

export type Store = ReturnType<typeof openStore>;
