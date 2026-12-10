// Memory — sidebar page showing each bot's or project's long-term Mnemosyne bank:
// a 2-D semantic map, saved-per-day chart, and searchable memory list.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import type { MapPoint, MemoryMap as MemoryMapData, Overview, SearchHit, ShortMemory, Summary, rpcContract } from "./contract";
import { MEMORY_CHANGED } from "./lib/channels";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const pad = (value: number) => String(value).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const parseTime = (value: string | null) => (value === null ? Number.NaN : new Date(value).getTime());
const clamp01 = (value: number | null) => Math.max(0, Math.min(1, value ?? 0.5));

function ago(ms: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function whenLabel(value: string | null): string {
  const time = parseTime(value);
  if (Number.isNaN(time)) return "undated";
  return new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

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
    <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">{children}</div>
  );
}

function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-card px-4 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 truncate text-2xl font-semibold">{value}</p>
      {hint === undefined ? null : <p className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const update = () => setWidth(Math.round(element.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function Tip({ x, y, width, below, children }: { x: number; y: number; width: number; below: boolean; children: ReactNode }) {
  const tipWidth = Math.min(256, Math.max(120, width - 16));
  const left = Math.min(Math.max(x, tipWidth / 2 + 4), Math.max(width - tipWidth / 2 - 4, tipWidth / 2 + 4));
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 break-words rounded-md border border-border bg-card px-3 py-2 text-xs shadow-lg"
      style={{ left, top: y, width: tipWidth, transform: below ? "translate(-50%, 14px)" : "translate(-50%, calc(-100% - 14px))" }}
    >
      {children}
    </div>
  );
}

const MAP_PAD = 28;
const HIT_RADIUS = 32;
const dotRadius = (importance: number | null) => 4 + 4 * clamp01(importance);

function MemoryMap({
  points,
  hits,
  selectedId,
  onSelect,
}: {
  points: MapPoint[];
  hits: Map<string, SearchHit> | null;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [frame, width] = useElementWidth<HTMLDivElement>();
  const [hoverId, setHoverId] = useState<string | null>(null);
  const height = Math.round(Math.min(340, Math.max(220, width * 0.42)));

  const placed = useMemo(
    () =>
      points.map((point) => ({
        point,
        cx: MAP_PAD + ((point.x + 1) / 2) * Math.max(width - 2 * MAP_PAD, 1),
        cy: MAP_PAD + (1 - (point.y + 1) / 2) * Math.max(height - 2 * MAP_PAD, 1),
        r: dotRadius(point.importance),
      })),
    [points, width, height],
  );

  const nearest = (clientX: number, clientY: number) => {
    const box = frame.current?.getBoundingClientRect();
    if (!box) return null;
    const x = clientX - box.left;
    const y = clientY - box.top;
    let best: (typeof placed)[number] | null = null;
    let bestDistance = HIT_RADIUS;
    for (const entry of placed) {
      const distance = Math.hypot(entry.cx - x, entry.cy - y);
      if (distance < bestDistance) {
        best = entry;
        bestDistance = distance;
      }
    }
    return best;
  };

  const hovered = placed.find((entry) => entry.point.id === hoverId) ?? null;
  const ordered = useMemo(() => {
    const rank = (id: string) => (id === selectedId ? 2 : hits === null || hits.has(id) ? 1 : 0);
    return [...placed].sort((a, b) => rank(a.point.id) - rank(b.point.id));
  }, [placed, hits, selectedId]);

  return (
    <div
      ref={frame}
      className="relative w-full cursor-pointer touch-manipulation select-none"
      style={{ height }}
      onPointerMove={(event) => setHoverId(nearest(event.clientX, event.clientY)?.point.id ?? null)}
      onPointerLeave={() => setHoverId(null)}
      onClick={(event) => {
        const hit = nearest(event.clientX, event.clientY);
        onSelect(hit === null || hit.point.id === selectedId ? null : hit.point.id);
      }}
    >
      {width === 0 ? null : (
        <svg
          width={width}
          height={height}
          className="block"
          role="img"
          aria-label={`Map of ${points.length} memories. Memories that mean similar things sit close together. The list below has the same memories.`}
        >
          <line x1={MAP_PAD} x2={width - MAP_PAD} y1={height / 2} y2={height / 2} className="stroke-border" strokeWidth={1} />
          <line x1={width / 2} x2={width / 2} y1={MAP_PAD} y2={height - MAP_PAD} className="stroke-border" strokeWidth={1} />
          {ordered.map(({ point, cx, cy, r }) => {
            const dimmed = hits !== null && !hits.has(point.id);
            const active = point.id === selectedId || point.id === hoverId;
            return (
              <g key={point.id} className={cn("transition-opacity", dimmed && "opacity-20")}>
                <circle cx={cx} cy={cy} r={r + 2} className="fill-card" />
                <circle cx={cx} cy={cy} r={r} className="fill-primary" fillOpacity={0.9} />
                {active ? <circle cx={cx} cy={cy} r={r + 5} fill="none" strokeWidth={2} className="stroke-foreground" /> : null}
              </g>
            );
          })}
        </svg>
      )}
      {hovered === null ? null : (
        <Tip x={hovered.cx} y={hovered.cy} width={width} below={hovered.cy < 130}>
          <p className="line-clamp-4 whitespace-pre-wrap text-sm font-medium leading-snug">{hovered.point.content}</p>
          <p className="mt-1 text-muted-foreground">
            {whenLabel(hovered.point.timestamp)} · importance {clamp01(hovered.point.importance).toFixed(2)}
          </p>
        </Tip>
      )}
    </div>
  );
}

function MapKey() {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
      <span>Closer together means more related.</span>
      <span className="inline-flex items-center gap-1.5">
        Importance
        {[0.1, 0.55, 1].map((importance) => (
          <span key={importance} className="inline-block rounded-full bg-primary opacity-90" style={{ width: dotRadius(importance) * 2, height: dotRadius(importance) * 2 }} />
        ))}
        <span>low to high</span>
      </span>
    </div>
  );
}

const DAYS = 30;
const CHART_H = 132;
const PLOT_LEFT = 30;
const PLOT_TOP = 10;
const PLOT_BASE = 104;
const BAR_MAX = 24;

function barPath(x: number, top: number, width: number): string {
  const height = PLOT_BASE - top;
  const r = Math.min(4, height / 2, width / 2);
  return `M${x},${PLOT_BASE} V${top + r} a${r},${r} 0 0 1 ${r},${-r} h${width - 2 * r} a${r},${r} 0 0 1 ${r},${r} V${PLOT_BASE} Z`;
}

function SavedPerDay({ points }: { points: MapPoint[] }) {
  const [frame, width] = useElementWidth<HTMLDivElement>();
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const days = useMemo(() => {
    const counts = new Map<string, number>();
    for (const point of points) {
      const time = parseTime(point.timestamp);
      if (Number.isNaN(time)) continue;
      const key = dayKey(new Date(time));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const today = new Date();
    return Array.from({ length: DAYS }, (_, index) => {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DAYS - 1 - index));
      return { date, count: counts.get(dayKey(date)) ?? 0 };
    });
  }, [points]);

  const peak = Math.max(1, ...days.map((day) => day.count));
  const slot = Math.max(width - PLOT_LEFT - 4, 1) / DAYS;
  const barWidth = Math.max(2, Math.min(BAR_MAX, slot - 3));
  const barX = (index: number) => PLOT_LEFT + index * slot + (slot - barWidth) / 2;
  const short = (date: Date) => date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const hovered = hoverIndex === null ? null : days[hoverIndex];
  const labelled = width < 360 ? [0, DAYS - 1] : [0, Math.floor(DAYS / 2), DAYS - 1];

  return (
    <div ref={frame} className="relative w-full" style={{ height: CHART_H }} onPointerLeave={() => setHoverIndex(null)}>
      {width === 0 ? null : (
        <svg width={width} height={CHART_H} className="block" role="img" aria-label={`Memories saved per day over the last ${DAYS} days. The list below has the details.`}>
          {[0, peak].map((tick) => {
            const y = PLOT_BASE - (tick / peak) * (PLOT_BASE - PLOT_TOP);
            return (
              <g key={tick}>
                <line x1={PLOT_LEFT} x2={width - 4} y1={y} y2={y} className="stroke-border" strokeWidth={1} />
                <text x={PLOT_LEFT - 8} y={y + 4} textAnchor="end" fontSize={11} className="fill-muted-foreground tabular-nums">
                  {tick}
                </text>
              </g>
            );
          })}
          {days.map((day, index) =>
            day.count === 0 ? null : (
              <path
                key={day.date.getTime()}
                d={barPath(barX(index), PLOT_BASE - (day.count / peak) * (PLOT_BASE - PLOT_TOP), barWidth)}
                className={cn("fill-primary", hoverIndex === index ? "opacity-100" : "opacity-90")}
              />
            ),
          )}
          {labelled.map((index) => (
            <text
              key={index}
              x={index === 0 ? PLOT_LEFT : index === DAYS - 1 ? width - 4 : barX(index) + barWidth / 2}
              y={CHART_H - 8}
              textAnchor={index === 0 ? "start" : index === DAYS - 1 ? "end" : "middle"}
              fontSize={11}
              className="fill-muted-foreground"
            >
              {index === DAYS - 1 ? "Today" : short(days[index]!.date)}
            </text>
          ))}
          {days.map((day, index) => (
            <rect
              key={`hit-${day.date.getTime()}`}
              x={PLOT_LEFT + index * slot}
              y={PLOT_TOP}
              width={slot}
              height={PLOT_BASE - PLOT_TOP}
              fill="transparent"
              onPointerEnter={() => setHoverIndex(index)}
            />
          ))}
        </svg>
      )}
      {hovered === null || hoverIndex === null ? null : (
        <Tip x={barX(hoverIndex) + barWidth / 2} y={PLOT_TOP} width={width} below>
          <p className="text-sm font-medium">
            {hovered.count} {hovered.count === 1 ? "memory" : "memories"}
          </p>
          <p className="text-muted-foreground">{short(hovered.date)}</p>
        </Tip>
      )}
    </div>
  );
}

function ImportanceMeter({ value }: { value: number | null }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-1 w-12 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <span className="block h-full rounded-full bg-primary" style={{ width: `${clamp01(value) * 100}%` }} />
      </span>
      <span className="tabular-nums">{clamp01(value).toFixed(2)}</span>
    </span>
  );
}

function MemoryList({
  points,
  hits,
  selectedId,
  onSelect,
  onForget,
}: {
  points: MapPoint[];
  hits: Map<string, SearchHit> | null;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onForget: (id: string) => void;
}) {
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const rows = useMemo(() => {
    if (hits === null) return points;
    return points.filter((point) => hits.has(point.id)).sort((a, b) => (hits.get(b.id)?.score ?? 0) - (hits.get(a.id)?.score ?? 0));
  }, [points, hits]);

  useEffect(() => {
    if (selectedId !== null) document.getElementById(`memory-${selectedId}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);

  if (rows.length === 0) return <EmptyState>No memories match.</EmptyState>;
  return (
    <ul className="divide-y divide-border">
      {rows.map((point) => {
        const selected = point.id === selectedId;
        const hit = hits?.get(point.id);
        return (
          <li key={point.id} id={`memory-${point.id}`} className={cn("flex items-start gap-2 py-3", selected && "-mx-2 rounded-md bg-state-hover px-2")}>
            <button type="button" className="min-w-0 flex-1 text-left" aria-expanded={selected} onClick={() => onSelect(selected ? null : point.id)}>
              <p className={cn("text-sm leading-snug", selected ? "whitespace-pre-wrap" : "line-clamp-2")}>{point.content}</p>
              <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                <span>{whenLabel(point.timestamp)}</span>
                <ImportanceMeter value={point.importance} />
                {hit === undefined ? null : (
                  <span>
                    {hit.match} match {hit.score.toFixed(2)}
                  </span>
                )}
                {selected ? <span className="font-mono">{point.id}</span> : null}
              </p>
            </button>
            {confirmId === point.id ? (
              <span className="flex shrink-0 items-center gap-1">
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    setConfirmId(null);
                    onForget(point.id);
                  }}
                >
                  Forget
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmId(null)}>
                  Cancel
                </Button>
              </span>
            ) : (
              <Button variant="ghost" size="icon" className="size-8 shrink-0 text-muted-foreground" aria-label="Forget this memory" onClick={() => setConfirmId(point.id)}>
                <Icon name="Trash2" fallback="X" className="size-4" />
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ShortMemoryPanel({ short, error, query }: { short: ShortMemory | null; error: string | null; query: string }) {
  const needle = query.trim().toLowerCase();
  const lines = useMemo(() => {
    const all = (short?.content ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
    return needle === "" ? all : all.filter((line) => line.toLowerCase().includes(needle));
  }, [short, needle]);
  const note =
    short === null ? undefined : (
      <span className="tabular-nums">
        {short.characters.toLocaleString()} of {short.maxCharacters.toLocaleString()} characters
      </span>
    );
  return (
    <Panel title="Short-term memory" note={note}>
      {short === null ? (
        <p className={cn("text-sm", error === null ? "text-muted-foreground" : "text-destructive")}>{error ?? "Loading…"}</p>
      ) : short.content.trim() === "" ? (
        <p className="text-sm text-muted-foreground">Nothing saved here yet. This is the small always-loaded memory kept by Bots Sidebar.</p>
      ) : lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">No lines match.</p>
      ) : (
        <ul className="space-y-1.5">
          {lines.map((line, index) =>
            line.startsWith("- ") ? (
              <li key={index} className="flex gap-2 text-sm leading-snug">
                <span aria-hidden="true" className="text-muted-foreground">
                  •
                </span>
                <span className="min-w-0 break-words">{line.slice(2)}</span>
              </li>
            ) : (
              <li key={index} className="break-words text-sm leading-snug text-muted-foreground">
                {line}
              </li>
            ),
          )}
        </ul>
      )}
    </Panel>
  );
}

function SummaryList({ summaries, query }: { summaries: Summary[]; query: string }) {
  const needle = query.trim().toLowerCase();
  const rows = needle === "" ? summaries : summaries.filter((summary) => summary.content.toLowerCase().includes(needle));
  if (rows.length === 0) return null;
  return (
    <Panel title="Summaries" note="Written by the sleep pass, from memories more than a week old">
      <ul className="divide-y divide-border">
        {rows.map((summary) => (
          <li key={summary.id} className="py-3">
            <p className="whitespace-pre-wrap text-sm leading-snug">{summary.content}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {whenLabel(summary.timestamp)} · covers {summary.memories} {summary.memories === 1 ? "memory" : "memories"}
            </p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const PHASE_TEXT: Record<Overview["phase"], string> = {
  starting: "Starting up…",
  installing: "Installing Mnemosyne (first run only)…",
  warming: "Downloading the local embedding model (first run only)…",
  ready: "",
  error: "",
};

export function MemoryPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [botId, setBotId] = useState<string | null>(null);
  const [map, setMap] = useState<MemoryMapData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Map<string, SearchHit> | null>(null);
  const [short, setShort] = useState<ShortMemory | null>(null);
  const [shortError, setShortError] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<Summary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const request = useRef(0);
  const botIdRef = useRef<string | null>(null);
  botIdRef.current = botId;

  const report = useCallback((cause: unknown) => setError(errorText(cause)), []);

  const load = useCallback(
    async (wanted: string | null) => {
      const mine = ++request.current;
      setLoading(true);
      try {
        const next = await rpc.call("memory_overview");
        if (mine !== request.current) return;
        setOverview(next);
        const id = next.banks.some((bank) => bank.id === wanted) ? wanted : (next.banks[0]?.id ?? null);
        setBotId(id);
        if (id !== null && next.phase === "ready") {
          const [data, digests] = await Promise.all([rpc.call("memory_map", { botId: id }), rpc.call("memory_summaries", { botId: id })]);
          if (mine !== request.current) return;
          setMap(data);
          setSummaries(digests.summaries);
        } else {
          setMap(null);
        }
        setError(null);
      } catch (cause) {
        if (mine === request.current) report(cause);
      } finally {
        if (mine === request.current) setLoading(false);
      }
    },
    [rpc, report],
  );

  useEffect(() => {
    void load(null);
  }, [load]);
  useRealtime(MEMORY_CHANGED, () => void load(botIdRef.current));

  const activeBank = overview?.banks.find((bank) => bank.id === botId) ?? null;

  const shortRequest = useRef(0);
  const loadShort = useCallback(
    (id: string) => {
      const mine = ++shortRequest.current;
      rpc.call("memory_short", { botId: id }).then(
        (next) => {
          if (mine !== shortRequest.current) return;
          setShort(next);
          setShortError(null);
        },
        (cause) => {
          if (mine === shortRequest.current) setShortError(errorText(cause));
        },
      );
    },
    [rpc],
  );
  useEffect(() => {
    if (botId === null || activeBank?.kind !== "bot") {
      setShort(null);
      setShortError(null);
      return;
    }
    loadShort(botId);
    const onVisible = () => {
      if (!document.hidden) loadShort(botId);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [botId, activeBank?.kind, map, loadShort]);

  const phase = overview?.phase;
  useEffect(() => {
    if (phase === undefined || phase === "ready") return;
    const timer = setInterval(() => {
      if (!document.hidden) void load(botIdRef.current);
    }, 4000);
    return () => clearInterval(timer);
  }, [phase, load]);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === "" || botId === null || phase !== "ready") {
      setHits(null);
      return;
    }
    const timer = setTimeout(() => {
      rpc.call("memory_search", { botId, query: trimmed }).then((result) => setHits(new Map(result.hits.map((hit) => [hit.id, hit]))), report);
    }, 250);
    return () => clearTimeout(timer);
  }, [rpc, botId, phase, query, report, map]);

  const selectBot = (id: string) => {
    if (id === botId) return;
    setBotId(id);
    setMap(null);
    setShort(null);
    setShortError(null);
    setSummaries([]);
    setQuery("");
    setHits(null);
    setSelectedId(null);
    void load(id);
  };

  const forget = (id: string) => {
    if (botId === null) return;
    rpc.call("memory_forget", { botId, id }).then(() => {
      setSelectedId((current) => (current === id ? null : current));
      void load(botId);
    }, report);
  };

  const points = map?.points ?? [];
  const stats = useMemo(() => {
    const times = points.map((point) => parseTime(point.timestamp)).filter((time) => !Number.isNaN(time));
    const rated = points.filter((point) => point.importance !== null);
    return {
      average: rated.length === 0 ? null : rated.reduce((sum, point) => sum + (point.importance ?? 0), 0) / rated.length,
      newest: times.length === 0 ? null : Math.max(...times),
      oldest: times.length === 0 ? null : Math.min(...times),
    };
  }, [points]);

  const ready = overview?.phase === "ready";
  const scopeLabel = overview?.scopeKind === "projects" ? "Project" : overview?.scopeKind === "mixed" ? "Scope" : "Bot";

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-4xl space-y-4 px-4 pb-6 pt-3 md:px-5 md:pt-4">
        {overview === null ? (
          error === null ? (
            <EmptyState>Loading memory…</EmptyState>
          ) : null
        ) : overview.banks.length === 0 ? (
          <EmptyState>
            {overview.scopeKind === "bots"
              ? "No bots yet. Create one in Bots Sidebar and its memory bank appears here."
              : "No projects yet. Create a BB project and its memory bank appears here."}
          </EmptyState>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1" role="group" aria-label={scopeLabel}>
                {overview.banks.map((bank) => (
                  <Button key={bank.id} variant={bank.id === botId ? "secondary" : "ghost"} size="sm" aria-pressed={bank.id === botId} onClick={() => selectBot(bank.id)}>
                    {bank.name}
                    <span className="tabular-nums text-muted-foreground">{bank.memories ?? "–"}</span>
                  </Button>
                ))}
              </div>
              <div className="relative ml-auto w-full min-w-48 sm:w-72">
                <Icon name="Search" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search by keyword or meaning…" aria-label="Search memory" className="pl-9" disabled={!ready} />
              </div>
            </div>

            {overview.phase !== "ready" ? (
              <div role="status" className={cn("rounded-lg border px-4 py-3 text-sm", overview.phase === "error" ? "border-destructive text-destructive" : "border-border text-muted-foreground")}>
                {overview.phase === "error" ? `Memory is unavailable: ${overview.detail}` : PHASE_TEXT[overview.phase]}
              </div>
            ) : null}

            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}

            {activeBank?.kind === "bot" ? <ShortMemoryPanel short={short} error={shortError} query={query} /> : null}

            {ready && map !== null ? (
              <div className={cn("space-y-4 transition-opacity", loading && "opacity-60")}>
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <StatTile label="Memories" value={String(map.total)} hint={map.total > points.length ? `showing newest ${points.length}` : undefined} />
                  <StatTile label="Average importance" value={stats.average === null ? "–" : stats.average.toFixed(2)} />
                  <StatTile label="Last saved" value={stats.newest === null ? "–" : ago(stats.newest)} />
                  <StatTile label="First saved" value={stats.oldest === null ? "–" : ago(stats.oldest)} />
                </div>

                {points.length === 0 ? (
                  <EmptyState>{activeBank?.name ?? "This bank"} hasn't saved any memories yet. They appear here as it learns.</EmptyState>
                ) : (
                  <>
                    <Panel title="Memory map" note={hits === null ? "Each dot is a memory" : `${hits.size} ${hits.size === 1 ? "match" : "matches"} highlighted`}>
                      {map.projection === "pca" || points.length === 1 ? (
                        <MemoryMap points={points} hits={hits} selectedId={selectedId} onSelect={setSelectedId} />
                      ) : (
                        <EmptyState>The map needs the embedding model, which isn't available. The list below still works.</EmptyState>
                      )}
                      <MapKey />
                    </Panel>
                    <Panel title="Saved per day" note={`Last ${DAYS} days`}>
                      <SavedPerDay points={points} />
                    </Panel>
                    <Panel title={hits === null ? "Long-term memory" : "Matching long-term memories"} note={hits === null ? "Newest first" : "Best match first"}>
                      <MemoryList points={points} hits={hits} selectedId={selectedId} onSelect={setSelectedId} onForget={forget} />
                    </Panel>
                    <SummaryList summaries={summaries} query={query} />
                  </>
                )}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export function registerMemory(app: PluginAppBuilder): void {
  app.slots.navPanel({
    id: "memory",
    title: "Memory",
    icon: "Brain",
    path: "memory",
    component: MemoryPage,
  });
}
