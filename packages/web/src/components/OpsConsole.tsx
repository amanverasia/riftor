import { useEffect, useRef, useState } from "react";
import type {
  AgentRole,
  AgentSession,
  AvailableModel,
  Engagement,
  Machine,
  ProviderKind,
  SessionMessage,
} from "@riftor/contracts";
import {
  AlertOctagon,
  Bot,
  ChevronDown,
  ChevronRight,
  Cpu,
  OctagonX,
  Play,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Terminal,
  Zap,
} from "lucide-react";
import { apiFetch } from "../api.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";

interface Props {
  engagement: Engagement;
  machines: Machine[];
  sessions: AgentSession[];
  activeSessionId: string | null;
  messages: SessionMessage[];
  liveDeltas: Record<string, { text: string; thinking: string }>;
  readOnly?: boolean;
  onSelectSession: (id: string) => void;
  onSessionCreated: (s: AgentSession) => void;
}

const STATUS_DOT: Record<AgentSession["status"], string> = {
  starting: "bg-sky-400 animate-pulse",
  idle: "bg-emerald-400",
  working: "bg-amber-400 animate-pulse",
  blocked: "bg-rose-500 animate-ping",
  stopped: "bg-slate-600",
  error: "bg-rose-600",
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
  onSelectSession,
  onSessionCreated,
}: Props) {
  const [promptInput, setPromptInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showNewSession, setShowNewSession] = useState(false);
  const [showScanModal, setShowScanModal] = useState(false);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  // Available models for current machine/provider
  const [machineModels, setMachineModels] = useState<AvailableModel[]>([]);
  const [sessionModels, setSessionModels] = useState<AvailableModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  // New session form
  const [newRole, setNewRole] = useState<AgentRole>("operator");
  const [newProvider, setNewProvider] = useState<ProviderKind>("omp");
  const [newMachineId, setNewMachineId] = useState<string>(machines[0]?.id ?? "mch_local");
  const [newModel, setNewModel] = useState("");
  const [newThinking, setNewThinking] = useState("");
  const [newInitialPrompt, setNewInitialPrompt] = useState("");

  // Scan launcher form
  const [scanTarget, setScanTarget] = useState(engagement.scope.target);
  const [scanType, setScanType] = useState<"quick" | "baseline" | "full">("baseline");
  const [autonomousGoal, setAutonomousGoal] = useState("");
  const [autonomousMode, setAutonomousMode] = useState(false);

  const feedEndRef = useRef<HTMLDivElement>(null);

  const engSessions = sessions.filter((s) => s.engagementId === engagement.id);
  const activeSession = engSessions.find((s) => s.id === activeSessionId) ?? engSessions[0] ?? null;
  const activeDelta = activeSession ? liveDeltas[activeSession.id] : undefined;

  useEffect(() => {
    setScanTarget(engagement.scope.target);
  }, [engagement.id, engagement.scope.target]);

  useEffect(() => {
    if (machines.length > 0 && !machines.some((m) => m.id === newMachineId)) {
      setNewMachineId(machines[0]!.id);
    }
  }, [machines, newMachineId]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, activeDelta?.text]);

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
    if (!activeSession || activeSession.status === "stopped" || activeSession.provider === "acp") {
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
          model: newModel.trim() || undefined,
          thinkingLevel: newThinking || undefined,
          initialPrompt: newInitialPrompt.trim() || undefined,
        }),
      });
      onSessionCreated(res.session);
      onSelectSession(res.session.id);
      setShowNewSession(false);
      setNewInitialPrompt("");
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

  const isLive = activeSession && activeSession.status !== "stopped";
  const canResume = activeSession && (activeSession.status === "stopped" || activeSession.status === "error");

  return (
    <div className="flex h-full flex-col gap-3 lg:flex-row">
      {/* Left rail: Agent sessions */}
      <div className="flex w-full shrink-0 flex-col rounded-xl border border-slate-800/80 bg-[#0d121b] lg:w-72">
        <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2.5">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Agent Sessions ({engSessions.length})
          </span>
          {!readOnly && (
            <div className="flex items-center gap-1">
              <button
                onClick={() => setShowScanModal(true)}
                title="Launch Pipeline / Autonomous Scan"
                className="inline-flex items-center gap-1 rounded-md bg-rose-600/20 px-2 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-600/30"
              >
                <Zap className="h-3 w-3" />
                Scan
              </button>
              <button
                onClick={() => setShowNewSession(true)}
                title="New Agent Session"
                className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
              >
                <Plus className="h-3 w-3" />
                New
              </button>
            </div>
          )}
        </div>

        <div className="flex-1 divide-y divide-slate-800/60 overflow-y-auto">
          {engSessions.length === 0 ? (
            <div className="p-4 text-center text-xs text-slate-500">
              No active sessions yet. Spawn an operator or launch a Scan pipeline.
            </div>
          ) : (
            engSessions.map((s) => {
              const m = machines.find((mc) => mc.id === s.machineId);
              const selected = activeSession?.id === s.id;
              return (
                <button
                  key={s.id}
                  onClick={() => onSelectSession(s.id)}
                  className={`w-full px-3 py-2.5 text-left transition ${
                    selected ? "bg-slate-800/70" : "hover:bg-slate-900/60"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[s.status]}`} />
                      <span className="truncate text-xs font-semibold text-slate-100">{s.title}</span>
                    </div>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      {s.provider}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
                    <span className="truncate">
                      {s.role} · {m?.name ?? s.machineId}
                    </span>
                    <span className={`font-mono text-[10px] ${s.status === "error" ? "text-rose-400" : "text-slate-500"}`}>
                      {s.status}
                    </span>
                  </div>
                  {s.statusDetail && (
                    <div className={`mt-1 truncate text-[10px] ${s.status === "error" ? "text-rose-300" : "text-amber-300/90"}`}>
                      {s.statusDetail}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right pane: Stream & Composer */}
      <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-slate-800/80 bg-[#0d121b]">
        {activeSession ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <Bot className="h-4 w-4 text-rose-400 shrink-0" />
                <span className="truncate text-sm font-semibold text-slate-100">
                  {activeSession.title}
                </span>
                <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                  {activeSession.provider} · {activeSession.role}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {!readOnly && isLive && sessionModels.length > 0 && (
                  <select
                    value={activeSession.model || ""}
                    onChange={(e) => void handleSwitchModel(e.target.value)}
                    className="max-w-48 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-200"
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
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-300"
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
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-700/60 bg-emerald-950/40 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-900/40"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Resume
                  </button>
                )}

                {!readOnly && activeSession.status === "working" && (
                  <button
                    onClick={() => apiFetch(`/api/sessions/${activeSession.id}/abort`, { method: "POST" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-700/60 bg-amber-950/30 px-2.5 py-1 text-xs font-medium text-amber-300 hover:bg-amber-900/40"
                  >
                    <OctagonX className="h-3.5 w-3.5" />
                    Abort
                  </button>
                )}

                {!readOnly && activeSession.status !== "stopped" && (
                  <button
                    onClick={() => apiFetch(`/api/sessions/${activeSession.id}/stop`, { method: "POST" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-800/60 bg-rose-950/30 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-900/40"
                  >
                    <Square className="h-3 w-3" />
                    Stop
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {messages.map((m) => {
                if (m.kind === "tool_call" || m.kind === "tool_result") {
                  const open = Boolean(expandedTools[m.id]);
                  return (
                    <div
                      key={m.id}
                      className={`rounded-lg border px-3 py-2 text-xs ${
                        m.isError
                          ? "border-rose-800/60 bg-rose-950/20"
                          : "border-slate-800 bg-slate-900/50"
                      }`}
                    >
                      <button
                        onClick={() =>
                          setExpandedTools((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                        }
                        className="flex w-full items-center justify-between text-left"
                      >
                        <div className="flex items-center gap-2 font-mono">
                          <Terminal className="h-3.5 w-3.5 text-sky-400" />
                          <span className="font-semibold text-slate-200">{m.toolName || "tool"}</span>
                          <span className="text-[11px] text-slate-500">
                            {m.kind === "tool_call" ? "invoked" : m.isError ? "error" : "result"}
                          </span>
                        </div>
                        {open ? <ChevronDown className="h-3.5 w-3.5 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 text-slate-400" />}
                      </button>
                      {open && (
                        <div className="mt-2 space-y-1.5">
                          {m.toolInput && Object.keys(m.toolInput).length > 0 && (
                            <pre className="max-h-40 overflow-auto rounded bg-black/50 p-2 font-mono text-[11px] text-sky-200">
                              {JSON.stringify(m.toolInput, null, 2)}
                            </pre>
                          )}
                          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded bg-black/50 p-2 font-mono text-[11px] text-slate-300">
                            {m.content}
                          </pre>
                        </div>
                      )}
                    </div>
                  );
                }

                if (m.kind === "error" || m.isError) {
                  const isAuthErr = /401|credential|authentication_error|api[_ ]key/i.test(m.content);
                  return (
                    <div
                      key={m.id}
                      className="rounded-xl border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-xs text-rose-200"
                    >
                      <div className="flex items-center gap-2 font-semibold text-rose-300">
                        <AlertOctagon className="h-4 w-4 shrink-0" />
                        <span>Error</span>
                        <span className="ml-auto font-mono text-[10px] text-rose-400/70">
                          {new Date(m.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                      <pre className="mt-1.5 whitespace-pre-wrap font-mono text-xs text-rose-100">
                        {m.content}
                      </pre>
                      {isAuthErr && (
                        <div className="mt-2 rounded bg-black/30 px-2.5 py-1.5 text-[11px] text-amber-200">
                          Tip: Pick a different working model in the header dropdown above (e.g.{" "}
                          <code>openai-codex/...</code> or spawn a <code>pi</code> session), or refresh your provider credentials.
                        </div>
                      )}
                    </div>
                  );
                }

                const isUser = m.role === "user";
                const isNotice = m.role === "system";
                return (
                  <div
                    key={m.id}
                    className={`rounded-xl px-3.5 py-2.5 text-sm ${
                      isUser
                        ? "ml-8 border border-rose-500/30 bg-rose-950/20 text-slate-100"
                        : isNotice
                          ? "border border-slate-800 bg-slate-900/40 font-mono text-xs text-slate-400"
                          : "mr-4 border border-slate-800/80 bg-[#121926] text-slate-200"
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
                      <span>{m.role}</span>
                      <span>{new Date(m.createdAt).toLocaleTimeString()}</span>
                    </div>
                    {m.role === "assistant" ? (
                      <MarkdownContent text={m.content} />
                    ) : (
                      <div className="whitespace-pre-wrap break-words leading-relaxed">{m.content}</div>
                    )}
                  </div>
                );
              })}

              {activeDelta && (activeDelta.thinking || activeDelta.text) && (
                <div className="mr-4 space-y-2 rounded-xl border border-emerald-500/30 bg-[#111927] px-3.5 py-2.5 text-sm">
                  {activeDelta.thinking && (
                    <div className="rounded bg-black/40 p-2 font-mono text-xs text-slate-400">
                      {activeDelta.thinking}
                    </div>
                  )}
                  {activeDelta.text && (
                    <div>
                      <MarkdownContent text={activeDelta.text} />
                      <span className="mt-1 inline-block h-3 w-1.5 animate-pulse bg-emerald-400" />
                    </div>
                  )}
                </div>
              )}
              <div ref={feedEndRef} />
            </div>

            {errorMsg && (
              <div className="mx-4 mb-2 rounded-lg border border-rose-800 bg-rose-950/50 px-3 py-1.5 text-xs text-rose-200">
                {errorMsg}
              </div>
            )}

            <div className="border-t border-slate-800 p-3">
              <div className="flex gap-2">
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
                      : activeSession.status === "stopped"
                        ? "Session stopped — click Resume above or start a new session"
                        : activeSession.status === "working"
                          ? "Send mid-turn steer..."
                          : "Instruct operator (Enter to send, Shift+Enter newline)..."
                  }
                  disabled={readOnly || activeSession.status === "stopped" || sending}
                  className="flex-1 resize-none rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none focus:border-rose-500 disabled:opacity-50"
                />
                <button
                  disabled={readOnly || activeSession.status === "stopped" || sending || !promptInput.trim()}
                  onClick={() => void handleSendPrompt(activeSession.status === "working")}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  {activeSession.status === "working" ? "Steer" : "Send"}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <Cpu className="h-10 w-10 text-slate-600" />
            <h3 className="mt-3 text-sm font-semibold text-slate-200">No Session Selected</h3>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Spawn an interactive <code className="text-rose-300">omp</code> or{" "}
              <code className="text-rose-300">pi</code> operator on any local or SSH Kali machine,
              or launch an automated recon-to-report pipeline.
            </p>
            {!readOnly && (
              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => setShowNewSession(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New Agent Session
                </button>
                <button
                  onClick={() => setShowScanModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-500"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleCreateSession}
            className="w-full max-w-md space-y-3 rounded-xl border border-slate-800 bg-[#0f1520] p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-slate-100">Spawn Agent Session</h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-slate-400">
                Machine
                <select
                  value={newMachineId}
                  onChange={(e) => setNewMachineId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                >
                  {machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.status})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-xs text-slate-400">
                Provider
                <select
                  value={newProvider}
                  onChange={(e) => {
                    setNewProvider(e.target.value as ProviderKind);
                    setNewModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                >
                  <option value="omp">omp (RPC)</option>
                  <option value="pi">pi (RPC)</option>
                  <option value="acp">acp (generic)</option>
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-slate-400">
                Role
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as AgentRole)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                >
                  <option value="operator">operator</option>
                  <option value="planner">planner</option>
                  <option value="recon">recon</option>
                  <option value="tester">tester</option>
                  <option value="analyst">analyst</option>
                </select>
              </label>
              <label className="block text-xs text-slate-400">
                Thinking
                <select
                  value={newThinking}
                  onChange={(e) => setNewThinking(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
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
            <label className="block text-xs text-slate-400">
              Model {loadingModels ? "(loading...)" : `(${machineModels.length} available)`}
              {machineModels.length > 0 ? (
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 font-mono text-xs text-slate-100"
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
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                />
              )}
            </label>
            <label className="block text-xs text-slate-400">
              Initial Prompt (optional)
              <textarea
                rows={3}
                value={newInitialPrompt}
                onChange={(e) => setNewInitialPrompt(e.target.value)}
                placeholder="Start batch recon on target and populate the Asset Graph..."
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowNewSession(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sending}
                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                {sending ? "Spawning..." : "Spawn"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Scan Pipeline Modal */}
      {showScanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleLaunchScan}
            className="w-full max-w-md space-y-3 rounded-xl border border-slate-800 bg-[#0f1520] p-5 shadow-2xl"
          >
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-rose-400" />
              <h3 className="text-sm font-semibold text-slate-100">Launch Orchestrated Run</h3>
            </div>
            <div className="flex gap-2 rounded-lg bg-slate-900 p-1 text-xs">
              <button
                type="button"
                onClick={() => setAutonomousMode(false)}
                className={`flex-1 rounded-md py-1.5 font-medium ${!autonomousMode ? "bg-rose-600 text-white" : "text-slate-400"}`}
              >
                Pipeline (Recon → Test → Report)
              </button>
              <button
                type="button"
                onClick={() => setAutonomousMode(true)}
                className={`flex-1 rounded-md py-1.5 font-medium ${autonomousMode ? "bg-rose-600 text-white" : "text-slate-400"}`}
              >
                Autonomous Planner Goal
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-slate-400">
                Provider
                <select
                  value={newProvider}
                  onChange={(e) => {
                    setNewProvider(e.target.value as ProviderKind);
                    setNewModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                >
                  <option value="omp">omp</option>
                  <option value="pi">pi</option>
                </select>
              </label>
              <label className="block text-xs text-slate-400">
                Model
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 font-mono text-xs text-slate-100"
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
                <label className="block text-xs text-slate-400">
                  Target Host
                  <input
                    value={scanTarget}
                    onChange={(e) => setScanTarget(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                  />
                </label>
                <label className="block text-xs text-slate-400">
                  Depth
                  <select
                    value={scanType}
                    onChange={(e) => setScanType(e.target.value as "quick" | "baseline" | "full")}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                  >
                    <option value="quick">quick (batch recon only)</option>
                    <option value="baseline">baseline (recon + nuclei + headers)</option>
                    <option value="full">full (recon → tester → analyst report)</option>
                  </select>
                </label>
              </>
            ) : (
              <label className="block text-xs text-slate-400">
                Exploration Goal
                <textarea
                  rows={3}
                  value={autonomousGoal}
                  onChange={(e) => setAutonomousGoal(e.target.value)}
                  placeholder="Discover exposed APIs, test authentication/IDOR, and compile PoC evidence."
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                />
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowScanModal(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sending}
                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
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
