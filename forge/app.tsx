// Forge — sidebar page to inspect and steer continuous learning: proposals
// waiting for approval, learned memories/skills/tools (with undo), and recent reviews.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { experimental_Diff as Diff, Markdown, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { describeActivity } from "./lib/activity";
import type { BotMode, BotSkill, BotSummary, BotTool, NativeUse, Overview, Proposal, Run, ToolFile, rpcContract } from "./contract";
import { FORGE_CHANGED } from "./lib/channels";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function ago(ms: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

const MODE_LABEL: Record<BotMode, string> = { off: "Off", memory: "Memory", full: "Full" };
const MODE_HINT: Record<BotMode, string> = {
  off: "Not reviewed.",
  memory: "Saves memories from conversations.",
  full: "Saves memories, proposes skill fixes, new skills, and script tools.",
};
const STATUS_TONE: Record<Proposal["status"], string> = {
  pending: "text-foreground",
  applied: "text-muted-foreground",
  rejected: "text-muted-foreground line-through",
  undone: "text-muted-foreground line-through",
  failed: "text-destructive",
};

function Panel({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-medium">{title}</h2>
        {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
      {children}
    </section>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function ThreadLink({ threadId, children }: { threadId: string; children: ReactNode }) {
  const navigate = useBbNavigate();
  return (
    <button type="button" className="underline-offset-2 hover:underline" onClick={() => navigate.toThread(threadId)}>
      {children}
    </button>
  );
}

function ModePicker({ bot, onChange }: { bot: BotSummary; onChange: (mode: BotMode) => void }) {
  return (
    <div className="inline-flex rounded-md border border-border p-0.5" role="radiogroup" aria-label={`Learning mode for ${bot.name}`}>
      {(["off", "memory", "full"] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          role="radio"
          aria-checked={bot.mode === mode}
          onClick={() => bot.mode !== mode && onChange(mode)}
          className={cn(
            "rounded px-2.5 py-1 text-xs",
            bot.mode === mode ? "bg-foreground text-background" : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          {MODE_LABEL[mode]}
        </button>
      ))}
    </div>
  );
}

function PendingCard({ proposal, busy, onApprove, onReject }: { proposal: Proposal; busy: boolean; onApprove: () => void; onReject: () => void }) {
  return (
    <li className="rounded-md border border-border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">{proposal.title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {proposal.botName} · {ago(proposal.createdAt)} · <ThreadLink threadId={proposal.threadId}>source thread</ThreadLink>
          </p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={onReject}>
            Reject
          </Button>
          <Button size="sm" disabled={busy} onClick={onApprove}>
            Approve
          </Button>
        </div>
      </div>
      <p className="mt-2 text-sm">{proposal.rationale}</p>
      {proposal.note ? <p className="mt-2 text-xs text-muted-foreground">{proposal.note}</p> : null}
      {proposal.kind === "memory" || proposal.kind === "memory.forget" ? (
        <p className="mt-2 rounded bg-muted px-3 py-2 text-sm">{proposal.body}</p>
      ) : (proposal.kind === "skill.new" || proposal.kind === "tool.request") && proposal.content ? (
        <SkillText content={proposal.content} />
      ) : proposal.patch ? (
        <div className="mt-3 overflow-hidden rounded border border-border">
          <Diff patch={proposal.patch} path={proposal.skillPath ?? (proposal.kind === "memory.update" ? "memory" : "SKILL.md")} overflow="wrap" />
        </div>
      ) : null}
    </li>
  );
}

function SkillText({ content }: { content: string }) {
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  return (
    <div className="mt-3 max-h-96 overflow-y-auto rounded border border-border px-3 py-2 text-sm">
      <Markdown content={body} />
    </div>
  );
}

function SkillRow({
  skill,
  busy,
  onView,
  open,
  content,
  onArchive,
  onRestore,
  onPromote,
}: {
  skill: BotSkill;
  busy: boolean;
  open: boolean;
  content: string | null;
  onView: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onPromote: () => void;
}) {
  const used = skill.useCount === 0 ? "never used" : `used ${skill.useCount}x, last ${ago(skill.lastUsedAt ?? skill.createdAt)}`;
  return (
    <li className="py-2.5 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <button type="button" className="font-medium underline-offset-2 hover:underline" onClick={onView} aria-expanded={open}>
            {skill.name}
          </button>
          <span className="text-muted-foreground">
            {" "}
            · {skill.botName} · {skill.status === "active" ? used : skill.status}
          </span>
          <p className="mt-0.5 text-muted-foreground">{skill.description}</p>
          {skill.statusReason ? <p className="mt-0.5 text-xs text-muted-foreground">{skill.statusReason}</p> : null}
        </div>
        <div className="flex gap-1">
          {skill.status === "active" ? (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onPromote} aria-label="Promote: copy to shared BB skills so every thread sees it">
                Promote
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onArchive}>
                Archive
              </Button>
            </>
          ) : skill.status === "archived" ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRestore}>
              Restore
            </Button>
          ) : null}
        </div>
      </div>
      {open ? content === null ? <p className="mt-2 text-xs text-muted-foreground">Loading…</p> : <SkillText content={content} /> : null}
    </li>
  );
}

const TOOL_STATUS_LABEL: Record<BotTool["status"], string> = {
  building: "building",
  review: "waiting for your review",
  active: "active",
  archived: "archived",
  failed: "build failed",
};

function ToolRow({
  tool,
  busy,
  open,
  files,
  onView,
  onActivate,
  onArchive,
  onRestore,
}: {
  tool: BotTool;
  busy: boolean;
  open: boolean;
  files: ToolFile[] | null;
  onView: () => void;
  onActivate: () => void;
  onArchive: () => void;
  onRestore: () => void;
}) {
  const used = tool.useCount === 0 ? "never used" : `used ${tool.useCount}x, last ${ago(tool.lastUsedAt ?? tool.updatedAt)}`;
  const reviewable = tool.status === "review" || (tool.status === "active" && tool.codeMatches === false);
  return (
    <li className="py-2.5 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <button type="button" className="font-mono font-medium underline-offset-2 hover:underline" onClick={onView} aria-expanded={open}>
            {tool.name}
          </button>
          <span className="text-muted-foreground">
            {" "}
            · {tool.botName} · {tool.status === "active" ? used : TOOL_STATUS_LABEL[tool.status]}
          </span>
          {tool.codeMatches === false ? <span className="text-destructive"> · files changed since approval</span> : null}
          <p className="mt-0.5 text-muted-foreground">{tool.description}</p>
          {tool.statusReason ? <p className="mt-0.5 whitespace-pre-wrap text-xs text-muted-foreground">{tool.statusReason}</p> : null}
          {tool.builderThreadId ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              <ThreadLink threadId={tool.builderThreadId}>builder thread</ThreadLink> · {tool.dir}
            </p>
          ) : null}
        </div>
        <div className="flex gap-1">
          {reviewable ? (
            <Button size="sm" disabled={busy} onClick={onActivate}>
              Activate
            </Button>
          ) : null}
          {tool.status === "active" || tool.status === "review" ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onArchive}>
              Archive
            </Button>
          ) : tool.status === "archived" ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRestore}>
              Restore
            </Button>
          ) : null}
        </div>
      </div>
      {reviewable && !open ? <p className="mt-1 text-xs">Read the code before activating: click the name.</p> : null}
      {open ? (
        files === null ? (
          <p className="mt-2 text-xs text-muted-foreground">Loading…</p>
        ) : files.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">No files yet.</p>
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            {files.map((file) => (
              <div key={file.path} className="overflow-hidden rounded border border-border">
                <p className="border-b border-border bg-muted px-3 py-1 font-mono text-xs">
                  {file.path}
                  {file.truncated ? " (truncated)" : ""}
                </p>
                <pre className="max-h-96 overflow-auto px-3 py-2 text-xs">{file.content}</pre>
              </div>
            ))}
          </div>
        )
      ) : null}
    </li>
  );
}

function NativeUses({ uses }: { uses: NativeUse[] }) {
  if (uses.length === 0) return null;
  return (
    <div className="mt-4">
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">Shared BB skills used in reviewed conversations</h3>
      <ul className="flex flex-wrap gap-2">
        {uses.map((use) => (
          <li key={`${use.botId}/${use.name}`} className="rounded border border-border px-2 py-0.5 text-xs" title={`last ${ago(use.lastUsedAt)}`}>
            {use.name} <span className="text-muted-foreground">×{use.uses}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const KIND_ICON: Record<Proposal["kind"], string> = {
  memory: "Brain",
  "skill.new": "Plus",
  "skill.patch": "FileText",
  "tool.request": "Wrench",
  "skill.archive": "Archive",
  "tool.archive": "Archive",
  "memory.forget": "Trash2",
  "memory.update": "Pencil",
};

function HistoryRow({ proposal, busy, onUndo }: { proposal: Proposal; busy: boolean; onUndo: () => void }) {
  return (
    <li className="flex items-start gap-3 py-2.5 text-sm">
      <Icon name={KIND_ICON[proposal.kind]} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className={cn("break-words", STATUS_TONE[proposal.status])}>{proposal.kind === "memory" ? proposal.body : proposal.title}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {proposal.botName} · {proposal.status}
          {(proposal.status === "failed" || proposal.status === "rejected") && proposal.note ? `: ${proposal.note}` : ""} · {ago(proposal.decidedAt ?? proposal.createdAt)} ·{" "}
          <ThreadLink threadId={proposal.threadId}>source</ThreadLink>
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">Why: {proposal.rationale}</p>
      </div>
      {proposal.status === "applied" ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={onUndo}>
          Undo
        </Button>
      ) : null}
    </li>
  );
}

function RunRow({ run }: { run: Run }) {
  const signals = run.signals as {
    userTurns?: number;
    actions?: number;
    failures?: number;
    corrections?: number;
    skillsUsed?: string[];
    botSkillsUsed?: string[];
    garden?: boolean;
    memories?: number;
    skills?: number;
    tools?: number;
  };
  const detail = signals.garden
    ? `gardener · ${signals.memories ?? 0} memories, ${signals.skills ?? 0} skills, ${signals.tools ?? 0} tools`
    : [
        `${signals.userTurns ?? 0} turns`,
        `${signals.actions ?? 0} actions`,
        signals.failures ? `${signals.failures} failures` : null,
        signals.corrections ? `${signals.corrections} corrections` : null,
        signals.skillsUsed?.length ? `skills: ${signals.skillsUsed.join(", ")}` : null,
        signals.botSkillsUsed?.length ? `own skills: ${signals.botSkillsUsed.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
  return (
    <li className="py-2.5 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <p>
          <span className={cn("font-medium", run.status === "failed" && "text-destructive")}>{run.status}</span>{" "}
          <span className="text-muted-foreground">
            · {run.botName} ·{" "}
            {signals.garden ? (
              run.workerThreadId ? <ThreadLink threadId={run.workerThreadId}>gardener thread</ThreadLink> : "gardener"
            ) : (
              <>
                score {run.score} · <ThreadLink threadId={run.threadId}>thread</ThreadLink>
              </>
            )}
          </span>
        </p>
        <span className="text-xs text-muted-foreground">{ago(run.startedAt)}</span>
      </div>
      {run.error ?? run.summary ? <p className="mt-0.5 text-muted-foreground">{run.error ?? run.summary}</p> : null}
      <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>
    </li>
  );
}

type TabId = "waiting" | "learned" | "skills" | "tools" | "reviews" | "targets";

export function ForgePage() {
  const rpc = useRpc<typeof rpcContract>();
  const [botId, setBotId] = useState<string | null>(null);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [skillText, setSkillText] = useState<Record<string, string>>({});
  const [showArchived, setShowArchived] = useState(false);
  const [openTool, setOpenTool] = useState<string | null>(null);
  const [toolFiles, setToolFiles] = useState<Record<string, ToolFile[]>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>("waiting");
  const request = useRef(0);
  const botRef = useRef<string | null>(null);
  botRef.current = botId;

  const load = useCallback(() => {
    const mine = ++request.current;
    rpc.call("forge_overview", { botId: botRef.current }).then(
      (next) => {
        if (mine !== request.current) return;
        setData(next);
        setError(null);
      },
      (cause) => mine === request.current && setError(errorText(cause)),
    );
  }, [rpc]);
  useEffect(load, [load, botId]);
  useRealtime(FORGE_CHANGED, load);

  const act = (id: string, action: Promise<unknown>) => {
    setBusy(id);
    action.then(load, (cause) => setError(errorText(cause))).finally(() => setBusy(null));
  };

  const viewTool = (id: string) => {
    if (openTool === id) return setOpenTool(null);
    setOpenTool(id);
    rpc.call("forge_tool_files", { id }).then((result) => setToolFiles((current) => ({ ...current, [id]: result.files })), (cause) => setError(errorText(cause)));
  };
  const viewSkill = (id: string) => {
    if (openSkill === id) return setOpenSkill(null);
    setOpenSkill(id);
    rpc.call("forge_skill_get", { id }).then((result) => setSkillText((current) => ({ ...current, [id]: result.content })), (cause) => setError(errorText(cause)));
  };

  const scopeKind = data?.scopeKind ?? "bots";
  const allLabel = scopeKind === "projects" ? "All projects" : scopeKind === "mixed" ? "All" : "All bots";
  const targetPlural = scopeKind === "projects" ? "Projects" : scopeKind === "mixed" ? "Bots & projects" : "Bots";
  const targetSingular = scopeKind === "projects" ? "project" : "bot";

  const tabs: ReadonlyArray<{ id: TabId; label: string }> = [
    { id: "waiting", label: "Waiting" },
    { id: "learned", label: "Learned" },
    { id: "skills", label: "Skills" },
    { id: "tools", label: "Tools" },
    { id: "reviews", label: "Reviews" },
    { id: "targets", label: targetPlural },
  ];

  const skills = data?.skills.filter((skill) => showArchived || skill.status === "active") ?? [];
  const hiddenSkills = (data?.skills.length ?? 0) - (data?.skills.filter((skill) => skill.status === "active").length ?? 0);

  const selected = data?.bots.find((bot) => bot.id === botId) ?? null;
  const pending = data?.proposals.filter((proposal) => proposal.status === "pending") ?? [];
  const history = data?.proposals.filter((proposal) => proposal.status !== "pending") ?? [];
  const waiting = data?.bots.reduce((sum, bot) => sum + bot.pending, 0) ?? 0;
  const toolsToReview = data?.tools.filter((tool) => tool.status === "review" || (tool.status === "active" && tool.codeMatches === false)) ?? [];
  const counts: Partial<Record<TabId, number>> = {
    waiting: pending.length + toolsToReview.length,
    learned: history.length,
    skills: data?.skills.filter((skill) => skill.status === "active").length ?? 0,
    tools: data?.tools.length ?? 0,
  };
  const toolRow = (tool: BotTool) => (
    <ToolRow
      key={tool.id}
      tool={tool}
      busy={busy === tool.id}
      open={openTool === tool.id}
      files={toolFiles[tool.id] ?? null}
      onView={() => viewTool(tool.id)}
      onActivate={() => act(tool.id, rpc.call("forge_tool_activate", { id: tool.id }))}
      onArchive={() => act(tool.id, rpc.call("forge_tool_set_status", { id: tool.id, status: "archived" }))}
      onRestore={() => act(tool.id, rpc.call("forge_tool_set_status", { id: tool.id, status: "active" }))}
    />
  );

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border flex w-full max-w-3xl flex-col gap-4 px-4 pb-6 pt-3 md:px-5 md:pt-4">
        <p className="text-sm text-muted-foreground">
          After a conversation goes quiet, Forge reviews it and keeps what is worth learning.
          {data?.config.autoApprove
            ? " Memories, skills, skill fixes and safe tools apply at once (auto-approve is on); undo any of them under Learned."
            : " Memories save at once and can be undone here; skill fixes, new skills and tools wait for your approval."}
          {data ? ` ${data.reviewsToday} of ${data.config.dailyReviewCap} reviews used today.` : ""}
        </p>
        {data ? (
          <p className="text-sm">
            <span className="font-medium">Last 24 hours:</span> {describeActivity(data.lastDay)}.
          </p>
        ) : null}
        {notice === null ? null : (
          <p role="status" className="text-sm">
            {notice}
          </p>
        )}
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        {data === null ? (
          <EmptyState>Loading…</EmptyState>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              {[{ id: null, name: allLabel, pending: waiting }, ...data.bots].map((bot) => (
                <button
                  key={bot.id ?? "all"}
                  type="button"
                  aria-pressed={botId === bot.id}
                  onClick={() => setBotId(bot.id)}
                  className={cn(
                    "rounded-full border border-border px-3 py-1 text-sm",
                    botId === bot.id ? "bg-foreground text-background" : "hover:bg-state-hover",
                  )}
                >
                  {bot.name}
                  {bot.pending > 0 ? <span className="ml-1.5 text-xs opacity-70">{bot.pending}</span> : null}
                </button>
              ))}
            </div>

            <div role="tablist" aria-label="Forge sections" className="flex flex-wrap gap-1 border-b border-border">
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  id={`forge-tab-${item.id}`}
                  aria-selected={tab === item.id}
                  aria-controls="forge-tabpanel"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "-mb-px border-b-2 px-3 py-1.5 text-sm",
                    tab === item.id ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {item.label}
                  {counts[item.id] ? (
                    <span className={cn("ml-1.5 text-xs", item.id === "waiting" ? "rounded-full bg-foreground px-1.5 text-background" : "opacity-70")}>
                      {counts[item.id]}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>

            <div role="tabpanel" id="forge-tabpanel" aria-labelledby={`forge-tab-${tab}`} className="flex flex-col gap-4">
              {tab === "targets" ? (
                selected ? (
                  <Panel title={`How ${selected.name} learns`} note={MODE_HINT[selected.mode]}>
                    <ModePicker bot={selected} onChange={(mode) => act(selected.id, rpc.call("forge_set_mode", { botId: selected.id, mode }))} />
                  </Panel>
                ) : (
                  <Panel title={targetPlural}>
                    {data.bots.length === 0 ? (
                      <EmptyState>No {targetPlural.toLowerCase()} found yet.</EmptyState>
                    ) : (
                      <ul className="divide-y divide-border">
                        {data.bots.map((bot) => (
                          <li key={bot.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                            <span>{bot.name}</span>
                            <ModePicker bot={bot} onChange={(mode) => act(bot.id, rpc.call("forge_set_mode", { botId: bot.id, mode }))} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </Panel>
                )
              ) : null}

              {tab === "waiting" ? (
                <Panel title="Waiting for you" note={counts.waiting ? `${counts.waiting} to review` : undefined}>
                  {pending.length === 0 && toolsToReview.length === 0 ? (
                    <EmptyState>Nothing waiting.</EmptyState>
                  ) : (
                    <>
                      <ul className="flex flex-col gap-3">
                        {pending.map((proposal) => (
                          <PendingCard
                            key={proposal.id}
                            proposal={proposal}
                            busy={busy === proposal.id}
                            onApprove={() => act(proposal.id, rpc.call("forge_approve", { id: proposal.id }))}
                            onReject={() => act(proposal.id, rpc.call("forge_reject", { id: proposal.id }))}
                          />
                        ))}
                      </ul>
                      {toolsToReview.length > 0 ? <ul className="divide-y divide-border">{toolsToReview.map(toolRow)}</ul> : null}
                    </>
                  )}
                </Panel>
              ) : null}

              {tab === "learned" ? (
                <Panel title="Learned">
                  {history.length === 0 ? (
                    <EmptyState>Nothing learned yet. Reviews start once a conversation has been quiet for {data.config.idleMinutes} minutes.</EmptyState>
                  ) : (
                    <ul className="divide-y divide-border">
                      {history.map((proposal) => (
                        <HistoryRow
                          key={proposal.id}
                          proposal={proposal}
                          busy={busy === proposal.id}
                          onUndo={() => act(proposal.id, rpc.call("forge_undo", { id: proposal.id }))}
                        />
                      ))}
                    </ul>
                  )}
                </Panel>
              ) : null}

              {tab === "skills" ? (
                <Panel
                  title="Skills"
                  note={
                    <>
                      {`Archived after ${data.config.pruneDays} days unused · up to ${data.config.maxSkillsPerBot} per ${targetSingular}`}
                      {hiddenSkills > 0 ? (
                        <>
                          {" · "}
                          <button type="button" className="underline-offset-2 hover:underline" onClick={() => setShowArchived(!showArchived)}>
                            {showArchived ? "hide" : "show"} {hiddenSkills} archived
                          </button>
                        </>
                      ) : null}
                    </>
                  }
                >
                  {skills.length === 0 ? (
                    <EmptyState>No skills yet. New ones appear here after you approve them.</EmptyState>
                  ) : (
                    <ul className="divide-y divide-border">
                      {skills.map((skill) => (
                        <SkillRow
                          key={skill.id}
                          skill={skill}
                          busy={busy === skill.id}
                          open={openSkill === skill.id}
                          content={skillText[skill.id] ?? null}
                          onView={() => viewSkill(skill.id)}
                          onArchive={() => act(skill.id, rpc.call("forge_skill_set_status", { id: skill.id, status: "archived" }))}
                          onRestore={() => act(skill.id, rpc.call("forge_skill_set_status", { id: skill.id, status: "active" }))}
                          onPromote={() =>
                            act(
                              skill.id,
                              rpc
                                .call("forge_skill_promote", { id: skill.id })
                                .then((result) => setNotice(`Promoted ${skill.name} to ${result.path}. Archive the local copy if you no longer need it.`)),
                            )
                          }
                        />
                      ))}
                    </ul>
                  )}
                  <NativeUses uses={data.nativeUses} />
                </Panel>
              ) : null}

              {tab === "tools" ? (
                <Panel
                  title="Tools"
                  note={`Built from repeated work · up to ${data.config.maxToolsPerBot} per ${targetSingular} · ${data.config.autoApprove ? "safe tools switch on once tested" : "run only after you activate them"}`}
                >
                  {data.tools.length === 0 ? (
                    <EmptyState>No tools yet. Approving a tool request starts a builder thread; the tool appears here for you to review.</EmptyState>
                  ) : (
                    <ul className="divide-y divide-border">{data.tools.map(toolRow)}</ul>
                  )}
                </Panel>
              ) : null}

              {tab === "reviews" ? (
                <Panel title="Recent reviews" note={`Reviewed when the score reaches ${data.config.minScore}`}>
                  {data.runs.length === 0 ? (
                    <EmptyState>No reviews yet.</EmptyState>
                  ) : (
                    <ul className="divide-y divide-border">
                      {data.runs.map((run) => (
                        <RunRow key={run.id} run={run} />
                      ))}
                    </ul>
                  )}
                </Panel>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function registerForge(app: PluginAppBuilder): void {
  app.slots.navPanel({
    id: "forge",
    title: "Forge",
    icon: "Zap",
    path: "forge",
    component: ForgePage,
  });
}
