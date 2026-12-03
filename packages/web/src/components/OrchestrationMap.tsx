import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  isOrchestratorRole,
  type AgentRole,
  type AgentSession,
  type AvailableModel,
  type Engagement,
  type Machine,
  type OrchestrationEvent,
  type OrchestrationEventKind,
  type ProviderKind,
  type SessionStatus,
} from "@riftor/contracts";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Bot,
  CheckCircle2,
  Crown,
  ExternalLink,
  FileText,
  FlaskConical,
  GitBranch,
  Layers,
  Network,
  Plus,
  Radar,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  engagement: Engagement;
  machines: Machine[];
  sessions: AgentSession[];
  orchestrationEvents: OrchestrationEvent[];
  liveDeltas: Record<string, { text: string; thinking: string }>;
  readOnly?: boolean;
  onOpenSession: (sessionId: string) => void;
  onSessionCreated: (s: AgentSession) => void;
  onSessionUpdated: (s: AgentSession) => void;
}

interface MeasuredEdge {
  key: string;
  parentId: string;
  childId: string;
  dDown: string;
  dUp: string;
  px: number;
  py: number;
  cx: number;
  cy: number;
  mx: number;
  my: number;
}

interface RoleVisualMeta {
  label: string;
  short: string;
  icon: typeof Crown;
  accentCss: string;
  badgeClass: string;
  topStripClass: string;
}

const ROLE_META: Record<AgentRole, RoleVisualMeta> = {
  orchestrator: {
    label: "Campaign Director",
    short: "ORCHESTRATOR",
    icon: Crown,
    accentCss: "var(--accent)",
    badgeClass: "border-accent/35 bg-accent-surface text-accent-ink",
    topStripClass: "bg-accent",
  },
  red_teamer: {
    label: "Red Teamer",
    short: "RED TEAMER",
    icon: ShieldAlert,
    accentCss: "var(--danger)",
    badgeClass: "border-danger/35 bg-danger-surface text-danger",
    topStripClass: "bg-danger",
  },
  report_maker: {
    label: "Report Maker",
    short: "REPORT MAKER",
    icon: FileText,
    accentCss: "var(--info)",
    badgeClass: "border-info/35 bg-info-surface text-info",
    topStripClass: "bg-info",
  },
  planner: {
    label: "Planner",
    short: "PLANNER",
    icon: GitBranch,
    accentCss: "var(--accent)",
    badgeClass: "border-accent/30 bg-accent-surface text-accent-ink",
    topStripClass: "bg-accent/80",
  },
  operator: {
    label: "Operator",
    short: "OPERATOR",
    icon: Terminal,
    accentCss: "var(--accent)",
    badgeClass: "border-border-soft bg-canvas text-ink-2",
    topStripClass: "bg-ink-2",
  },
  recon: {
    label: "Recon Worker",
    short: "RECON",
    icon: Radar,
    accentCss: "var(--info)",
    badgeClass: "border-info/30 bg-info-surface text-info",
    topStripClass: "bg-info",
  },
  tester: {
    label: "Endpoint Tester",
    short: "TESTER",
    icon: FlaskConical,
    accentCss: "var(--warn)",
    badgeClass: "border-warn/30 bg-warn-surface text-warn",
    topStripClass: "bg-warn",
  },
  analyst: {
    label: "Analyst",
    short: "ANALYST",
    icon: FileText,
    accentCss: "var(--accent)",
    badgeClass: "border-accent/30 bg-accent-surface text-accent-ink",
    topStripClass: "bg-accent",
  },
};

const STATUS_STYLE: Record<
  SessionStatus,
  { label: string; pill: string; dot: string }
> = {
  starting: {
    label: "starting",
    pill: "bg-info-surface text-info border-info/30",
    dot: "bg-info animate-pulse",
  },
  idle: {
    label: "idle",
    pill: "bg-surface-hover text-ink-2 border-border",
    dot: "bg-accent",
  },
  working: {
    label: "working",
    pill: "bg-accent-surface text-accent-ink border-accent/35",
    dot: "bg-warn animate-pulse",
  },
  blocked: {
    label: "approval",
    pill: "bg-warn-surface text-warn border-warn/40",
    dot: "bg-warn animate-ping",
  },
  stopped: {
    label: "stopped",
    pill: "bg-canvas text-ink-muted border-border-soft",
    dot: "bg-ink-muted/45",
  },
  settled: {
    label: "settled",
    pill: "bg-accent-surface text-accent-ink border-accent/35",
    dot: "bg-accent",
  },
  archived: {
    label: "archived",
    pill: "bg-canvas text-ink-muted border-border-soft",
    dot: "bg-ink-muted/35",
  },
  error: {
    label: "error",
    pill: "bg-danger-surface text-danger border-danger/35",
    dot: "bg-danger",
  },
};

const ACTIVE_PULSE_WINDOW_MS = 6500;

function eventBadgeInfo(kind: OrchestrationEventKind): {
  text: string;
  direction: "up" | "down" | "static";
  color: string;
  pillClass: string;
} {
  switch (kind) {
    case "report_up":
      return {
        text: "↑ Output reported",
        direction: "up",
        color: "var(--accent)",
        pillClass: "border-accent/45 bg-surface text-accent-ink shadow-sm",
      };
    case "read_output":
      return {
        text: "↑ Reading output",
        direction: "up",
        color: "var(--info)",
        pillClass: "border-info/45 bg-surface text-info shadow-sm",
      };
    case "guide":
      return {
        text: "↓ Guiding",
        direction: "down",
        color: "var(--warn)",
        pillClass: "border-warn/45 bg-surface text-warn shadow-sm",
      };
    case "delegate":
      return {
        text: "↓ Delegated",
        direction: "down",
        color: "var(--accent)",
        pillClass: "border-accent/45 bg-surface text-accent-ink shadow-sm",
      };
    case "settled":
      return {
        text: "✓ Settled",
        direction: "static",
        color: "var(--accent)",
        pillClass: "border-accent/45 bg-accent-surface text-accent-ink shadow-sm",
      };
    case "archived":
      return {
        text: "▣ Archived",
        direction: "static",
        color: "var(--ink-muted)",
        pillClass: "border-border bg-canvas text-ink-muted shadow-sm",
      };
  }
}

export function OrchestrationMap({
  engagement,
  machines,
  sessions,
  orchestrationEvents,
  liveDeltas,
  readOnly = false,
  onOpenSession,
  onSessionCreated,
  onSessionUpdated,
}: Props) {
  const [rootFilter, setRootFilter] = useState<string>("all");
  const [showSettled, setShowSettled] = useState<boolean>(true);
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // Spawn Orchestrator Modal
  const [showSpawnOrch, setShowSpawnOrch] = useState(false);
  const [orchRole, setOrchRole] = useState<"orchestrator" | "red_teamer" | "report_maker" | "planner">("red_teamer");
  const [orchTitle, setOrchTitle] = useState("");
  const [orchGoal, setOrchGoal] = useState("");
  const [orchParentId, setOrchParentId] = useState("");
  const [orchMachineId, setOrchMachineId] = useState(machines[0]?.id ?? "mch_local");
  const [orchProvider, setOrchProvider] = useState<ProviderKind>("omp");
  const [orchModel, setOrchModel] = useState("");
  const [machineModels, setMachineModels] = useState<AvailableModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  // Selected Node Command Bar
  const [guideText, setGuideText] = useState("");
  const [showChildForm, setShowChildForm] = useState(false);
  const [childRole, setChildRole] = useState<AgentRole>("recon");
  const [childTitle, setChildTitle] = useState("");
  const [childTask, setChildTask] = useState("");
  const [childMachineId, setChildMachineId] = useState(machines[0]?.id ?? "mch_local");
  const [settleSummary, setSettleSummary] = useState("");
  const [showSettleInput, setShowSettleInput] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [edges, setEdges] = useState<MeasuredEdge[]>([]);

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
    if (machines.length > 0 && !machines.some((m) => m.id === orchMachineId)) {
      setOrchMachineId(machines[0]!.id);
      setChildMachineId(machines[0]!.id);
    }
  }, [machines, orchMachineId]);

  useEffect(() => {
    setSelectedSessionId(null);
    setRootFilter("all");
  }, [engagement.id]);

  // Keep 1s pulse timer running only while an orchestration event is in the active animation window
  const hasRecentPulse = useMemo(
    () =>
      orchestrationEvents.some(
        (ev) => nowTick - Date.parse(ev.createdAt) < ACTIVE_PULSE_WINDOW_MS,
      ),
    [orchestrationEvents, nowTick],
  );

  useEffect(() => {
    setNowTick(Date.now());
  }, [orchestrationEvents.length]);

  useEffect(() => {
    if (!hasRecentPulse) return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasRecentPulse]);

  useEffect(() => {
    if (!showSpawnOrch || !orchMachineId || orchProvider === "acp") {
      setMachineModels([]);
      return;
    }
    setLoadingModels(true);
    void apiFetch<{ models: AvailableModel[] }>(
      `/api/machines/${orchMachineId}/models?provider=${orchProvider}`,
    )
      .then((res) => setMachineModels(res.models))
      .catch(() => setMachineModels([]))
      .finally(() => setLoadingModels(false));
  }, [showSpawnOrch, orchMachineId, orchProvider]);

  // Children grouped by valid parent inside same engagement
  const childrenByParent = useMemo(() => {
    const map = new Map<string, AgentSession[]>();
    const rankStatus = (s: SessionStatus) =>
      s === "working" || s === "starting" || s === "blocked"
        ? 0
        : s === "idle" || s === "error"
          ? 1
          : s === "stopped"
            ? 2
            : s === "settled"
              ? 3
              : 4;
    for (const s of engSessions) {
      if (!s.parentSessionId || !sessionMap.has(s.parentSessionId)) continue;
      const arr = map.get(s.parentSessionId) ?? [];
      arr.push(s);
      map.set(s.parentSessionId, arr);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => rankStatus(a.status) - rankStatus(b.status) || a.createdAt.localeCompare(b.createdAt));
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
      setEdges([]);
      return;
    }
    const sRect = stage.getBoundingClientRect();
    setStageSize({ w: stage.scrollWidth, h: stage.scrollHeight });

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
    setEdges(next);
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
    for (let i = orchestrationEvents.length - 1; i >= 0; i--) {
      const ev = orchestrationEvents[i]!;
      const age = nowTick - Date.parse(ev.createdAt);
      if (age > ACTIVE_PULSE_WINDOW_MS) continue;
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
  }, [orchestrationEvents, nowTick]);

  // Stats
  const stats = useMemo(() => {
    const orchCount = engSessions.filter((s) => isOrchestratorRole(s.role)).length;
    const workingCount = engSessions.filter((s) => s.status === "working" || s.status === "starting").length;
    const settledCount = engSessions.filter((s) => s.status === "settled").length;
    const archivedCount = engSessions.filter((s) => s.status === "archived").length;
    return { orchCount, workingCount, settledCount, archivedCount };
  }, [engSessions]);

  const selectedSession = selectedSessionId ? sessionMap.get(selectedSessionId) ?? null : null;
  const allOrchestrators = engSessions.filter(
    (s) => isOrchestratorRole(s.role) && s.status !== "archived",
  );

  // Quick launcher actions
  async function launchOrchestrator(preset?: {
    role: "orchestrator" | "red_teamer" | "report_maker" | "planner";
    title?: string;
    goal?: string;
  }) {
    const role = preset?.role ?? orchRole;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ goalId: string; session: AgentSession }>(
        `/api/engagements/${engagement.id}/orchestrators`,
        {
          method: "POST",
          body: JSON.stringify({
            role,
            title: (preset?.title ?? orchTitle).trim() || undefined,
            goal: (preset?.goal ?? orchGoal).trim() || undefined,
            parentSessionId: !preset && orchParentId ? orchParentId : undefined,
            machineId: orchMachineId || undefined,
            provider: orchProvider,
            model: orchModel.trim() || undefined,
          }),
        },
      );
      onSessionCreated(res.session);
      setSelectedSessionId(res.session.id);
      setShowSpawnOrch(false);
      setOrchTitle("");
      setOrchGoal("");
      setOrchParentId("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function spawnSubagent(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedSession || !childTask.trim()) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          engagementId: engagement.id,
          parentSessionId: selectedSession.id,
          machineId: childMachineId,
          provider: selectedSession.provider === "acp" ? "omp" : selectedSession.provider,
          role: childRole,
          title: childTitle.trim() || `${childRole}: ${engagement.scope.target}`,
          initialPrompt: childTask.trim(),
        }),
      });
      onSessionCreated(res.session);
      setShowChildForm(false);
      setChildTitle("");
      setChildTask("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleGuideSelected(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedSession || !guideText.trim()) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await apiFetch(`/api/sessions/${selectedSession.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({
          message: guideText.trim(),
          steer: selectedSession.status === "working",
          asGuide: true,
        }),
      });
      setGuideText("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSettle(session: AgentSession, summary?: string) {
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${session.id}/settle`, {
        method: "POST",
        body: JSON.stringify({ summary: summary?.trim() || undefined }),
      });
      onSessionUpdated(res.session);
      setShowSettleInput(false);
      setSettleSummary("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleArchive(session: AgentSession) {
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

  function renderNodeCard(s: AgentSession, isRoot = false) {
    const meta = ROLE_META[s.role] ?? ROLE_META.operator;
    const Icon = meta.icon;
    const statusInfo = STATUS_STYLE[s.status] ?? STATUS_STYLE.idle;
    const selected = selectedSessionId === s.id;
    const inChain = highlightedIds.has(s.id);
    const dimmed = selectedSessionId !== null && !inChain;
    const isWorking = s.status === "working" || s.status === "starting";
    const isArchivingDim = s.status === "archived";
    const hasPulse = activeEdgeEvents.activeNodeIds.has(s.id);
    const liveDelta = liveDeltas[s.id];
    const deltaPreview = liveDelta?.text?.trim().slice(-90);
    const kidsCount = (childrenByParent.get(s.id) ?? []).length;

    return (
      <div
        key={s.id}
        data-node-id={s.id}
        role="button"
        tabIndex={0}
        onClick={() => {
          setSelectedSessionId((cur) => (cur === s.id ? null : s.id));
          setShowChildForm(false);
          setShowSettleInput(false);
          setActionError(null);
        }}
        onDoubleClick={() => onOpenSession(s.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setSelectedSessionId(s.id);
          }
        }}
        className={`group relative flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-xl border bg-surface text-left transition-all ${
          isRoot ? "w-64 sm:w-72" : "w-56 sm:w-60"
        } ${
          selected
            ? "border-accent ring-2 ring-accent/25 shadow-md"
            : inChain
              ? "border-accent/60 shadow-sm"
              : "border-border shadow-xs hover:border-accent/40 hover:bg-surface-raised"
        } ${dimmed || isArchivingDim ? "opacity-60 hover:opacity-100" : ""} ${
          hasPulse ? "riftor-pulse-node" : ""
        }`}
      >
        {/* Top role accent strip */}
        <div className={`h-1 w-full ${meta.topStripClass}`} />

        <div className="min-w-0 space-y-2 p-3">
          {/* Header row: Role + Status */}
          <div className="flex items-center justify-between gap-1.5">
            <span
              className={`inline-flex max-w-[62%] items-center gap-1 truncate rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-bold tracking-wide ${meta.badgeClass}`}
            >
              <Icon className="h-3 w-3 shrink-0" />
              <span className="truncate">{meta.short}</span>
            </span>

            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold uppercase ${statusInfo.pill}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${statusInfo.dot}`} />
              {statusInfo.label}
            </span>
          </div>

          {/* Title + Host */}
          <div className="min-w-0">
            <div className="truncate text-xs font-bold text-ink" title={s.title}>
              {s.title}
            </div>
            <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-ink-muted">
              <span className="truncate">
                {machineName(s.machineId)} · {s.provider}
              </span>
              {kidsCount > 0 && (
                <span className="shrink-0 rounded bg-canvas px-1.5 py-0.5 text-[9.5px] text-ink-2 border border-border-soft">
                  {kidsCount} sub
                </span>
              )}
            </div>
          </div>

          {/* Live activity / delta or summary */}
          {deltaPreview ? (
            <div className="rounded-md border border-accent/25 bg-accent-surface/40 px-2 py-1 font-mono text-[10px] text-ink-2 line-clamp-2">
              {deltaPreview}
            </div>
          ) : s.lastActivity ? (
            <div className="flex items-center gap-1.5 rounded-md border border-border-soft bg-canvas px-2 py-1 text-[10.5px] text-ink-2">
              <Sparkles className="h-3 w-3 shrink-0 text-accent" />
              <span className="truncate">{s.lastActivity}</span>
            </div>
          ) : null}

          {s.summary && !deltaPreview && (
            <p className="line-clamp-2 text-[10.5px] leading-snug text-ink-muted">
              {s.summary}
            </p>
          )}
        </div>

        {/* Footer quick-open */}
        <div className="flex items-center justify-between border-t border-border-soft bg-canvas/70 px-3 py-1.5 text-[10px] text-ink-muted">
          <span className="font-mono">{s.id}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenSession(s.id);
            }}
            className="inline-flex items-center gap-1 font-semibold text-accent hover:underline"
          >
            Transcript <ExternalLink className="h-2.5 w-2.5" />
          </button>
        </div>

        {/* Animated bottom progress bar when actively running */}
        {isWorking && (
          <div className="h-0.5 w-full overflow-hidden bg-surface-hover">
            <div className="riftor-activity-sweep h-full w-1/3 rounded-full bg-accent" />
          </div>
        )}
      </div>
    );
  }

  function renderTreeCluster(node: AgentSession, depth = 0) {
    const visibleKids = (childrenByParent.get(node.id) ?? []).filter((k) =>
      isNodeVisible(k),
    );
    return (
      <div
        key={node.id}
        className="flex flex-col items-center gap-12"
      >
        {renderNodeCard(node, depth === 0)}
        {visibleKids.length > 0 && (
          <div className="flex flex-nowrap items-start justify-center gap-6">
            {visibleKids.map((kid) => renderTreeCluster(kid, depth + 1))}
          </div>
        )}
      </div>
    );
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
                <span className="h-1.5 w-1.5 rounded-full bg-warn animate-pulse" />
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
          <span className="mr-1 flex items-center gap-1 font-semibold uppercase tracking-wider text-ink-muted text-[10px]">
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
                    ? "bg-accent text-accent-fg font-semibold"
                    : "border border-border bg-surface text-ink-2 hover:bg-surface-hover"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${STATUS_STYLE[root.status].dot}`} />
                <span className="max-w-36 truncate">{root.title}</span>
                <span className="opacity-70 font-mono text-[9.5px]">({meta.short})</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Main Graph Canvas */}
      <div className="bg-canvas/45 p-4">
        {visibleOrchestratorRoots.length === 0 && visibleStandaloneRoots.length === 0 ? (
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
                  onClick={() => void launchOrchestrator({ role: "red_teamer" })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-danger/35 bg-danger-surface px-3.5 py-2 text-xs font-semibold text-danger hover:opacity-90 disabled:opacity-50"
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  Launch Red Teamer
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void launchOrchestrator({ role: "report_maker" })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-info/35 bg-info-surface px-3.5 py-2 text-xs font-semibold text-info hover:opacity-90 disabled:opacity-50"
                >
                  <FileText className="h-3.5 w-3.5" />
                  Launch Report Maker
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => setShowSpawnOrch(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
                >
                  <Crown className="h-3.5 w-3.5" />
                  Launch Campaign Director
                </button>
              </div>
            )}
          </div>
        ) : (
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

                      const badge = ev ? eventBadgeInfo(ev.kind) : null;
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
                            <circle
                              r={4.5}
                              fill={badge.color}
                              filter="url(#riftor-glow)"
                            >
                              <animateMotion dur="1.15s" repeatCount="indefinite" path={edge.dUp} />
                            </circle>
                          )}
                          {badge && badge.direction === "down" && (
                            <circle
                              r={4.5}
                              fill={badge.color}
                              filter="url(#riftor-glow)"
                            >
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
                    const badge = eventBadgeInfo(ev.kind);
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
                      {renderNodeCard(s, false)}
                      {!readOnly && allOrchestrators.length > 0 && (
                        <select
                          value=""
                          onChange={(e) => {
                            if (e.target.value) void handleReparent(s.id, e.target.value);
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
        )}

        {/* Selected Node Supervision & Lifecycle Command Bar */}
        {selectedSession && (
          <div className="mt-4 min-w-0 rounded-xl border border-accent/35 bg-surface p-3.5 shadow-sm space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Bot className="h-4 w-4 shrink-0 text-accent" />
                  <span className="truncate text-xs font-bold text-ink">
                    {selectedSession.title}
                  </span>
                  <span className="rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                    {selectedSession.role}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${STATUS_STYLE[selectedSession.status].pill}`}
                  >
                    {selectedSession.status}
                  </span>
                  {selectedSession.parentSessionId && sessionMap.has(selectedSession.parentSessionId) && (
                    <span className="text-[11px] text-ink-muted">
                      Reports to{" "}
                      <button
                        type="button"
                        onClick={() => setSelectedSessionId(selectedSession.parentSessionId!)}
                        className="font-semibold text-accent hover:underline"
                      >
                        {sessionMap.get(selectedSession.parentSessionId)!.title}
                      </button>
                    </span>
                  )}
                </div>
                {selectedSession.summary && (
                  <p className="mt-1 text-xs text-ink-2 break-words">{selectedSession.summary}</p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenSession(selectedSession.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-semibold text-ink hover:bg-surface-hover"
                >
                  <ExternalLink className="h-3 w-3" />
                  Transcript
                </button>

                {!readOnly && isOrchestratorRole(selectedSession.role) && selectedSession.status !== "archived" && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowChildForm((v) => !v);
                      setShowSettleInput(false);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-90"
                  >
                    <Plus className="h-3 w-3" />
                    Subagent
                  </button>
                )}

                {!readOnly &&
                  (selectedSession.status === "stopped" ||
                    selectedSession.status === "error" ||
                    selectedSession.status === "settled" ||
                    selectedSession.status === "archived") && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleResume(selectedSession)}
                      className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-90"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Resume
                    </button>
                  )}

                {!readOnly &&
                  selectedSession.status !== "stopped" &&
                  selectedSession.status !== "settled" &&
                  selectedSession.status !== "archived" && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleStop(selectedSession)}
                      className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink-2 hover:bg-surface-hover"
                    >
                      <Square className="h-3 w-3" />
                      Stop
                    </button>
                  )}

                {!readOnly && selectedSession.status !== "settled" && selectedSession.status !== "archived" && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => {
                      setShowSettleInput((v) => !v);
                      setShowChildForm(false);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-90"
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    Settle
                  </button>
                )}

                {!readOnly && selectedSession.status !== "archived" && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleArchive(selectedSession)}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-surface-hover hover:text-ink"
                  >
                    <Archive className="h-3 w-3" />
                    Archive
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setSelectedSessionId(null)}
                  className="rounded-lg p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
                  title="Close panel"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {actionError && (
              <div className="rounded-lg border border-danger/35 bg-danger-surface px-3 py-1.5 text-xs text-danger">
                {actionError}
              </div>
            )}

            {/* Guide / Steer form */}
            {!readOnly &&
              selectedSession.status !== "settled" &&
              selectedSession.status !== "archived" && (
                <form onSubmit={handleGuideSelected} className="flex min-w-0 gap-2">
                  <input
                    value={guideText}
                    onChange={(e) => setGuideText(e.target.value)}
                    placeholder={
                      selectedSession.status === "working"
                        ? `Steer ${selectedSession.title} mid-turn...`
                        : selectedSession.status === "stopped"
                          ? `Wake & guide ${selectedSession.title}...`
                          : `Guide ${selectedSession.title} next task...`
                    }
                    className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-3 py-1.5 text-xs text-ink outline-none focus:border-accent"
                  />
                  <button
                    type="submit"
                    disabled={actionBusy || !guideText.trim()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                  >
                    <Send className="h-3 w-3" />
                    {selectedSession.status === "working" ? "Steer" : "Guide"}
                  </button>
                </form>
              )}

            {/* Inline Settle confirmation */}
            {!readOnly && showSettleInput && (
              <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent-surface/50 p-2.5">
                <input
                  value={settleSummary}
                  onChange={(e) => setSettleSummary(e.target.value)}
                  placeholder="Optional completion summary (e.g. Verified 2 findings and compiled PoC)..."
                  className="min-w-48 flex-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none"
                />
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleSettle(selectedSession, settleSummary)}
                  className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                >
                  Confirm Settle
                </button>
              </div>
            )}

            {/* Inline Spawn Child Subagent form */}
            {!readOnly && showChildForm && (
              <form
                onSubmit={spawnSubagent}
                className="grid gap-2 rounded-lg border border-border bg-canvas p-3 sm:grid-cols-12"
              >
                <div className="sm:col-span-3">
                  <select
                    value={childRole}
                    onChange={(e) => setChildRole(e.target.value as AgentRole)}
                    className="w-full rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-ink"
                  >
                    <option value="recon">recon worker</option>
                    <option value="tester">tester worker</option>
                    <option value="analyst">analyst worker</option>
                    <option value="red_teamer">red_teamer lead</option>
                    <option value="report_maker">report_maker lead</option>
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <select
                    value={childMachineId}
                    onChange={(e) => setChildMachineId(e.target.value)}
                    className="w-full rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-ink"
                  >
                    {machines.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.status})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-6">
                  <input
                    value={childTitle}
                    onChange={(e) => setChildTitle(e.target.value)}
                    placeholder="Title (e.g. Subdomain & API Recon)"
                    className="w-full rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-ink"
                  />
                </div>
                <div className="flex min-w-0 gap-2 sm:col-span-12">
                  <input
                    required
                    value={childTask}
                    onChange={(e) => setChildTask(e.target.value)}
                    placeholder="Clear subagent assignment prompt..."
                    className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-ink"
                  />
                  <button
                    type="submit"
                    disabled={actionBusy}
                    className="shrink-0 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                  >
                    Delegate Subagent
                  </button>
                </div>
              </form>
            )}
          </div>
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
              const toName = ev.toSessionId ? (sessionMap.get(ev.toSessionId)?.title ?? ev.toSessionId) : "";
              const badge = eventBadgeInfo(ev.kind);
              return (
                <div
                  key={ev.id}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border-soft bg-surface px-2.5 py-1.5 text-[11px]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold border ${badge.pillClass}`}>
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

      {/* Spawn Orchestrator Modal */}
      {showSpawnOrch && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="w-full max-w-xl space-y-4 rounded-2xl border border-border bg-surface p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Network className="h-4 w-4 text-accent" />
                <h3 className="text-sm font-bold text-ink">Spawn Orchestrator Lead</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowSpawnOrch(false)}
                className="rounded p-1 text-ink-muted hover:bg-surface-hover"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              {(
                [
                  {
                    role: "red_teamer" as const,
                    title: "Red Teamer",
                    desc: "Spawns recon & tester subagents, chases active leads, captures verified PoCs.",
                  },
                  {
                    role: "report_maker" as const,
                    title: "Report Maker",
                    desc: "Spawns analyst subagents to audit evidence chains, deduplicate & compile reports.",
                  },
                  {
                    role: "orchestrator" as const,
                    title: "Campaign Director",
                    desc: "Top-level supervisor guiding multiple orchestrators (Red Teamer + Report Maker).",
                  },
                  {
                    role: "planner" as const,
                    title: "Autonomous Planner",
                    desc: "Builds Exploration Graph intents and coordinates parallel workers toward a goal.",
                  },
                ] as const
              ).map((card) => {
                const meta = ROLE_META[card.role];
                const Icon = meta.icon;
                const active = orchRole === card.role;
                return (
                  <button
                    key={card.role}
                    type="button"
                    onClick={() => setOrchRole(card.role)}
                    className={`rounded-xl border p-3 text-left transition ${
                      active
                        ? "border-accent bg-accent-surface/65 ring-1 ring-accent"
                        : "border-border bg-canvas hover:bg-surface-hover"
                    }`}
                  >
                    <div className="flex items-center gap-2 text-xs font-bold text-ink">
                      <Icon className="h-4 w-4 text-accent" />
                      {card.title}
                    </div>
                    <p className="mt-1 text-[11px] leading-snug text-ink-muted">{card.desc}</p>
                  </button>
                );
              })}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-xs font-medium text-ink-2">
                Title (optional)
                <input
                  value={orchTitle}
                  onChange={(e) => setOrchTitle(e.target.value)}
                  placeholder={`${ROLE_META[orchRole].label}: ${engagement.scope.target}`}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink"
                />
              </label>

              <label className="block text-xs font-medium text-ink-2">
                Reports To (optional parent orchestrator)
                <select
                  value={orchParentId}
                  onChange={(e) => setOrchParentId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink"
                >
                  <option value="">Top-level Root Orchestrator</option>
                  {allOrchestrators.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.title} ({o.role})
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block text-xs font-medium text-ink-2">
                Node
                <select
                  value={orchMachineId}
                  onChange={(e) => setOrchMachineId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink"
                >
                  {machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.status})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Provider
                <select
                  value={orchProvider}
                  onChange={(e) => {
                    setOrchProvider(e.target.value as ProviderKind);
                    setOrchModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink"
                >
                  <option value="omp">omp (RPC)</option>
                  <option value="pi">pi (RPC)</option>
                  <option value="acp">acp</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Model {loadingModels ? "(…)" : ""}
                {machineModels.length > 0 ? (
                  <select
                    value={orchModel}
                    onChange={(e) => setOrchModel(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-xs text-ink"
                  >
                    <option value="">Provider default</option>
                    {machineModels.map((m) => {
                      const slug = `${m.provider}/${m.id}`;
                      return (
                        <option key={slug} value={slug}>
                          {slug}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <input
                    value={orchModel}
                    onChange={(e) => setOrchModel(e.target.value)}
                    placeholder="Provider default"
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-xs text-ink"
                  />
                )}
              </label>
            </div>

            <label className="block text-xs font-medium text-ink-2">
              Mission Objective (optional)
              <textarea
                rows={3}
                value={orchGoal}
                onChange={(e) => setOrchGoal(e.target.value)}
                placeholder="Describe focus areas, targets, or deliverables for this orchestrator..."
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>

            {actionError && (
              <div className="rounded-lg border border-danger/35 bg-danger-surface px-3 py-2 text-xs text-danger">
                {actionError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowSpawnOrch(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void launchOrchestrator()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                <Zap className="h-3.5 w-3.5" />
                {actionBusy ? "Launching..." : `Launch ${ROLE_META[orchRole].label}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
