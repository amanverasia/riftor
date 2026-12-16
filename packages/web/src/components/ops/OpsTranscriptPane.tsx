import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AgentSession, type AvailableModel, THINKING_LEVELS } from "@riftor/contracts";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Bot,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  OctagonX,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send,
  Server,
  Square,
  WifiOff,
  X,
} from "lucide-react";
import { useAsyncAction } from "../../lib/asyncAction.ts";
import { formatSessionStatusLabel } from "../../lib/attentionQueue.ts";
import type { LiveDeltaStore } from "../../lib/liveDeltas.ts";
import {
  countTranscriptItems,
  filterTranscriptEntries,
  groupTranscriptMessages,
  type TranscriptFilter,
} from "../../lib/transcriptGrouping.ts";
import type { Transcript } from "../../lib/useTranscript.ts";
import { ActionError } from "../ActionError.tsx";
import { ConfirmDialog } from "../ConfirmDialog.tsx";
import { OpsToolGroupCard } from "./OpsToolGroupCard.tsx";
import { LiveMessage, TranscriptMessage, TranscriptStatus } from "./TranscriptEntries.tsx";
import {
  STATUS_DOT,
  canResumeSession,
  isLiveSession,
} from "./types.ts";

interface OpsTranscriptPaneProps {
  activeSession: AgentSession | null;
  transcript: Transcript;
  liveDeltas: LiveDeltaStore;
  sessionModels: AvailableModel[];
  sending: boolean;
  errorMsg: string | null;
  readOnly: boolean;
  onSendPrompt: (message: string, steer: boolean) => Promise<boolean>;
  onSwitchModel: (slug: string) => Promise<void>;
  onSwitchThinking: (level: string) => Promise<void>;
  onResume: () => Promise<void>;
  onAbort: () => Promise<void>;
  onStop: () => Promise<void>;
  onSettle: () => Promise<void>;
  onArchive: () => Promise<void>;
  onOpenNewSession: () => void;
  onOpenScanModal: () => void;
  onOpenMachine?: ((machineId: string) => void) | undefined;
}

/**
 * Right pane of OpsConsole: session header & lifecycle controls, transcript search/filter
 * toolbar, warning banners, grouped message/tool feed with auto-scroll, and prompt composer.
 */
export function OpsTranscriptPane({
  activeSession,
  transcript,
  liveDeltas,
  sessionModels,
  sending,
  errorMsg,
  readOnly,
  onSendPrompt,
  onSwitchModel,
  onSwitchThinking,
  onResume,
  onAbort,
  onStop,
  onSettle,
  onArchive,
  onOpenNewSession,
  onOpenScanModal,
  onOpenMachine,
}: OpsTranscriptPaneProps) {
  const [promptInput, setPromptInput] = useState("");
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [transcriptFilter, setTranscriptFilter] = useState<TranscriptFilter>("all");
  const [hasNewOutput, setHasNewOutput] = useState(false);
  const [pendingLifecycle, setPendingLifecycle] = useState<"abort" | "stop" | "archive" | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);

  const feedRef = useRef<HTMLDivElement>(null);
  const modelSelectRef = useRef<HTMLSelectElement>(null);
  /** Whether new output should keep the feed at the end. Scrolling up stops that. */
  const followsOutput = useRef(true);
  const lastScrollTop = useRef(0);
  const activeSessionId = activeSession?.id ?? null;
  const { messages, loading: messagesLoading, error: messagesError, trim } = transcript;
  const earlier = useAsyncAction();
  /** Distance from the end of the feed to hold while earlier messages are added above. */
  const heldFromEnd = useRef<number | null>(null);

  const groupedEntries = useMemo(() => {
    // Only ever show the active session's messages; the parent may still hold the
    // previous session's transcript for a render while it loads the next one.
    const scoped = activeSessionId ? messages.filter((m) => m.sessionId === activeSessionId) : messages;
    return groupTranscriptMessages(scoped);
  }, [messages, activeSessionId]);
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

  const trackScroll = useCallback(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const moved = feed.scrollTop - lastScrollTop.current;
    const toEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
    lastScrollTop.current = feed.scrollTop;
    if (toEnd <= 1 || (moved > 0 && toEnd <= 80)) {
      followsOutput.current = true;
      setHasNewOutput(false);
    } else if (moved < 0) {
      // Even a small move up is deliberate. Output arriving every frame would undo it.
      followsOutput.current = false;
    }
  }, []);

  const scrollToEnd = useCallback(() => {
    const feed = feedRef.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    lastScrollTop.current = feed.scrollTop;
  }, []);

  const filtering = useRef(false);
  filtering.current = hasActiveTranscriptFilter;
  const handleNewOutput = useCallback(() => {
    // Someone may have scrolled without the browser having told us yet.
    if (followsOutput.current && feedRef.current && feedRef.current.scrollTop < lastScrollTop.current) trackScroll();
    if (!followsOutput.current) setHasNewOutput(true);
    // Search results shouldn't move under someone reading them.
    else if (!filtering.current) scrollToEnd();
  }, [scrollToEnd, trackScroll]);

  useEffect(() => {
    followsOutput.current = true;
    lastScrollTop.current = 0;
    setTranscriptQuery("");
    setTranscriptFilter("all");
    setExpandedGroups({});
    setExpandedTools({});
    setHasNewOutput(false);
  }, [activeSessionId]);

  const lastMessageId = messages.at(-1)?.id;
  useEffect(() => {
    if (!lastMessageId) return;
    handleNewOutput();
    if (followsOutput.current && !filtering.current) trim();
  }, [lastMessageId, handleNewOutput, trim]);

  const firstMessageId = messages[0]?.id;
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!firstMessageId || !feed) return;
    if (heldFromEnd.current !== null) {
      feed.scrollTop = feed.scrollHeight - heldFromEnd.current;
      lastScrollTop.current = feed.scrollTop;
      heldFromEnd.current = null;
    } else if (followsOutput.current && !filtering.current) {
      scrollToEnd();
    }
  }, [firstMessageId, scrollToEnd]);

  async function loadEarlier() {
    if (!activeSessionId) return;
    await earlier.run(
      () =>
        transcript.loadEarlier(() => {
          const feed = feedRef.current;
          if (feed) heldFromEnd.current = feed.scrollHeight - feed.scrollTop;
        }),
      activeSessionId,
    );
    // The button goes away at the start of the transcript. Keep keyboard users in the feed.
    if (document.activeElement === document.body) feedRef.current?.focus({ preventScroll: true });
  }

  function handleJumpToLatest() {
    followsOutput.current = true;
    setTranscriptQuery("");
    setTranscriptFilter("all");
    setHasNewOutput(false);
    // Wait for the entries a filter was hiding.
    requestAnimationFrame(scrollToEnd);
  }

  const toggleGroup = useCallback(
    (groupId: string, openDefault: boolean) =>
      setExpandedGroups((prev) => ({ ...prev, [groupId]: !(prev[groupId] ?? openDefault) })),
    [],
  );
  const setAllTools = useCallback(
    (itemIds: string[], expanded: boolean) =>
      setExpandedTools((prev) => ({ ...prev, ...Object.fromEntries(itemIds.map((id) => [id, expanded])) })),
    [],
  );
  const toggleTool = useCallback(
    (itemId: string, openDefault: boolean) =>
      setExpandedTools((prev) => ({ ...prev, [itemId]: !(prev[itemId] ?? openDefault) })),
    [],
  );

  async function submitPrompt(steer: boolean) {
    const trimmed = promptInput.trim();
    if (!activeSession || !trimmed || readOnly) return;
    const ok = await onSendPrompt(trimmed, steer);
    if (ok) {
      setPromptInput("");
    }
  }

  async function confirmLifecycle() {
    if (!pendingLifecycle) return;
    setLifecycleBusy(true);
    try {
      if (pendingLifecycle === "abort") await onAbort();
      else if (pendingLifecycle === "stop") await onStop();
      else await onArchive();
      setPendingLifecycle(null);
    } finally {
      setLifecycleBusy(false);
    }
  }

  const isLive = isLiveSession(activeSession);
  const canResume = canResumeSession(activeSession);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-xs">
      {activeSession ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <Bot className="h-4 w-4 shrink-0 text-accent" />
              <span className="truncate text-sm font-bold text-ink">{activeSession.title}</span>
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
                  onChange={(e) => void onSwitchModel(e.target.value)}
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
                  onChange={(e) => void onSwitchThinking(e.target.value)}
                  className="rounded-lg border border-border bg-canvas px-2 py-1 font-mono text-[11px] text-ink-2"
                  title="Thinking level"
                >
                  {/* A level that only this agent has can be active as well. */}
                  {[...new Set<string>([...THINKING_LEVELS, activeSession.thinkingLevel || "medium"])].map((lvl) => (
                    <option key={lvl} value={lvl}>
                      think:{lvl}
                    </option>
                  ))}
                </select>
              )}

              {!readOnly && canResume && (
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => void onResume()}
                  className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-85"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Resume
                </button>
              )}

              {!readOnly && activeSession.status === "working" && (
                <button
                  type="button"
                  onClick={() => setPendingLifecycle("abort")}
                  className="inline-flex items-center gap-1 rounded-lg border border-warn/35 bg-warn-surface px-2.5 py-1 text-xs font-semibold text-warn hover:opacity-85"
                >
                  <OctagonX className="h-3.5 w-3.5" />
                  Abort
                </button>
              )}

              {!readOnly &&
                activeSession.status !== "stopped" &&
                activeSession.status !== "settled" &&
                activeSession.status !== "archived" && (
                  <button
                    type="button"
                    onClick={() => setPendingLifecycle("stop")}
                    className="inline-flex items-center gap-1 rounded-lg border border-danger/35 bg-danger-surface px-2.5 py-1 text-xs font-semibold text-danger hover:opacity-85"
                  >
                    <Square className="h-3 w-3" />
                    Stop
                  </button>
                )}

              {!readOnly && activeSession.status !== "settled" && activeSession.status !== "archived" && (
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => void onSettle()}
                  title="Mark session completed & settled"
                  className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-85 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Settle
                </button>
              )}

              {!readOnly && activeSession.status !== "archived" && (
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => setPendingLifecycle("archive")}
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
            <TranscriptStatus
              sessionId={activeSession.id}
              liveDeltas={liveDeltas}
              loading={messagesLoading}
              failed={Boolean(messagesError)}
              entryCount={totalTranscriptItems}
              hasEarlier={transcript.hasEarlier}
            />
            <div
              ref={feedRef}
              role="region"
              aria-label="Session transcript"
              aria-busy={messagesLoading}
              tabIndex={0}
              onScroll={trackScroll}
              className="min-w-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-4 focus-visible:inset-ring-2 focus-visible:inset-ring-accent"
            >
              {activeSessionId && transcript.hasEarlier && (
                <div className="space-y-2">
                  <button
                    type="button"
                    disabled={earlier.isBusy(activeSessionId)}
                    onClick={() => void loadEarlier()}
                    className="mx-auto flex items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink-2 hover:bg-surface-hover disabled:opacity-60"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                    {earlier.isBusy(activeSessionId) ? "Loading earlier messages..." : "Load earlier messages"}
                  </button>
                  <ActionError prefix="Could not load earlier messages" message={earlier.errorFor(activeSessionId)} />
                </div>
              )}

              {messagesLoading ? (
                <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-surface/60 p-6 text-xs text-ink-muted">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Loading transcript...
                </div>
              ) : filteredEntries.length === 0 ? (
                hasActiveTranscriptFilter ? (
                  <div className="rounded-xl border border-dashed border-border bg-surface/60 p-6 text-center text-xs text-ink-muted">
                    <p>
                      No {transcript.hasEarlier ? "loaded " : ""}transcript entries match the current search or filter.
                    </p>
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
                ) : messagesError ? null : (
                  <div className="rounded-xl border border-dashed border-border bg-surface/60 p-6 text-center text-xs text-ink-muted">
                    No transcript messages yet. Send a prompt to get started.
                  </div>
                )
              ) : (
                filteredEntries.map((entry) => {
                  if (entry.kind === "tool_group") {
                    const defaultOpen =
                      Boolean(transcriptQuery.trim()) || transcriptFilter === "errors";
                    const groupOpen = expandedGroups[entry.id] ?? defaultOpen;

                    return (
                      <OpsToolGroupCard
                        key={entry.id}
                        entry={entry}
                        defaultOpen={defaultOpen}
                        groupOpen={groupOpen}
                        expandedTools={expandedTools}
                        onToggleGroup={toggleGroup}
                        onSetAllTools={setAllTools}
                        onToggleTool={toggleTool}
                      />
                    );
                  }
                  return <TranscriptMessage key={entry.message.id} message={entry.message} />;
                })
              )}

              {messagesError && (
                <div
                  role="alert"
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger-surface p-3 text-xs text-danger"
                >
                  <p className="min-w-0 flex-1 break-words">
                    {messages.length > 0
                      ? "Could not update this transcript, so messages may be missing: "
                      : "Could not load this session's transcript: "}
                    {messagesError}
                  </p>
                  <button
                    type="button"
                    onClick={transcript.refresh}
                    className="shrink-0 rounded-lg border border-danger/40 bg-surface px-3 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                  >
                    Retry
                  </button>
                </div>
              )}

              <LiveMessage
                key={activeSession.id}
                sessionId={activeSession.id}
                liveDeltas={liveDeltas}
                query={transcriptQuery}
                filter={transcriptFilter}
                onGrow={handleNewOutput}
              />
            </div>

            {hasNewOutput && (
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
                      void submitPrompt(activeSession.status === "working");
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
                  type="button"
                  disabled={
                    readOnly ||
                    activeSession.status === "stopped" ||
                    activeSession.status === "settled" ||
                    activeSession.status === "archived" ||
                    sending ||
                    !promptInput.trim()
                  }
                  onClick={() => void submitPrompt(activeSession.status === "working")}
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
                type="button"
                onClick={onOpenNewSession}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-canvas px-3.5 py-2 text-xs font-semibold text-ink hover:bg-surface-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                New Agent Session
              </button>
              <button
                type="button"
                onClick={onOpenScanModal}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
              >
                <Play className="h-3.5 w-3.5" />
                Launch Pipeline
              </button>
            </div>
          )}
        </div>
      )}

      {activeSession && (
        <ConfirmDialog
          open={pendingLifecycle !== null}
          title={
            pendingLifecycle === "abort"
              ? `Abort the current turn in "${activeSession.title}"?`
              : pendingLifecycle === "stop"
                ? `Stop "${activeSession.title}"?`
                : pendingLifecycle === "archive"
                  ? `Archive "${activeSession.title}"?`
                  : "Confirm session action?"
          }
          message={
            pendingLifecycle === "abort"
              ? "The agent's current turn is interrupted. The session stays open, so you can send another prompt or steer it afterwards."
              : pendingLifecycle === "stop"
                ? "The running agent process is terminated. Unsent work is lost; you can resume the session later from the transcript."
                : pendingLifecycle === "archive"
                  ? "The session is removed from the active Ops list. Its transcript, findings, and evidence are kept and it can be resumed from history."
                  : ""
          }
          confirmLabel={
            pendingLifecycle === "abort"
              ? "Abort turn"
              : pendingLifecycle === "stop"
                ? "Stop session"
                : "Archive session"
          }
          busy={lifecycleBusy}
          onCancel={() => {
            if (!lifecycleBusy) setPendingLifecycle(null);
          }}
          onConfirm={() => void confirmLifecycle()}
        />
      )}
    </div>
  );
}
