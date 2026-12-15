import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AgentSession, OrchestrationEvent } from "@riftor/contracts";
import {
  ArrowDown,
  ArrowUp,
  Crown,
  FileText,
  Network,
  ShieldAlert,
} from "lucide-react";
import type { LiveDeltaStore } from "../../lib/liveDeltas.ts";
import { getOrchestrationEventVisual } from "../../lib/orchestrationEdges.ts";
import { OrchestrationNodeCard } from "./OrchestrationNodeCard.tsx";
import type { MeasuredEdge } from "./types.ts";

interface OrchestrationCanvasProps {
  engSessions: AgentSession[];
  sessionMap: ReadonlyMap<string, AgentSession>;
  childrenByParent: ReadonlyMap<string, AgentSession[]>;
  isNodeVisible: (session: AgentSession) => boolean;
  visibleOrchestratorRoots: AgentSession[];
  visibleStandaloneRoots: AgentSession[];
  allOrchestrators: AgentSession[];
  selectedSessionId: string | null;
  highlightedIds: ReadonlySet<string>;
  activeEdgeEvents: {
    byPair: ReadonlyMap<string, OrchestrationEvent>;
    activeNodeIds: ReadonlySet<string>;
  };
  liveDeltas: LiveDeltaStore;
  readOnly: boolean;
  actionBusy: boolean;
  machineName: (id: string) => string;
  onToggleSelectSession: (id: string) => void;
  onOpenSession: (id: string) => void;
  onLaunchPreset: (role: "red_teamer" | "report_maker") => void;
  onOpenSpawnModal: () => void;
  onReparent: (sessionId: string, parentSessionId: string) => void;
}

/** The path holds every coordinate, so equal paths mean nothing moved. */
function sameEdges(a: MeasuredEdge[], b: MeasuredEdge[]): boolean {
  return a.length === b.length && a.every((edge, i) => edge.key === b[i]!.key && edge.dDown === b[i]!.dDown);
}

/**
 * Graph canvas for OrchestrationMap: renders empty launch presets, recursive
 * orchestrator trees with measured animated SVG Bezier connectors, and
 * unlinked standalone sessions with reparenting selectors.
 */
export function OrchestrationCanvas({
  engSessions,
  sessionMap,
  childrenByParent,
  isNodeVisible,
  visibleOrchestratorRoots,
  visibleStandaloneRoots,
  allOrchestrators,
  selectedSessionId,
  highlightedIds,
  activeEdgeEvents,
  liveDeltas,
  readOnly,
  actionBusy,
  machineName,
  onToggleSelectSession,
  onOpenSession,
  onLaunchPreset,
  onOpenSpawnModal,
  onReparent,
}: OrchestrationCanvasProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [edges, setEdges] = useState<MeasuredEdge[]>([]);

  // Collect all visible (parentId -> childId) edges for SVG connector measurement
  const expectedEdges = useMemo(() => {
    const pairs: Array<{ parent: AgentSession; child: AgentSession }> = [];
    const visited = new Set<string>();
    const walk = (node: AgentSession) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      const kids = (childrenByParent.get(node.id) ?? []).filter((k) => isNodeVisible(k));
      for (const child of kids) {
        pairs.push({ parent: node, child });
        walk(child);
      }
    };
    for (const root of visibleOrchestratorRoots) {
      walk(root);
    }
    return pairs;
  }, [visibleOrchestratorRoots, childrenByParent, isNodeVisible]);

  // Measure node positions inside stageRef to draw exact Bezier connectors
  const measureEdges = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) {
      setEdges((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const sRect = stage.getBoundingClientRect();
    const size = { w: stage.scrollWidth, h: stage.scrollHeight };
    setStageSize((prev) => (prev.w === size.w && prev.h === size.h ? prev : size));

    const next: MeasuredEdge[] = [];
    for (const { parent, child } of expectedEdges) {
      const pEl = stage.querySelector<HTMLElement>(`[data-node-id="${parent.id}"]`);
      const cEl = stage.querySelector<HTMLElement>(`[data-node-id="${child.id}"]`);
      if (!pEl || !cEl) continue;

      const pRect = pEl.getBoundingClientRect();
      const cRect = cEl.getBoundingClientRect();
      const px = pRect.left - sRect.left + pRect.width / 2;
      const py = pRect.bottom - sRect.top;
      const cx = cRect.left - sRect.left + cRect.width / 2;
      const cy = cRect.top - sRect.top;
      const dy = Math.max(22, Math.abs(cy - py) * 0.55);

      const dDown = `M ${px} ${py} C ${px} ${py + dy}, ${cx} ${cy - dy}, ${cx} ${cy}`;
      const dUp = `M ${cx} ${cy} C ${cx} ${cy - dy}, ${px} ${py + dy}, ${px} ${py}`;

      next.push({
        key: `${parent.id}->${child.id}`,
        parentId: parent.id,
        childId: child.id,
        dDown,
        dUp,
        px,
        py,
        cx,
        cy,
        mx: (px + cx) / 2,
        my: (py + cy) / 2,
      });
    }
    setEdges((prev) => (sameEdges(prev, next) ? prev : next));
  }, [expectedEdges]);

  useLayoutEffect(() => {
    measureEdges();
    const raf = requestAnimationFrame(measureEdges);
    return () => cancelAnimationFrame(raf);
  }, [measureEdges, engSessions]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(() => measureEdges());
    ro.observe(stage);
    window.addEventListener("resize", measureEdges);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measureEdges);
    };
  }, [measureEdges]);

  function renderNode(s: AgentSession, isRoot: boolean) {
    const selected = selectedSessionId === s.id;
    const inChain = highlightedIds.has(s.id);
    const dimmed = selectedSessionId !== null && !inChain;
    return (
      <OrchestrationNodeCard
        key={s.id}
        session={s}
        isRoot={isRoot}
        machineName={machineName(s.machineId)}
        selected={selected}
        inChain={inChain}
        dimmed={dimmed}
        hasPulse={activeEdgeEvents.activeNodeIds.has(s.id)}
        liveDeltas={liveDeltas}
        kidsCount={(childrenByParent.get(s.id) ?? []).length}
        onToggleSelect={onToggleSelectSession}
        onOpenSession={onOpenSession}
      />
    );
  }

  function renderTreeCluster(node: AgentSession, depth = 0) {
    const visibleKids = (childrenByParent.get(node.id) ?? []).filter((k) =>
      isNodeVisible(k),
    );
    return (
      <div key={node.id} className="flex flex-col items-center gap-12">
        {renderNode(node, depth === 0)}
        {visibleKids.length > 0 && (
          <div className="flex flex-nowrap items-start justify-center gap-6">
            {visibleKids.map((kid) => renderTreeCluster(kid, depth + 1))}
          </div>
        )}
      </div>
    );
  }

  if (visibleOrchestratorRoots.length === 0 && visibleStandaloneRoots.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-surface/60 px-6 py-8 text-center">
        <div className="flex items-center gap-3 text-accent">
          <ShieldAlert className="h-6 w-6 text-danger" />
          <ArrowDown className="h-4 w-4 text-ink-muted" />
          <Network className="h-7 w-7 text-accent" />
          <ArrowUp className="h-4 w-4 text-ink-muted" />
          <FileText className="h-6 w-6 text-info" />
        </div>
        <h3 className="mt-3 text-sm font-bold text-ink">
          Launch Multi-Orchestrator Red Team &amp; Reporting Hierarchy
        </h3>
        <p className="mt-1 max-w-lg text-xs text-ink-muted">
          Spin up dedicated orchestrators (such as a <strong>Red Teamer</strong> driving recon/testing subagents alongside a <strong>Report Maker</strong> compiling findings &amp; evidence). Every subagent reports outputs upward automatically.
        </p>
        {!readOnly && (
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => onLaunchPreset("red_teamer")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-danger/35 bg-danger-surface px-3.5 py-2 text-xs font-semibold text-danger hover:opacity-90 disabled:opacity-50"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              Launch Red Teamer
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => onLaunchPreset("report_maker")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-info/35 bg-info-surface px-3.5 py-2 text-xs font-semibold text-info hover:opacity-90 disabled:opacity-50"
            >
              <FileText className="h-3.5 w-3.5" />
              Launch Report Maker
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={onOpenSpawnModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
            >
              <Crown className="h-3.5 w-3.5" />
              Launch Campaign Director
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {visibleOrchestratorRoots.length > 0 && (
        <div className="w-full overflow-x-auto pb-2">
          <div
            ref={stageRef}
            className="relative mx-auto flex min-w-full w-max items-start justify-center gap-10 px-4 py-3"
          >
            {/* Animated SVG Connectors & Directional Signal Overlay */}
            <svg
              width={stageSize.w || undefined}
              height={stageSize.h || undefined}
              className="pointer-events-none absolute inset-0 overflow-visible"
            >
              <defs>
                <filter id="riftor-glow" x="-50%" y="-50%" width="200%" height="200%">
                  <feGaussianBlur stdDeviation="2" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              {edges.map((edge) => {
                const child = sessionMap.get(edge.childId);
                const ev =
                  activeEdgeEvents.byPair.get(`${edge.parentId}::${edge.childId}`) ?? null;
                const isWorkingChild =
                  child?.status === "working" || child?.status === "starting";
                const isBlockedChild = child?.status === "blocked";
                const isSettledChild = child?.status === "settled";
                const isChainEdge =
                  selectedSessionId !== null &&
                  highlightedIds.has(edge.parentId) &&
                  highlightedIds.has(edge.childId);

                const badge = ev ? getOrchestrationEventVisual(ev.kind, ev.label) : null;
                const strokeColor = badge
                  ? badge.color
                  : isBlockedChild
                    ? "var(--warn)"
                    : isWorkingChild || isChainEdge
                      ? "var(--accent)"
                      : isSettledChild
                        ? "color-mix(in srgb, var(--accent) 55%, transparent)"
                        : "var(--border)";

                const dashClass =
                  badge?.direction === "up"
                    ? "riftor-edge-up"
                    : badge?.direction === "down" || isWorkingChild
                      ? "riftor-edge-down"
                      : "";

                return (
                  <g key={edge.key}>
                    {/* Soft under-track */}
                    <path
                      d={edge.dDown}
                      fill="none"
                      stroke="var(--border)"
                      strokeWidth={isChainEdge ? 2.5 : 1.5}
                      strokeOpacity={0.45}
                    />
                    {/* Active signal or status stroke */}
                    <path
                      d={edge.dDown}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={badge ? 2.5 : isWorkingChild || isChainEdge ? 2 : 1.5}
                      className={dashClass}
                    />
                    {/* Endpoint anchors */}
                    <circle cx={edge.px} cy={edge.py} r={3} fill={strokeColor} />
                    <circle cx={edge.cx} cy={edge.cy} r={3} fill={strokeColor} />

                    {/* Animated moving signal packet along curved Bezier */}
                    {badge && badge.direction === "up" && (
                      <circle r={4.5} fill={badge.color} filter="url(#riftor-glow)">
                        <animateMotion dur="1.15s" repeatCount="indefinite" path={edge.dUp} />
                      </circle>
                    )}
                    {badge && badge.direction === "down" && (
                      <circle r={4.5} fill={badge.color} filter="url(#riftor-glow)">
                        <animateMotion dur="1.15s" repeatCount="indefinite" path={edge.dDown} />
                      </circle>
                    )}
                    {!badge && isWorkingChild && (
                      <circle r={3.5} fill="var(--accent)" fillOpacity={0.85}>
                        <animateMotion dur="2.4s" repeatCount="indefinite" path={edge.dDown} />
                      </circle>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Floating HTML midpoint badges for active signals */}
            {edges.map((edge) => {
              const ev =
                activeEdgeEvents.byPair.get(`${edge.parentId}::${edge.childId}`) ?? null;
              if (!ev) return null;
              const badge = getOrchestrationEventVisual(ev.kind, ev.label);
              return (
                <div
                  key={`badge-${edge.key}`}
                  style={{ left: edge.mx, top: edge.my }}
                  className={`riftor-badge-pop pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold ${badge.pillClass}`}
                >
                  {badge.text}
                </div>
              );
            })}

            {/* Recursive Tree Clusters (side-by-side when multiple orchestrators exist) */}
            {visibleOrchestratorRoots.map((root) => renderTreeCluster(root, 0))}
          </div>
        </div>
      )}

      {/* Standalone / Unlinked Sessions with reparent option */}
      {visibleStandaloneRoots.length > 0 && (
        <div className="space-y-2 border-t border-border-soft pt-3">
          <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-ink-muted">
            <span>Standalone Sessions ({visibleStandaloneRoots.length})</span>
            <span>Assign a session to an orchestrator to place it in the reporting tree</span>
          </div>
          <div className="flex flex-wrap gap-3">
            {visibleStandaloneRoots.map((s) => (
              <div key={s.id} className="flex flex-col gap-1.5">
                {renderNode(s, false)}
                {!readOnly && allOrchestrators.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      if (e.target.value) onReparent(s.id, e.target.value);
                    }}
                    className="rounded-lg border border-border bg-surface px-2 py-1 text-[10.5px] text-ink-2"
                  >
                    <option value="">Attach to orchestrator…</option>
                    {allOrchestrators
                      .filter((o) => o.id !== s.id)
                      .map((o) => (
                        <option key={o.id} value={o.id}>
                          Report to: {o.title}
                        </option>
                      ))}
                  </select>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
