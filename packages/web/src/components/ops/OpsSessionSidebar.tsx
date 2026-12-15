import { useEffect, useState } from "react";
import {
  isOrchestratorRole,
  type AgentSession,
  type Machine,
} from "@riftor/contracts";
import { ChevronDown, ChevronRight, Plus, Zap } from "lucide-react";
import { formatSessionStatusLabel } from "../../lib/attentionQueue.ts";
import {
  STATUS_DOT,
  isAttentionSession,
  isWorkingSession,
  type SessionFilter,
} from "./types.ts";

interface OpsSessionSidebarProps {
  sessions: AgentSession[];
  machines: Machine[];
  selectedSessionId: string | null;
  readOnly: boolean;
  initialSessionFilter?: SessionFilter | undefined;
  onSelectSession: (id: string) => void;
  onOpenNewSession: () => void;
  onOpenScanModal: () => void;
}

/**
 * Left session navigation rail for OpsConsole: filter chips, hierarchical
 * orchestrator/subagent tree, status/offline indicators, and collapsible archive drawer.
 */
export function OpsSessionSidebar({
  sessions,
  machines,
  selectedSessionId,
  readOnly,
  initialSessionFilter,
  onSelectSession,
  onOpenNewSession,
  onOpenScanModal,
}: OpsSessionSidebarProps) {
  const [showArchivedDrawer, setShowArchivedDrawer] = useState(false);
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>(
    initialSessionFilter ?? "all",
  );

  useEffect(() => {
    if (initialSessionFilter) {
      setSessionFilter(initialSessionFilter);
    }
  }, [initialSessionFilter]);

  const filteredSessions = sessions.filter((s) => {
    if (sessionFilter === "attention") return isAttentionSession(s);
    if (sessionFilter === "working") return isWorkingSession(s);
    return true;
  });
  const attentionCount = sessions.filter(isAttentionSession).length;
  const workingCount = sessions.filter(isWorkingSession).length;

  const visibleById = new Map(filteredSessions.map((s) => [s.id, s]));
  const childrenByParent = new Map<string, AgentSession[]>();
  for (const s of filteredSessions) {
    if (!s.parentSessionId || !visibleById.has(s.parentSessionId)) continue;
    const arr = childrenByParent.get(s.parentSessionId) ?? [];
    arr.push(s);
    childrenByParent.set(s.parentSessionId, arr);
  }
  const activeRoots = filteredSessions.filter(
    (s) =>
      s.status !== "archived" &&
      (!s.parentSessionId || !visibleById.has(s.parentSessionId)),
  );
  activeRoots.sort((a, b) => {
    const aOrch = isOrchestratorRole(a.role) || (childrenByParent.get(a.id)?.length ?? 0) > 0 ? 0 : 1;
    const bOrch = isOrchestratorRole(b.role) || (childrenByParent.get(b.id)?.length ?? 0) > 0 ? 0 : 1;
    return aOrch - bOrch;
  });
  const archivedSessions = filteredSessions.filter((s) => s.status === "archived");

  const renderSessionRailNode = (s: AgentSession, depth = 0) => {
    const m = machines.find((mc) => mc.id === s.machineId);
    const selected = selectedSessionId === s.id;
    const children = (childrenByParent.get(s.id) ?? []).filter((c) => c.status !== "archived");
    return (
      <div key={s.id}>
        <button
          type="button"
          onClick={() => onSelectSession(s.id)}
          style={depth > 0 ? { paddingLeft: `${12 + depth * 12}px` } : undefined}
          className={`w-full px-3 py-2 text-left transition ${
            depth > 0 ? "border-l-2 border-accent/35 bg-canvas/35" : ""
          } ${selected ? "bg-accent-surface/65" : "hover:bg-surface-hover"}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[s.status]}`} />
              <span className="truncate text-xs font-semibold text-ink">{s.title}</span>
            </div>
            <span className="shrink-0 rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
              {s.provider}
            </span>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-ink-muted">
            <span className="truncate">
              {s.role} · {m?.name ?? s.machineId}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {s.connectionWarning === "machine_offline" && (
                <span className="rounded bg-warn-surface px-1 py-0.5 font-mono text-[9.5px] font-semibold text-warn">
                  Node Offline
                </span>
              )}
              <span
                className={`font-mono text-[10px] font-semibold ${
                  s.status === "error"
                    ? "text-danger"
                    : s.status === "blocked"
                      ? "text-warn"
                      : s.status === "settled"
                        ? "text-accent-ink"
                        : "text-ink-muted"
                }`}
              >
                {formatSessionStatusLabel(s.status)}
              </span>
            </div>
          </div>
          {s.statusDetail && (
            <div
              className={`mt-1 truncate text-[10px] ${
                s.status === "error"
                  ? "text-danger"
                  : s.status === "settled"
                    ? "text-accent-ink"
                    : "text-warn"
              }`}
            >
              {s.statusDetail}
            </div>
          )}
        </button>
        {children.length > 0 && (
          <div className="divide-y divide-border-soft border-t border-border-soft">
            {children.map((child) => renderSessionRailNode(child, Math.min(depth + 1, 3)))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex max-h-56 min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-xs lg:max-h-none lg:w-72">
      <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
        <span className="text-xs font-bold uppercase tracking-wider text-ink-muted">
          Sessions ({sessions.length})
        </span>
        {!readOnly && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onOpenScanModal}
              title="Launch Pipeline / Autonomous Scan"
              className="inline-flex items-center gap-1 rounded-md bg-accent-surface px-2 py-1 text-[11px] font-semibold text-accent-ink hover:opacity-85"
            >
              <Zap className="h-3 w-3" />
              Scan
            </button>
            <button
              type="button"
              onClick={onOpenNewSession}
              title="New Agent Session"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-canvas px-2 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
            >
              <Plus className="h-3 w-3" />
              New
            </button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1 border-b border-border-soft bg-canvas/60 px-3 py-1.5 text-[11px]">
        {(
          [
            { id: "all", label: `All (${sessions.length})` },
            { id: "working", label: `Working (${workingCount})` },
            { id: "attention", label: `Attention (${attentionCount})` },
          ] as const
        ).map((chip) => (
          <button
            key={chip.id}
            type="button"
            onClick={() => setSessionFilter(chip.id)}
            className={`rounded-md px-2 py-0.5 font-medium transition ${
              sessionFilter === chip.id
                ? "bg-accent text-accent-fg"
                : "border border-border-soft bg-surface text-ink-2 hover:bg-surface-hover"
            }`}
          >
            {chip.label}
          </button>
        ))}
      </div>

      <div className="flex-1 divide-y divide-border-soft overflow-y-auto">
        {sessions.length === 0 ? (
          <div className="p-4 text-center text-xs text-ink-muted">
            No active sessions yet. Spawn an operator or launch a Scan pipeline.
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="space-y-2 p-4 text-center text-xs text-ink-muted">
            <p>No sessions match the current filter.</p>
            <button
              type="button"
              onClick={() => setSessionFilter("all")}
              className="rounded-md border border-border bg-canvas px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
            >
              Show all
            </button>
          </div>
        ) : (
          <>
            {activeRoots.map((s) => renderSessionRailNode(s, 0))}
            {archivedSessions.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowArchivedDrawer((v) => !v)}
                  className="flex w-full items-center justify-between bg-canvas/70 px-3 py-2 text-[11px] font-semibold text-ink-muted hover:text-ink"
                >
                  <span>Archived ({archivedSessions.length})</span>
                  {showArchivedDrawer ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>
                {showArchivedDrawer && (
                  <div className="divide-y divide-border-soft opacity-75">
                    {archivedSessions.map((s) => renderSessionRailNode(s, 0))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
