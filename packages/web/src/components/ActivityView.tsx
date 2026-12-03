import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityEvent, ActivityPage, AgentSession, Engagement, Machine } from "@riftor/contracts";
import { Bot, History, Loader2, Search, ServerCog, UserRound } from "lucide-react";
import { apiFetch } from "../api.ts";
import type { NavIntent } from "../lib/attentionQueue.ts";
import {
  ACTIVITY_GROUPS,
  activityGroupTypes,
  activityMatches,
  activityTypeLabel,
  formatActivityDay,
  formatActivityTime,
  linkForActivity,
} from "../lib/activityTimeline.ts";

interface Props {
  engagement: Engagement;
  sessions: AgentSession[];
  machines: Machine[];
  /** Latest live `activity.created` event from the WebSocket. */
  liveEvent: ActivityEvent | null;
  initialQuery?: string;
  initialGroup?: string;
  onFiltersChange: (filters: { query: string; group: string }) => void;
  onNavigate: (intent: NavIntent) => void;
  onOpenApproval: (approvalId: string) => void;
}

const ACTOR_ICON = { operator: UserRound, session: Bot, system: ServerCog } as const;
const ACTOR_TEXT = { operator: "Operator", session: "Agent", system: "System" } as const;

export function ActivityView({
  engagement,
  sessions,
  machines,
  liveEvent,
  initialQuery = "",
  initialGroup = "",
  onFiltersChange,
  onNavigate,
  onOpenApproval,
}: Props) {
  const [query, setQuery] = useState(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery);
  const [group, setGroup] = useState(ACTIVITY_GROUPS.some((g) => g.id === initialGroup) ? initialGroup : "");
  const [sessionId, setSessionId] = useState("");
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(query), 250);
    return () => clearTimeout(id);
  }, [query]);

  useEffect(() => {
    onFiltersChange({ query: debouncedQuery, group });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQuery, group]);

  const buildPath = useCallback(
    (cursor?: string) => {
      const p = new URLSearchParams({ limit: "50" });
      if (debouncedQuery.trim()) p.set("q", debouncedQuery.trim());
      const types = activityGroupTypes(group);
      if (types.length > 0) p.set("type", types.join(","));
      if (sessionId) p.set("sessionId", sessionId);
      if (cursor) p.set("cursor", cursor);
      return `/api/engagements/${engagement.id}/activity?${p.toString()}`;
    },
    [engagement.id, debouncedQuery, group, sessionId],
  );

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    apiFetch<ActivityPage>(buildPath())
      .then((page) => {
        if (seq !== requestSeq.current) return;
        setEvents(page.events);
        setNextCursor(page.nextCursor);
      })
      .catch((err: unknown) => {
        if (seq === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [buildPath]);

  useEffect(() => {
    if (!liveEvent || liveEvent.engagementId !== engagement.id) return;
    if (!activityMatches(liveEvent, { query: debouncedQuery, types: activityGroupTypes(group), sessionId })) return;
    setEvents((prev) => (prev.some((e) => e.id === liveEvent.id) ? prev : [liveEvent, ...prev]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveEvent]);

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await apiFetch<ActivityPage>(buildPath(nextCursor));
      setEvents((prev) => [...prev, ...page.events.filter((e) => !prev.some((p) => p.id === e.id))]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  }

  const engagementSessions = sessions.filter((s) => s.engagementId === engagement.id);
  const machineName = (id?: string) => (id ? (machines.find((m) => m.id === id)?.name ?? id) : undefined);

  let lastDay = "";
  return (
    <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="flex items-center gap-2 text-lg font-bold text-ink">
          <History className="h-5 w-5 text-accent" /> Activity
        </h1>
        <p className="text-xs text-ink-muted">
          Everything that changed in {engagement.name}: sessions, delegations, approvals, review decisions, and evidence.
        </p>
      </div>

      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          <span className="sr-only">Search activity</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search summaries, actors, and details"
            className="w-full min-w-0 bg-transparent text-xs text-ink outline-none"
          />
        </label>
        <select
          aria-label="Filter by activity type"
          value={group}
          onChange={(e) => setGroup(e.target.value)}
          className="rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-ink"
        >
          <option value="">All activity</option>
          {ACTIVITY_GROUPS.map((g) => (
            <option key={g.id} value={g.id}>
              {g.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by session"
          value={sessionId}
          onChange={(e) => setSessionId(e.target.value)}
          className="min-w-0 rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-ink sm:max-w-56"
        >
          <option value="">All sessions</option>
          {engagementSessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <p role="alert" className="break-words rounded-lg border border-danger/30 bg-danger-surface p-2.5 text-xs text-danger">
          Could not load activity: {error}
        </p>
      )}

      {loading && events.length === 0 ? (
        <p className="flex items-center gap-2 text-xs text-ink-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading activity...
        </p>
      ) : events.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-ink-muted">
          {debouncedQuery || group || sessionId
            ? "No activity matches these filters."
            : "No activity yet. Sessions, approvals, findings, and evidence will appear here as they happen."}
        </div>
      ) : (
        <ol className="min-w-0 space-y-1.5" aria-label="Activity timeline" aria-busy={loading}>
          {events.map((ev) => {
            const day = formatActivityDay(ev.createdAt);
            const showDay = day !== lastDay;
            lastDay = day;
            const ActorIcon = ACTOR_ICON[ev.actorKind] ?? ServerCog;
            const link = linkForActivity(ev);
            const machine = machineName(ev.machineId);
            return (
              <li key={ev.id} className="min-w-0">
                {showDay && (
                  <div className="px-1 pb-1 pt-3 text-[10px] font-bold uppercase tracking-wider text-ink-muted">{day}</div>
                )}
                <div className="flex min-w-0 items-start gap-3 rounded-xl border border-border bg-surface px-3 py-2.5">
                  <time
                    dateTime={ev.createdAt}
                    title={new Date(ev.createdAt).toLocaleString()}
                    className="w-12 shrink-0 pt-0.5 font-mono text-[11px] text-ink-muted"
                  >
                    {formatActivityTime(ev.createdAt)}
                  </time>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                      <span className="rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-semibold text-ink-2">
                        {activityTypeLabel(ev.type)}
                      </span>
                      <span className="flex min-w-0 items-center gap-1 text-ink-2">
                        <ActorIcon className="h-3 w-3 shrink-0" aria-hidden />
                        <span className="sr-only">{ACTOR_TEXT[ev.actorKind]}:</span>
                        <span className="truncate font-medium">{ev.actor}</span>
                      </span>
                      {machine && <span className="truncate text-ink-muted">on {machine}</span>}
                    </div>
                    <p className="mt-1 break-words text-xs text-ink">{ev.summary}</p>
                  </div>
                  {link && (
                    <button
                      type="button"
                      onClick={() =>
                        link.kind === "approval" ? onOpenApproval(link.approvalId) : onNavigate(link.intent)
                      }
                      className="shrink-0 rounded-md border border-border bg-canvas px-2 py-1 text-[11px] font-semibold text-ink-2 hover:bg-surface-hover hover:text-ink"
                    >
                      {link.label}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {nextCursor && (
        <button
          type="button"
          onClick={() => void loadMore()}
          disabled={loadingMore}
          className="mx-auto inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-4 py-2 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
        >
          {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Load older activity
        </button>
      )}
    </div>
  );
}
