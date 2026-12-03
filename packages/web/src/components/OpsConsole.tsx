import { useEffect, useMemo, useRef, useState } from "react";
import {
  isMeaninglessAssistantFiller,
  isOrchestratorRole,
  type AgentRole,
  type AgentSession,
  type AvailableModel,
  type Engagement,
  type Machine,
  type ProviderKind,
  type SessionMessage,
} from "@riftor/contracts";
import {
  AlertOctagon,
  Archive,
  ArrowDown,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  KeyRound,
  OctagonX,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send,
  Server,
  Sparkles,
  Square,
  Terminal,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { apiFetch } from "../api.ts";
import { formatSessionStatusLabel } from "../lib/attentionQueue.ts";
import {
  countTranscriptItems,
  filterTranscriptEntries,
  groupTranscriptMessages,
  type TranscriptFilter,
} from "../lib/transcriptGrouping.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { useModalFocus } from "../lib/useModalFocus.ts";

interface Props {
  engagement: Engagement;
  machines: Machine[];
  sessions: AgentSession[];
  activeSessionId: string | null;
  messages: SessionMessage[];
  liveDeltas: Record<string, { text: string; thinking: string }>;
  readOnly?: boolean;
  initialSessionFilter?: "all" | "attention" | "working";
  onSelectSession: (id: string) => void;
  onSessionCreated: (s: AgentSession) => void;
  onSessionUpdated?: (s: AgentSession) => void;
  onOpenMachine?: (machineId: string) => void;
}

const STATUS_DOT: Record<AgentSession["status"], string> = {
  starting: "bg-info animate-pulse",
  idle: "bg-accent",
  working: "bg-warn animate-pulse",
  blocked: "bg-warn animate-ping",
  stopped: "bg-ink-muted/40",
  settled: "bg-accent",
  archived: "bg-ink-muted/30",
  error: "bg-danger",
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function OpsConsole({
  engagement,
  machines,
  sessions,
  activeSessionId,
  messages,
  liveDeltas,
  readOnly = false,
  initialSessionFilter,
  onSelectSession,
  onSessionCreated,
  onSessionUpdated,
  onOpenMachine,
}: Props) {
  const [promptInput, setPromptInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showNewSession, setShowNewSession] = useState(false);
  const [showScanModal, setShowScanModal] = useState(false);
  const newSessionRef = useRef<HTMLFormElement>(null);
  const scanModalRef = useRef<HTMLFormElement>(null);
  useModalFocus(showNewSession, newSessionRef);
  useModalFocus(showScanModal, scanModalRef);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [transcriptFilter, setTranscriptFilter] = useState<TranscriptFilter>("all");
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [hasNewOutput, setHasNewOutput] = useState(false);
  const [showArchivedDrawer, setShowArchivedDrawer] = useState(false);
  const [sessionFilter, setSessionFilter] = useState<"all" | "attention" | "working">(
    initialSessionFilter ?? "all",
  );

  const [machineModels, setMachineModels] = useState<AvailableModel[]>([]);
  const [sessionModels, setSessionModels] = useState<AvailableModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  const [newRole, setNewRole] = useState<AgentRole>("operator");
  const [newParentSessionId, setNewParentSessionId] = useState("");
  const [newProvider, setNewProvider] = useState<ProviderKind>("omp");
  const [newMachineId, setNewMachineId] = useState<string>(machines[0]?.id ?? "mch_local");
  const [newModel, setNewModel] = useState("");
  const [newThinking, setNewThinking] = useState("");
  const [newInitialPrompt, setNewInitialPrompt] = useState("");

  const [scanTarget, setScanTarget] = useState(engagement.scope.target);
  const [scanType, setScanType] = useState<"quick" | "baseline" | "full">("baseline");
  const [autonomousGoal, setAutonomousGoal] = useState("");
  const [autonomousMode, setAutonomousMode] = useState(false);

  const feedContainerRef = useRef<HTMLDivElement>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);
  const modelSelectRef = useRef<HTMLSelectElement>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const prevOutputSigRef = useRef<string>("");

  const engSessions = sessions.filter((s) => s.engagementId === engagement.id);
  const activeSession = engSessions.find((s) => s.id === activeSessionId) ?? engSessions[0] ?? null;
  const activeDelta = activeSession ? liveDeltas[activeSession.id] : undefined;
  const visibleDeltaText =
    activeDelta?.text && !isMeaninglessAssistantFiller(activeDelta.text) ? activeDelta.text : "";

  const groupedEntries = useMemo(() => groupTranscriptMessages(messages), [messages]);
  const filteredEntries = useMemo(
    () =>
      filterTranscriptEntries(groupedEntries, {
        query: transcriptQuery,
        filter: transcriptFilter,
      }),
    [groupedEntries, transcriptQuery, transcriptFilter],
  );
  const totalTranscriptItems = useMemo(() => countTranscriptItems(groupedEntries), [groupedEntries]);
  const matchedTranscriptItems = useMemo(() => countTranscriptItems(filteredEntries), [filteredEntries]);
  const hasActiveTranscriptFilter = Boolean(transcriptQuery.trim()) || transcriptFilter !== "all";
  const outputSignature = `${messages.length}:${messages[messages.length - 1]?.id ?? ""}:${visibleDeltaText.length}:${activeDelta?.thinking.length ?? 0}`;

  useEffect(() => {
    setScanTarget(engagement.scope.target);
  }, [engagement.id, engagement.scope.target]);

  useEffect(() => {
    if (initialSessionFilter) {
      setSessionFilter(initialSessionFilter);
    }
  }, [initialSessionFilter]);

  useEffect(() => {
    if (!showNewSession && !showScanModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowNewSession(false);
        setShowScanModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showNewSession, showScanModal]);

  useEffect(() => {
    if (machines.length > 0 && !machines.some((m) => m.id === newMachineId)) {
      setNewMachineId(machines[0]!.id);
    }
  }, [machines, newMachineId]);

  useEffect(() => {
    const currentId = activeSession?.id ?? null;
    if (prevSessionIdRef.current !== currentId) {
      prevSessionIdRef.current = currentId;
      prevOutputSigRef.current = outputSignature;
      setTranscriptQuery("");
      setTranscriptFilter("all");
      setExpandedGroups({});
      setExpandedTools({});
      setIsNearBottom(true);
      setHasNewOutput(false);
      requestAnimationFrame(() => {
        feedEndRef.current?.scrollIntoView({ behavior: "auto" });
      });
      return;
    }

    if (outputSignature === prevOutputSigRef.current) return;
    prevOutputSigRef.current = outputSignature;

    if (isNearBottom && !transcriptQuery.trim() && transcriptFilter === "all") {
      setHasNewOutput(false);
      feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
    } else if (!isNearBottom) {
      setHasNewOutput(true);
    }
  }, [activeSession?.id, outputSignature, isNearBottom, transcriptQuery, transcriptFilter]);

  function handleFeedScroll() {
    const el = feedContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distanceFromBottom <= 80;
    setIsNearBottom(near);
    if (near) {
      setHasNewOutput(false);
    }
  }

  function handleJumpToLatest() {
    setTranscriptQuery("");
    setTranscriptFilter("all");
    setHasNewOutput(false);
    setIsNearBottom(true);
    requestAnimationFrame(() => {
      feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
    });
  }

  useEffect(() => {
    if (!showNewSession && !showScanModal) return;
    if (!newMachineId || newProvider === "acp") {
      setMachineModels([]);
      return;
    }
    setLoadingModels(true);
    void apiFetch<{ models: AvailableModel[] }>(
      `/api/machines/${newMachineId}/models?provider=${newProvider}`,
    )
      .then((res) => setMachineModels(res.models))
      .catch(() => setMachineModels([]))
      .finally(() => setLoadingModels(false));
  }, [showNewSession, showScanModal, newMachineId, newProvider]);

  useEffect(() => {
    if (
      !activeSession ||
      activeSession.status === "stopped" ||
      activeSession.status === "settled" ||
      activeSession.status === "archived" ||
      activeSession.provider === "acp"
    ) {
      setSessionModels([]);
      return;
    }
    void apiFetch<{ models: AvailableModel[] }>(`/api/sessions/${activeSession.id}/models`)
      .then((res) => setSessionModels(res.models))
      .catch(() => setSessionModels([]));
  }, [activeSession?.id, activeSession?.status]);

  async function handleSendPrompt(steer = false) {
    if (!activeSession || !promptInput.trim() || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ message: promptInput.trim(), steer }),
      });
      setPromptInput("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleResume() {
    if (!activeSession || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/resume`, { method: "POST" });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleSwitchModel(slug: string) {
    if (!activeSession || !slug || readOnly) return;
    const idx = slug.indexOf("/");
    if (idx <= 0) return;
    const provider = slug.slice(0, idx);
    const modelId = slug.slice(idx + 1);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/model`, {
        method: "POST",
        body: JSON.stringify({ provider, modelId }),
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSwitchThinking(level: string) {
    if (!activeSession || !level || readOnly) return;
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/thinking`, {
        method: "POST",
        body: JSON.stringify({ level }),
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateSession(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          engagementId: engagement.id,
          machineId: newMachineId,
          provider: newProvider,
          role: newRole,
          parentSessionId: newParentSessionId || undefined,
          model: newModel.trim() || undefined,
          thinkingLevel: newThinking || undefined,
          initialPrompt: newInitialPrompt.trim() || undefined,
        }),
      });
      onSessionCreated(res.session);
      onSelectSession(res.session.id);
      setShowNewSession(false);
      setNewInitialPrompt("");
      setNewParentSessionId("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleSettleSession() {
    if (!activeSession || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${activeSession.id}/settle`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      onSessionUpdated?.(res.session);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleArchiveSession() {
    if (!activeSession || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${activeSession.id}/archive`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      onSessionUpdated?.(res.session);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleLaunchScan(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{
        reconSession?: AgentSession;
        plannerSession?: AgentSession;
      }>(`/api/engagements/${engagement.id}/scans`, {
        method: "POST",
        body: JSON.stringify(
          autonomousMode
            ? {
                autonomous: true,
                goal: autonomousGoal || `Assess ${scanTarget}`,
                machineId: newMachineId,
                provider: newProvider,
                model: newModel.trim() || undefined,
              }
            : {
                target: scanTarget,
                scanType,
                machineId: newMachineId,
                provider: newProvider,
                model: newModel.trim() || undefined,
              },
        ),
      });
      const created = res.reconSession ?? res.plannerSession;
      if (created) {
        onSessionCreated(created);
        onSelectSession(created.id);
      }
      setShowScanModal(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  const isLive =
    activeSession &&
    activeSession.status !== "stopped" &&
    activeSession.status !== "settled" &&
    activeSession.status !== "archived";
  const canResume =
    activeSession &&
    (activeSession.status === "stopped" ||
      activeSession.status === "error" ||
      activeSession.status === "settled" ||
      activeSession.status === "archived");

  const filteredSessions = engSessions.filter((s) => {
    if (sessionFilter === "attention") {
      return (
        s.status === "blocked" ||
        s.status === "error" ||
        s.connectionWarning === "machine_offline"
      );
    }
    if (sessionFilter === "working") return s.status === "working" || s.status === "starting";
    return true;
  });
  const attentionCount = engSessions.filter(
    (s) =>
      s.status === "blocked" ||
      s.status === "error" ||
      s.connectionWarning === "machine_offline",
  ).length;
  const workingCount = engSessions.filter((s) => s.status === "working" || s.status === "starting").length;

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
  const orchestratorCandidates = engSessions.filter(
    (s) => isOrchestratorRole(s.role) && s.status !== "archived",
  );

  const renderSessionRailNode = (s: AgentSession, depth = 0) => {
    const m = machines.find((mc) => mc.id === s.machineId);
    const selected = activeSession?.id === s.id;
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
    <div className="flex h-full w-full min-w-0 flex-col gap-3 overflow-hidden lg:flex-row">
      {/* Left rail: Agent sessions */}
      <div className="flex max-h-56 min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-xs lg:max-h-none lg:w-72">
        <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
          <span className="text-xs font-bold uppercase tracking-wider text-ink-muted">
            Sessions ({engSessions.length})
          </span>
          {!readOnly && (
            <div className="flex items-center gap-1">
              <button
                onClick={() => setShowScanModal(true)}
                title="Launch Pipeline / Autonomous Scan"
                className="inline-flex items-center gap-1 rounded-md bg-accent-surface px-2 py-1 text-[11px] font-semibold text-accent-ink hover:opacity-85"
              >
                <Zap className="h-3 w-3" />
                Scan
              </button>
              <button
                onClick={() => setShowNewSession(true)}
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
              { id: "all", label: `All (${engSessions.length})` },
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
          {engSessions.length === 0 ? (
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

      {/* Right pane: Stream & Composer */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-xs">
        {activeSession ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <Bot className="h-4 w-4 shrink-0 text-accent" />
                <span className="truncate text-sm font-bold text-ink">
                  {activeSession.title}
                </span>
                <span className="shrink-0 rounded border border-border-soft bg-canvas px-2 py-0.5 font-mono text-[11px] text-ink-2">
                  {activeSession.provider} · {activeSession.role}
                </span>
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${
                    activeSession.status === "error"
                      ? "border-danger/30 bg-danger-surface text-danger"
                      : activeSession.status === "blocked"
                        ? "border-warn/30 bg-warn-surface text-warn"
                        : activeSession.status === "working" || activeSession.status === "settled"
                          ? "border-accent/25 bg-accent-surface text-accent-ink"
                          : "border-border-soft bg-canvas text-ink-2"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[activeSession.status]}`} />
                  {formatSessionStatusLabel(activeSession.status)}
                </span>
                {readOnly && (
                  <span className="shrink-0 rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                    Viewer · read-only
                  </span>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {!readOnly && isLive && sessionModels.length > 0 && (
                  <select
                    ref={modelSelectRef}
                    value={activeSession.model || ""}
                    onChange={(e) => void handleSwitchModel(e.target.value)}
                    className="max-w-48 rounded-lg border border-border bg-canvas px-2 py-1 font-mono text-[11px] text-ink"
                    title="Switch model mid-session"
                  >
                    {activeSession.model &&
                      !sessionModels.some((m) => `${m.provider}/${m.id}` === activeSession.model) && (
                        <option value={activeSession.model}>{activeSession.model}</option>
                      )}
                    {sessionModels.map((m) => {
                      const slug = `${m.provider}/${m.id}`;
                      return (
                        <option key={slug} value={slug}>
                          {slug}
                        </option>
                      );
                    })}
                  </select>
                )}

                {!readOnly && isLive && (
                  <select
                    value={activeSession.thinkingLevel || "medium"}
                    onChange={(e) => void handleSwitchThinking(e.target.value)}
                    className="rounded-lg border border-border bg-canvas px-2 py-1 font-mono text-[11px] text-ink-2"
                    title="Thinking level"
                  >
                    {THINKING_LEVELS.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        think:{lvl}
                      </option>
                    ))}
                  </select>
                )}

                {!readOnly && canResume && (
                  <button
                    disabled={sending}
                    onClick={() => void handleResume()}
                    className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-85"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Resume
                  </button>
                )}

                {!readOnly && activeSession.status === "working" && (
                  <button
                    onClick={() => apiFetch(`/api/sessions/${activeSession.id}/abort`, { method: "POST" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-warn/35 bg-warn-surface px-2.5 py-1 text-xs font-semibold text-warn hover:opacity-85"
                  >
                    <OctagonX className="h-3.5 w-3.5" />
                    Abort
                  </button>
                )}

                {!readOnly && activeSession.status !== "stopped" && activeSession.status !== "settled" && activeSession.status !== "archived" && (
                  <button
                    onClick={() => apiFetch(`/api/sessions/${activeSession.id}/stop`, { method: "POST" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-danger/35 bg-danger-surface px-2.5 py-1 text-xs font-semibold text-danger hover:opacity-85"
                  >
                    <Square className="h-3 w-3" />
                    Stop
                  </button>
                )}

                {!readOnly && activeSession.status !== "settled" && activeSession.status !== "archived" && (
                  <button
                    disabled={sending}
                    onClick={() => void handleSettleSession()}
                    title="Mark session completed & settled"
                    className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-85 disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Settle
                  </button>
                )}

                {!readOnly && activeSession.status !== "archived" && (
                  <button
                    disabled={sending}
                    onClick={() => void handleArchiveSession()}
                    title="Archive session"
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-50"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    Archive
                  </button>
                )}
              </div>
            </div>

            {/* Transcript Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft bg-canvas/60 px-4 py-2">
              <div className="relative flex min-w-0 flex-1 items-center sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-ink-muted" />
                <input
                  type="text"
                  value={transcriptQuery}
                  onChange={(e) => setTranscriptQuery(e.target.value)}
                  placeholder="Search transcript, tools, outputs..."
                  aria-label="Search transcript, tools, and outputs"
                  className="w-full min-w-0 rounded-lg border border-border bg-surface py-1 pl-8 pr-7 text-xs text-ink placeholder:text-ink-muted focus:border-accent"
                />
                {transcriptQuery && (
                  <button
                    type="button"
                    aria-label="Clear transcript search"
                    onClick={() => setTranscriptQuery("")}
                    className="absolute right-1.5 rounded p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {hasActiveTranscriptFilter && (
                  <span className="font-mono text-[11px] text-ink-muted">
                    {matchedTranscriptItems} / {totalTranscriptItems}{" "}
                    {matchedTranscriptItems === 1 ? "match" : "matches"}
                  </span>
                )}
                {(
                  [
                    { id: "all", label: "All" },
                    { id: "tools", label: "Tools" },
                    { id: "errors", label: "Errors" },
                    { id: "assistant", label: "Assistant" },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setTranscriptFilter(chip.id)}
                    className={`rounded-md px-2 py-1 text-[11px] font-semibold transition ${
                      transcriptFilter === chip.id
                        ? "bg-accent text-accent-fg"
                        : "border border-border-soft bg-surface text-ink-2 hover:bg-surface-hover"
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Structured Failure & Connection Warning Banners */}
            {(activeSession.connectionWarning === "machine_offline" ||
              activeSession.errorCategory === "machine_offline") && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-warn/35 bg-warn-surface px-4 py-2 text-xs text-warn">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <WifiOff className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="min-w-0 break-words">
                    <div className="font-semibold">
                      {activeSession.status === "blocked"
                        ? "Remote node offline past reconnect window"
                        : activeSession.status === "error"
                          ? "Remote node disconnected or unreachable"
                          : "Remote node disconnected — waiting for reconnect"}
                    </div>
                    <p className="mt-0.5 text-[11px] text-ink-2">
                      {activeSession.statusDetail ||
                        (activeSession.status === "blocked"
                          ? "Check Node Fleet to restart or reconnect the remote node daemon."
                          : "Remote agent runtime stays alive across brief drops and will recover automatically if it reconnects in time.")}
                    </p>
                  </div>
                </div>
                {onOpenMachine && (
                  <button
                    type="button"
                    onClick={() => onOpenMachine(activeSession.machineId)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-warn/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                  >
                    <Server className="h-3.5 w-3.5" />
                    Open Node Fleet
                  </button>
                )}
              </div>
            )}

            {activeSession.errorCategory === "provider_auth" && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-danger/35 bg-danger-surface px-4 py-2 text-xs text-danger">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="min-w-0 break-words">
                    <div className="font-semibold">Provider authentication failed</div>
                    <p className="mt-0.5 text-[11px] text-ink-2">
                      {activeSession.statusDetail ? `${activeSession.statusDetail} — ` : ""}
                      Refresh your provider credentials or pick another working model from the header selector.
                    </p>
                  </div>
                </div>
                {!readOnly && isLive && sessionModels.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      modelSelectRef.current?.scrollIntoView({ block: "nearest" });
                      modelSelectRef.current?.focus();
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                  >
                    Switch Model
                  </button>
                )}
              </div>
            )}

            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas/55">
              <div
                ref={feedContainerRef}
                onScroll={handleFeedScroll}
                className="min-w-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-4"
              >
                {filteredEntries.length === 0 && hasActiveTranscriptFilter ? (
                  <div className="rounded-xl border border-dashed border-border bg-surface/60 p-6 text-center text-xs text-ink-muted">
                    <p>No transcript entries match the current search or filter.</p>
                    <button
                      type="button"
                      onClick={() => {
                        setTranscriptQuery("");
                        setTranscriptFilter("all");
                      }}
                      className="mt-2 rounded-lg border border-border bg-canvas px-3 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                    >
                      Reset filters
                    </button>
                  </div>
                ) : (
                  filteredEntries.map((entry) => {
                    if (entry.kind === "tool_group") {
                      const defaultOpen =
                        Boolean(transcriptQuery.trim()) || transcriptFilter === "errors";
                      const groupOpen = expandedGroups[entry.id] ?? defaultOpen;
                      const hasErrors = entry.errorCount > 0;
                      const toolNamesPreview = `${entry.toolNames.slice(0, 4).join(", ")}${
                        entry.toolNames.length > 4 ? ` +${entry.toolNames.length - 4}` : ""
                      }`;
                      const endedLabel = entry.endedAt
                        ? new Date(entry.endedAt).toLocaleTimeString()
                        : "";

                      return (
                        <div
                          key={entry.id}
                          className={`min-w-0 max-w-full overflow-hidden rounded-lg border text-xs ${
                            hasErrors
                              ? "border-danger/35 bg-danger-surface/35"
                              : "border-border bg-code-bg"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedGroups((prev) => ({
                                ...prev,
                                [entry.id]: !(prev[entry.id] ?? defaultOpen),
                              }))
                            }
                            className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left hover:bg-surface-hover/50"
                          >
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 font-mono">
                              {groupOpen ? (
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                              )}
                              <Terminal className="h-3.5 w-3.5 shrink-0 text-info" />
                              <span className="font-semibold text-ink">
                                {entry.items.length} tool{" "}
                                {entry.items.length === 1 ? "call" : "calls"}
                              </span>
                              {entry.runningCount > 0 && (
                                <span className="rounded bg-warn-surface px-1.5 py-0.5 text-[10px] font-semibold text-warn">
                                  {entry.runningCount} running
                                </span>
                              )}
                              {entry.errorCount > 0 && (
                                <span className="rounded bg-danger-surface px-1.5 py-0.5 text-[10px] font-semibold text-danger">
                                  {entry.errorCount}{" "}
                                  {entry.errorCount === 1 ? "error" : "errors"}
                                </span>
                              )}
                              {toolNamesPreview && (
                                <span className="truncate text-[11px] text-ink-muted">
                                  · {toolNamesPreview}
                                </span>
                              )}
                            </div>
                            {endedLabel && (
                              <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                                {endedLabel}
                              </span>
                            )}
                          </button>

                          {groupOpen && (
                            <div className="min-w-0 border-t border-border-soft">
                              <div className="flex flex-wrap items-center justify-between gap-2 bg-surface/65 px-3 py-1.5 text-[11px]">
                                <span className="font-mono text-ink-muted">
                                  {entry.items.length}{" "}
                                  {entry.items.length === 1 ? "invocation" : "invocations"}
                                </span>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedTools((prev) => {
                                        const next = { ...prev };
                                        for (const item of entry.items) next[item.id] = true;
                                        return next;
                                      })
                                    }
                                    className="font-semibold text-accent-ink hover:underline"
                                  >
                                    Expand all
                                  </button>
                                  <span className="text-border">·</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedTools((prev) => {
                                        const next = { ...prev };
                                        for (const item of entry.items) next[item.id] = false;
                                        return next;
                                      })
                                    }
                                    className="font-semibold text-ink-2 hover:underline"
                                  >
                                    Collapse all
                                  </button>
                                </div>
                              </div>

                              <div className="divide-y divide-border-soft">
                                {entry.items.map((item) => {
                                  const itemOpen = expandedTools[item.id] ?? defaultOpen;
                                  const statusBadge =
                                    item.status === "error"
                                      ? "border-danger/35 bg-danger-surface text-danger"
                                      : item.status === "running"
                                        ? "border-warn/35 bg-warn-surface text-warn"
                                        : "border-accent/25 bg-accent-surface text-accent-ink";
                                  const statusLabel =
                                    item.status === "error"
                                      ? "Error"
                                      : item.status === "running"
                                        ? "Running"
                                        : "OK";

                                  return (
                                    <div key={item.id} className="min-w-0 bg-surface/40 px-3 py-2">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setExpandedTools((prev) => ({
                                            ...prev,
                                            [item.id]: !(prev[item.id] ?? defaultOpen),
                                          }))
                                        }
                                        className="flex w-full min-w-0 items-center justify-between gap-2 text-left"
                                      >
                                        <div className="flex min-w-0 flex-1 items-center gap-2 font-mono">
                                          {itemOpen ? (
                                            <ChevronDown className="h-3 w-3 shrink-0 text-ink-muted" />
                                          ) : (
                                            <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" />
                                          )}
                                          <span className="truncate font-semibold text-ink">
                                            {item.toolName}
                                          </span>
                                          <span
                                            className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusBadge}`}
                                          >
                                            {statusLabel}
                                          </span>
                                        </div>
                                        <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                                          {new Date(
                                            item.completedAt ?? item.createdAt,
                                          ).toLocaleTimeString()}
                                        </span>
                                      </button>

                                      {itemOpen && (
                                        <div className="mt-2 min-w-0 space-y-2">
                                          {item.toolInput &&
                                            Object.keys(item.toolInput).length > 0 && (
                                              <div className="min-w-0 space-y-1">
                                                <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                                                  Input
                                                </div>
                                                <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-surface p-2 font-mono text-[11px] text-info">
                                                  {JSON.stringify(item.toolInput, null, 2)}
                                                </pre>
                                              </div>
                                            )}

                                          {item.resultContent !== undefined ? (
                                            <div className="min-w-0 space-y-1">
                                              <div
                                                className={`font-mono text-[10px] font-semibold uppercase tracking-wider ${
                                                  item.isError ? "text-danger" : "text-ink-muted"
                                                }`}
                                              >
                                                {item.isError ? "Error Output" : "Output"}
                                              </div>
                                              <pre className="max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-surface p-2 font-mono text-[11px] text-ink">
                                                {item.resultContent || "(empty output)"}
                                              </pre>
                                            </div>
                                          ) : (
                                            item.callContent && (
                                              <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-surface p-2 font-mono text-[11px] text-ink-2">
                                                {item.callContent}
                                              </pre>
                                            )
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    }

                    const m = entry.message;
                    if (m.kind === "error" || m.isError) {
                      return (
                        <div
                          key={m.id}
                          className="min-w-0 max-w-full overflow-hidden rounded-xl border border-danger/35 bg-danger-surface px-3.5 py-2.5 text-xs text-danger"
                        >
                          <div className="flex items-center gap-2 font-bold">
                            <AlertOctagon className="h-4 w-4 shrink-0" />
                            <span>Error</span>
                            <span className="ml-auto font-mono text-[10px] opacity-75">
                              {new Date(m.createdAt).toLocaleTimeString()}
                            </span>
                          </div>
                          <pre className="mt-1.5 max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-xs text-ink">
                            {m.content}
                          </pre>
                        </div>
                      );
                    }

                    const isUser = m.role === "user";
                    const isNotice = m.role === "system";
                    return (
                      <div
                        key={m.id}
                        className={`min-w-0 max-w-full overflow-hidden rounded-xl px-3.5 py-2.5 text-sm shadow-xs ${
                          isUser
                            ? "ml-6 border border-accent/25 bg-accent-surface text-ink"
                            : isNotice
                              ? "border border-border-soft bg-sidebar/60 font-mono text-xs text-ink-muted"
                              : "border border-border bg-surface text-ink"
                        }`}
                      >
                        <div className="mb-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                          <span>{m.role}</span>
                          <span>{new Date(m.createdAt).toLocaleTimeString()}</span>
                        </div>
                        {m.role === "assistant" ? (
                          <MarkdownContent text={m.content} />
                        ) : (
                          <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed">
                            {m.content}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                {activeDelta &&
                  (activeDelta.thinking || visibleDeltaText) &&
                  (transcriptFilter === "all" || transcriptFilter === "assistant") &&
                  (!transcriptQuery.trim() ||
                    `${activeDelta.thinking}\n${visibleDeltaText}`
                      .toLowerCase()
                      .includes(transcriptQuery.trim().toLowerCase())) && (
                    <div className="min-w-0 max-w-full space-y-2 overflow-hidden rounded-xl border border-accent/35 bg-surface px-3.5 py-2.5 text-sm shadow-xs">
                      {activeDelta.thinking && (
                        <div className="max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-code-bg p-2 font-mono text-xs text-ink-muted">
                          {activeDelta.thinking}
                        </div>
                      )}
                      {visibleDeltaText && (
                        <div className="min-w-0 max-w-full">
                          <MarkdownContent text={visibleDeltaText} />
                          <span className="mt-1 inline-block h-3 w-1.5 animate-pulse bg-accent" />
                        </div>
                      )}
                    </div>
                  )}
                <div ref={feedEndRef} />
              </div>

              {hasNewOutput && !isNearBottom && (
                <button
                  type="button"
                  onClick={handleJumpToLatest}
                  className="absolute bottom-3 right-4 inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-surface-raised px-3 py-1.5 text-xs font-semibold text-accent-ink shadow-md hover:bg-surface-hover"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  Jump to latest
                </button>
              )}
            </div>

            {errorMsg && (
              <div className="mx-4 mb-2 break-words rounded-lg border border-danger/35 bg-danger-surface px-3 py-1.5 text-xs text-danger">
                {errorMsg}
              </div>
            )}

            {readOnly ? (
              <div className="border-t border-border bg-surface px-4 py-3 text-xs text-ink-muted">
                Viewer · read-only. Operators and admins can instruct or steer this session.
              </div>
            ) : (
            <div className="border-t border-border bg-surface p-3">
              <div className="flex min-w-0 gap-2">
                <textarea
                  rows={2}
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendPrompt(activeSession.status === "working");
                    }
                  }}
                  placeholder={
                    readOnly
                      ? "Viewer role is read-only"
                      : activeSession.status === "stopped" ||
                          activeSession.status === "settled" ||
                          activeSession.status === "archived"
                        ? `Session ${activeSession.status} — click Resume above or start a new session`
                        : activeSession.status === "working"
                          ? "Send mid-turn steer..."
                          : "Instruct operator (Enter to send, Shift+Enter newline)..."
                  }
                  disabled={
                    readOnly ||
                    activeSession.status === "stopped" ||
                    activeSession.status === "settled" ||
                    activeSession.status === "archived" ||
                    sending
                  }
                  className="min-w-0 flex-1 resize-none rounded-lg border border-border bg-canvas px-3 py-2 text-sm text-ink outline-none focus:border-accent disabled:opacity-50"
                />
                <button
                  disabled={
                    readOnly ||
                    activeSession.status === "stopped" ||
                    activeSession.status === "settled" ||
                    activeSession.status === "archived" ||
                    sending ||
                    !promptInput.trim()
                  }
                  onClick={() => void handleSendPrompt(activeSession.status === "working")}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-4 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  {activeSession.status === "working" ? "Steer" : "Send"}
                </button>
              </div>
            </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <Cpu className="h-10 w-10 text-ink-muted/60" />
            <h3 className="mt-3 text-sm font-bold text-ink">No Session Selected</h3>
            <p className="mt-1 max-w-md text-xs text-ink-muted">
              Spawn an interactive <code>omp</code> or <code>pi</code> operator on your local host, a
              connected Node Relay, or an SSH Kali box — or launch an automated scan pipeline.
            </p>
            {!readOnly && (
              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => setShowNewSession(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-canvas px-3.5 py-2 text-xs font-semibold text-ink hover:bg-surface-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New Agent Session
                </button>
                <button
                  onClick={() => setShowScanModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
                >
                  <Play className="h-3.5 w-3.5" />
                  Launch Pipeline
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* New Session Modal */}
      {showNewSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={newSessionRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-session-title"
            onSubmit={handleCreateSession}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 id="new-session-title" className="text-sm font-bold text-ink">Spawn Agent Session</h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Execution Node
                <select
                  value={newMachineId}
                  onChange={(e) => setNewMachineId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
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
                  value={newProvider}
                  onChange={(e) => {
                    setNewProvider(e.target.value as ProviderKind);
                    setNewModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="omp">omp (RPC)</option>
                  <option value="pi">pi (RPC)</option>
                  <option value="acp">acp (generic)</option>
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Role
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as AgentRole)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="operator">operator</option>
                  <option value="orchestrator">orchestrator (campaign director)</option>
                  <option value="red_teamer">red_teamer (orchestrator)</option>
                  <option value="report_maker">report_maker (orchestrator)</option>
                  <option value="planner">planner (orchestrator)</option>
                  <option value="recon">recon (worker)</option>
                  <option value="tester">tester (worker)</option>
                  <option value="analyst">analyst (worker)</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Thinking
                <select
                  value={newThinking}
                  onChange={(e) => setNewThinking(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="">default</option>
                  {THINKING_LEVELS.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {lvl}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block text-xs font-medium text-ink-2">
              Reports To (optional orchestrator)
              <select
                value={newParentSessionId}
                onChange={(e) => setNewParentSessionId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              >
                <option value="">None (top-level session)</option>
                {orchestratorCandidates.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title} ({o.role})
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Model {loadingModels ? "(loading...)" : `(${machineModels.length} available)`}
              {machineModels.length > 0 ? (
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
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
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  placeholder="provider/model (optional)"
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              )}
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Initial Prompt (optional)
              <textarea
                rows={3}
                value={newInitialPrompt}
                onChange={(e) => setNewInitialPrompt(e.target.value)}
                placeholder="Check riftor_machines list and begin structured assessment..."
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowNewSession(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sending}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                {sending ? "Spawning..." : "Spawn"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Scan Pipeline Modal */}
      {showScanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={scanModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="scan-modal-title"
            onSubmit={handleLaunchScan}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-accent" />
              <h3 id="scan-modal-title" className="text-sm font-bold text-ink">Launch Orchestrated Run</h3>
            </div>
            <div className="flex gap-2 rounded-lg border border-border bg-canvas p-1 text-xs">
              <button
                type="button"
                onClick={() => setAutonomousMode(false)}
                className={`flex-1 rounded-md py-1.5 font-semibold ${
                  !autonomousMode ? "bg-accent text-accent-fg" : "text-ink-muted"
                }`}
              >
                Pipeline (Recon → Test → Report)
              </button>
              <button
                type="button"
                onClick={() => setAutonomousMode(true)}
                className={`flex-1 rounded-md py-1.5 font-semibold ${
                  autonomousMode ? "bg-accent text-accent-fg" : "text-ink-muted"
                }`}
              >
                Autonomous Planner Goal
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Provider
                <select
                  value={newProvider}
                  onChange={(e) => {
                    setNewProvider(e.target.value as ProviderKind);
                    setNewModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="omp">omp</option>
                  <option value="pi">pi</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Model
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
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
              </label>
            </div>

            {!autonomousMode ? (
              <>
                <label className="block text-xs font-medium text-ink-2">
                  Target Host
                  <input
                    value={scanTarget}
                    onChange={(e) => setScanTarget(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                  />
                </label>
                <label className="block text-xs font-medium text-ink-2">
                  Depth
                  <select
                    value={scanType}
                    onChange={(e) => setScanType(e.target.value as "quick" | "baseline" | "full")}
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                  >
                    <option value="quick">quick (batch recon only)</option>
                    <option value="baseline">baseline (recon + nuclei + headers)</option>
                    <option value="full">full (recon → tester → analyst report)</option>
                  </select>
                </label>
              </>
            ) : (
              <label className="block text-xs font-medium text-ink-2">
                Exploration Goal
                <textarea
                  rows={3}
                  value={autonomousGoal}
                  onChange={(e) => setAutonomousGoal(e.target.value)}
                  placeholder="Discover exposed APIs, test authentication/IDOR, and compile PoC evidence."
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowScanModal(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sending}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                {sending ? "Starting..." : "Start"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
