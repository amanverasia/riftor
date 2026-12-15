import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  isOrchestratorRole,
  type AgentRole,
  type AgentSession,
  type OrchestrationEvent,
} from "@riftor/contracts";
import { Layers, Network, Plus } from "lucide-react";
import { apiFetch } from "../api.ts";
import {
  getOrchestrationEventVisual,
  shouldShowEdgePulse,
} from "../lib/orchestrationEdges.ts";
import { ActionError } from "./ActionError.tsx";
import { OrchestrationCanvas } from "./orchestration/OrchestrationCanvas.tsx";
import { OrchestrationInspector } from "./orchestration/OrchestrationInspector.tsx";
import { OrchestrationModals } from "./orchestration/OrchestrationModals.tsx";
import {
  ACTIVE_PULSE_WINDOW_MS,
  ROLE_META,
  STATUS_STYLE,
  rankSessionStatus,
  type LaunchOrchestratorParams,
  type OrchestrationMapProps,
} from "./orchestration/types.ts";

export const OrchestrationMap = memo(function OrchestrationMap({
  engagement,
  machines,
  sessions,
  orchestrationEvents,
  liveDeltas,
  readOnly = false,
  onOpenSession,
  onSessionCreated,
  onSessionUpdated,
}: OrchestrationMapProps) {
  const [rootFilter, setRootFilter] = useState<string>("all");
  const [showSettled, setShowSettled] = useState<boolean>(true);
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  /** Decides which pulses have expired. Only moves when one does, or when an event arrives. */
  const [pulseNow, setPulseNow] = useState<number>(() => Date.now());

  const [showSpawnOrch, setShowSpawnOrch] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const engSessions = useMemo(
    () => sessions.filter((s) => s.engagementId === engagement.id),
    [sessions, engagement.id],
  );

  const sessionMap = useMemo(
    () => new Map(engSessions.map((s) => [s.id, s])),
    [engSessions],
  );

  const machineName = useCallback(
    (id: string) => machines.find((m) => m.id === id)?.name ?? id,
    [machines],
  );

  useEffect(() => {
    setSelectedSessionId(null);
    setRootFilter("all");
  }, [engagement.id]);

  const activePulses = useMemo(
    () =>
      orchestrationEvents.filter(
        (ev) =>
          pulseNow - Date.parse(ev.createdAt) < ACTIVE_PULSE_WINDOW_MS &&
          shouldShowEdgePulse(ev, sessionMap),
      ),
    [orchestrationEvents, pulseNow, sessionMap],
  );

  useEffect(() => {
    setPulseNow(Date.now());
  }, [orchestrationEvents]);

  useEffect(() => {
    if (activePulses.length === 0) return;
    const oldest = Math.min(...activePulses.map((ev) => Date.parse(ev.createdAt)));
    const t = setTimeout(
      () => setPulseNow(Date.now()),
      Math.max(0, oldest + ACTIVE_PULSE_WINDOW_MS - Date.now()),
    );
    return () => clearTimeout(t);
  }, [activePulses]);

  // Children grouped by valid parent inside same engagement
  const childrenByParent = useMemo(() => {
    const map = new Map<string, AgentSession[]>();
    for (const s of engSessions) {
      if (!s.parentSessionId || !sessionMap.has(s.parentSessionId)) continue;
      const arr = map.get(s.parentSessionId) ?? [];
      arr.push(s);
      map.set(s.parentSessionId, arr);
    }
    for (const arr of map.values()) {
      arr.sort(
        (a, b) =>
          rankSessionStatus(a.status) - rankSessionStatus(b.status) ||
          a.createdAt.localeCompare(b.createdAt),
      );
    }
    return map;
  }, [engSessions, sessionMap]);

  // Check if a session passes filters (or has any descendant that passes filters)
  const isNodeVisible = useMemo(() => {
    const memo = new Map<string, boolean>();
    const check = (s: AgentSession, seen = new Set<string>()): boolean => {
      if (memo.has(s.id)) return memo.get(s.id)!;
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      const kids = childrenByParent.get(s.id) ?? [];
      const anyChildVisible = kids.some((k) => check(k, seen));
      const selfVisible =
        s.status === "archived"
          ? showArchived
          : s.status === "settled"
            ? showSettled
            : true;
      const res = selfVisible || anyChildVisible;
      memo.set(s.id, res);
      return res;
    };
    return check;
  }, [childrenByParent, showArchived, showSettled]);

  // Classify root orchestrators vs standalone sessions
  const { orchestratorRoots, standaloneRoots } = useMemo(() => {
    const roots = engSessions.filter(
      (s) => !s.parentSessionId || !sessionMap.has(s.parentSessionId),
    );
    const orch: AgentSession[] = [];
    const solo: AgentSession[] = [];
    for (const r of roots) {
      const kids = childrenByParent.get(r.id) ?? [];
      if (isOrchestratorRole(r.role) || kids.length > 0) {
        orch.push(r);
      } else {
        solo.push(r);
      }
    }
    orch.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    solo.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { orchestratorRoots: orch, standaloneRoots: solo };
  }, [engSessions, sessionMap, childrenByParent]);

  const visibleOrchestratorRoots = useMemo(
    () =>
      orchestratorRoots.filter(
        (r) => isNodeVisible(r) && (rootFilter === "all" || rootFilter === r.id),
      ),
    [orchestratorRoots, isNodeVisible, rootFilter],
  );

  const visibleStandaloneRoots = useMemo(
    () => (rootFilter === "all" ? standaloneRoots.filter((r) => isNodeVisible(r)) : []),
    [standaloneRoots, isNodeVisible, rootFilter],
  );

  // Reporting chain highlight set for selected node
  const highlightedIds = useMemo(() => {
    const set = new Set<string>();
    if (!selectedSessionId) return set;
    let cur = sessionMap.get(selectedSessionId);
    while (cur) {
      if (set.has(cur.id)) break;
      set.add(cur.id);
      cur = cur.parentSessionId ? sessionMap.get(cur.parentSessionId) : undefined;
    }
    const walkDown = (id: string) => {
      for (const kid of childrenByParent.get(id) ?? []) {
        if (!set.has(kid.id)) {
          set.add(kid.id);
          walkDown(kid.id);
        }
      }
    };
    walkDown(selectedSessionId);
    return set;
  }, [selectedSessionId, sessionMap, childrenByParent]);

  // Active recent event lookup per edge (parent <-> child) and per node
  const activeEdgeEvents = useMemo(() => {
    const byPair = new Map<string, OrchestrationEvent>();
    const activeNodeIds = new Set<string>();
    for (const ev of [...activePulses].reverse()) {
      if (ev.fromSessionId) activeNodeIds.add(ev.fromSessionId);
      if (ev.toSessionId) activeNodeIds.add(ev.toSessionId);
      if (ev.fromSessionId && ev.toSessionId) {
        const k1 = `${ev.fromSessionId}::${ev.toSessionId}`;
        const k2 = `${ev.toSessionId}::${ev.fromSessionId}`;
        if (!byPair.has(k1)) byPair.set(k1, ev);
        if (!byPair.has(k2)) byPair.set(k2, ev);
      }
    }
    return { byPair, activeNodeIds };
  }, [activePulses]);

  const stats = useMemo(() => {
    const orchCount = engSessions.filter((s) => isOrchestratorRole(s.role)).length;
    const workingCount = engSessions.filter(
      (s) => s.status === "working" || s.status === "starting",
    ).length;
    const settledCount = engSessions.filter((s) => s.status === "settled").length;
    const archivedCount = engSessions.filter((s) => s.status === "archived").length;
    return { orchCount, workingCount, settledCount, archivedCount };
  }, [engSessions]);

  const selectedSession = selectedSessionId ? sessionMap.get(selectedSessionId) ?? null : null;
  const selectedParent =
    selectedSession?.parentSessionId
      ? sessionMap.get(selectedSession.parentSessionId) ?? null
      : null;
  const allOrchestrators = engSessions.filter(
    (s) => isOrchestratorRole(s.role) && s.status !== "archived",
  );

  const toggleSelectedSession = useCallback((id: string) => {
    setSelectedSessionId((cur) => (cur === id ? null : id));
    setActionError(null);
  }, []);

  async function launchOrchestrator(params: LaunchOrchestratorParams): Promise<boolean> {
    if (readOnly) return false;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ goalId: string; session: AgentSession }>(
        `/api/engagements/${engagement.id}/orchestrators`,
        {
          method: "POST",
          body: JSON.stringify({
            role: params.role,
            title: params.title?.trim() || undefined,
            goal: params.goal?.trim() || undefined,
            parentSessionId: params.parentSessionId || undefined,
            machineId: params.machineId || machines[0]?.id || undefined,
            provider: params.provider ?? "omp",
            model: params.model?.trim() || undefined,
          }),
        },
      );
      onSessionCreated(res.session);
      setSelectedSessionId(res.session.id);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSpawnSubagent(
    parent: AgentSession,
    payload: { role: AgentRole; machineId: string; title: string; task: string },
  ): Promise<boolean> {
    if (readOnly || !payload.task.trim()) return false;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          engagementId: engagement.id,
          parentSessionId: parent.id,
          machineId: payload.machineId,
          provider: parent.provider === "acp" ? "omp" : parent.provider,
          role: payload.role,
          title: payload.title.trim() || `${payload.role}: ${engagement.scope.target}`,
          initialPrompt: payload.task.trim(),
        }),
      });
      onSessionCreated(res.session);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setActionBusy(false);
    }
  }

  async function handleGuideSelected(session: AgentSession, message: string): Promise<boolean> {
    if (readOnly || !message.trim()) return false;
    setActionBusy(true);
    setActionError(null);
    try {
      await apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({
          message: message.trim(),
          steer: session.status === "working",
          asGuide: true,
        }),
      });
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSettle(session: AgentSession, summary: string): Promise<boolean> {
    if (readOnly) return false;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${session.id}/settle`, {
        method: "POST",
        body: JSON.stringify({ summary: summary.trim() || undefined }),
      });
      onSessionUpdated(res.session);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setActionBusy(false);
    }
  }

  async function handleArchive(session: AgentSession) {
    if (readOnly) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${session.id}/archive`, {
        method: "POST",
        body: JSON.stringify({ reason: "Archived from Command Structure" }),
      });
      onSessionUpdated(res.session);
      if (!showArchived && selectedSessionId === session.id) {
        setSelectedSessionId(null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleResume(session: AgentSession) {
    if (readOnly) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${session.id}/resume`, {
        method: "POST",
      });
      onSessionUpdated(res.session);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleStop(session: AgentSession) {
    if (readOnly) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${session.id}/stop`, {
        method: "POST",
      });
      if (res.session) onSessionUpdated(res.session);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleReparent(sessionId: string, parentSessionId: string | null) {
    if (readOnly) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${sessionId}/reparent`, {
        method: "POST",
        body: JSON.stringify({ parentSessionId }),
      });
      onSessionUpdated(res.session);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  const recentEvents = [...orchestrationEvents].slice(-8).reverse();

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-surface shadow-xs">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Network className="h-4 w-4 shrink-0 text-accent" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-ink">
              Agent Command Structure
            </h2>
            <span className="rounded-full border border-border-soft bg-canvas px-2 py-0.5 font-mono text-[10px] text-ink-2">
              {stats.orchCount} orchestrator{stats.orchCount === 1 ? "" : "s"}
            </span>
            {stats.workingCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-accent-ink">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-warn" />
                {stats.workingCount} working
              </span>
            )}
            {stats.settledCount > 0 && (
              <span className="rounded-full border border-border-soft bg-canvas px-2 py-0.5 font-mono text-[10px] text-accent-ink">
                {stats.settledCount} settled
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-ink-muted">
            Orchestrators delegate subagents, automatically receive <code>[SUBAGENT REPORT]</code> updates, inspect outputs, guide leads, settle completed tracks, or archive dead ends.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Visibility chips */}
          <button
            type="button"
            onClick={() => setShowSettled((v) => !v)}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
              showSettled
                ? "border-accent/35 bg-accent-surface text-accent-ink"
                : "border-border bg-canvas text-ink-muted hover:text-ink"
            }`}
          >
            Settled ({stats.settledCount})
          </button>
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
              showArchived
                ? "border-accent/35 bg-accent-surface text-accent-ink"
                : "border-border bg-canvas text-ink-muted hover:text-ink"
            }`}
          >
            Archived ({stats.archivedCount})
          </button>

          {!readOnly && (
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                setShowSpawnOrch(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg shadow-xs hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              Spawn Orchestrator
            </button>
          )}
        </div>
      </div>

      {/* Multi-Orchestrator Filter Pills when >1 top-level orchestrator exists */}
      {orchestratorRoots.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border-soft bg-canvas/60 px-4 py-2 text-[11px]">
          <span className="mr-1 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
            <Layers className="h-3 w-3" /> Track View:
          </span>
          <button
            type="button"
            onClick={() => setRootFilter("all")}
            className={`rounded-md px-2.5 py-1 font-semibold transition ${
              rootFilter === "all"
                ? "bg-accent text-accent-fg"
                : "border border-border bg-surface text-ink-2 hover:bg-surface-hover"
            }`}
          >
            All Tracks ({orchestratorRoots.length})
          </button>
          {orchestratorRoots.map((root) => {
            const meta = ROLE_META[root.role] ?? ROLE_META.orchestrator;
            return (
              <button
                key={root.id}
                type="button"
                onClick={() => setRootFilter(root.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                  rootFilter === root.id
                    ? "bg-accent font-semibold text-accent-fg"
                    : "border border-border bg-surface text-ink-2 hover:bg-surface-hover"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${STATUS_STYLE[root.status].dot}`} />
                <span className="max-w-36 truncate">{root.title}</span>
                <span className="font-mono text-[9.5px] opacity-70">({meta.short})</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Main Graph Canvas & Selected Node Inspector */}
      <div className="space-y-3 bg-canvas/45 p-4">
        {/* The dialog and the inspector show it themselves when they are open. */}
        {!showSpawnOrch && !selectedSession && <ActionError message={actionError} />}
        <OrchestrationCanvas
          engSessions={engSessions}
          sessionMap={sessionMap}
          childrenByParent={childrenByParent}
          isNodeVisible={isNodeVisible}
          visibleOrchestratorRoots={visibleOrchestratorRoots}
          visibleStandaloneRoots={visibleStandaloneRoots}
          allOrchestrators={allOrchestrators}
          selectedSessionId={selectedSessionId}
          highlightedIds={highlightedIds}
          activeEdgeEvents={activeEdgeEvents}
          liveDeltas={liveDeltas}
          readOnly={readOnly}
          actionBusy={actionBusy}
          machineName={machineName}
          onToggleSelectSession={toggleSelectedSession}
          onOpenSession={onOpenSession}
          onLaunchPreset={(role) => void launchOrchestrator({ role })}
          onOpenSpawnModal={() => {
            setActionError(null);
            setShowSpawnOrch(true);
          }}
          onReparent={(sessionId, parentSessionId) =>
            void handleReparent(sessionId, parentSessionId)
          }
        />

        {selectedSession && (
          <OrchestrationInspector
            session={selectedSession}
            parentSession={selectedParent}
            machines={machines}
            readOnly={readOnly}
            actionBusy={actionBusy}
            actionError={actionError}
            onClose={() => setSelectedSessionId(null)}
            onSelectSession={(id) => {
              setSelectedSessionId(id);
              setActionError(null);
            }}
            onOpenSession={onOpenSession}
            onGuide={handleGuideSelected}
            onSpawnSubagent={handleSpawnSubagent}
            onSettle={handleSettle}
            onArchive={handleArchive}
            onResume={handleResume}
            onStop={handleStop}
          />
        )}
      </div>

      {/* Live Supervision & Reporting Event Feed */}
      {recentEvents.length > 0 && (
        <div className="border-t border-border bg-sidebar/55 px-4 py-2.5">
          <div className="mb-1.5 flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-ink-muted">
            <span>Live Reporting &amp; Supervision Feed</span>
            <span className="font-mono">{orchestrationEvents.length} recorded</span>
          </div>
          <div className="grid gap-1.5 md:grid-cols-2">
            {recentEvents.map((ev) => {
              const fromName = sessionMap.get(ev.fromSessionId)?.title ?? ev.fromSessionId;
              const toName = ev.toSessionId
                ? (sessionMap.get(ev.toSessionId)?.title ?? ev.toSessionId)
                : "";
              const badge = getOrchestrationEventVisual(ev.kind, ev.label);
              return (
                <div
                  key={ev.id}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border-soft bg-surface px-2.5 py-1.5 text-[11px]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${badge.pillClass}`}
                    >
                      {ev.label}
                    </span>
                    <span className="truncate font-medium text-ink">
                      {fromName}
                      {toName ? ` → ${toName}` : ""}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[9.5px] text-ink-muted">
                    {new Date(ev.createdAt).toLocaleTimeString()}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <OrchestrationModals
        open={showSpawnOrch}
        readOnly={readOnly}
        engagement={engagement}
        machines={machines}
        allOrchestrators={allOrchestrators}
        actionBusy={actionBusy}
        actionError={actionError}
        onClose={() => setShowSpawnOrch(false)}
        onLaunch={launchOrchestrator}
      />
    </section>
  );
});
