import { useEffect, useState, type FormEvent } from "react";
import {
  isOrchestratorRole,
  type AgentRole,
  type AgentSession,
  type Machine,
} from "@riftor/contracts";
import {
  Archive,
  Bot,
  CheckCircle2,
  ExternalLink,
  Plus,
  RotateCcw,
  Send,
  Square,
  X,
} from "lucide-react";
import { STATUS_STYLE } from "./types.ts";
import { ConfirmDialog } from "../ConfirmDialog.tsx";

interface OrchestrationInspectorProps {
  session: AgentSession;
  parentSession: AgentSession | null;
  machines: Machine[];
  readOnly: boolean;
  actionBusy: boolean;
  actionError: string | null;
  onClose: () => void;
  onSelectSession: (id: string) => void;
  onOpenSession: (id: string) => void;
  onGuide: (session: AgentSession, message: string) => Promise<boolean>;
  onSpawnSubagent: (
    parent: AgentSession,
    payload: { role: AgentRole; machineId: string; title: string; task: string },
  ) => Promise<boolean>;
  onSettle: (session: AgentSession, summary: string) => Promise<boolean>;
  onArchive: (session: AgentSession) => Promise<void>;
  onResume: (session: AgentSession) => Promise<void>;
  onStop: (session: AgentSession) => Promise<void>;
}

/**
 * Supervision & lifecycle inspector command bar shown below the graph when
 * a node is selected in OrchestrationMap.
 */
export function OrchestrationInspector({
  session,
  parentSession,
  machines,
  readOnly,
  actionBusy,
  actionError,
  onClose,
  onSelectSession,
  onOpenSession,
  onGuide,
  onSpawnSubagent,
  onSettle,
  onArchive,
  onResume,
  onStop,
}: OrchestrationInspectorProps) {
  const [guideText, setGuideText] = useState("");
  const [showChildForm, setShowChildForm] = useState(false);
  const [childRole, setChildRole] = useState<AgentRole>("recon");
  const [childTitle, setChildTitle] = useState("");
  const [childTask, setChildTask] = useState("");
  const [childMachineId, setChildMachineId] = useState(machines[0]?.id ?? "mch_local");
  const [settleSummary, setSettleSummary] = useState("");
  const [showSettleInput, setShowSettleInput] = useState(false);
  const [pendingAction, setPendingAction] = useState<"stop" | "archive" | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    setShowChildForm(false);
    setShowSettleInput(false);
  }, [session.id]);

  useEffect(() => {
    if (machines.length > 0 && !machines.some((m) => m.id === childMachineId)) {
      setChildMachineId(machines[0]!.id);
    }
  }, [machines, childMachineId]);

  async function handleGuideSubmit(e: FormEvent) {
    e.preventDefault();
    if (readOnly || !guideText.trim()) return;
    const ok = await onGuide(session, guideText);
    if (ok) {
      setGuideText("");
    }
  }

  async function handleChildSubmit(e: FormEvent) {
    e.preventDefault();
    if (readOnly || !childTask.trim()) return;
    const ok = await onSpawnSubagent(session, {
      role: childRole,
      machineId: childMachineId,
      title: childTitle,
      task: childTask,
    });
    if (ok) {
      setShowChildForm(false);
      setChildTitle("");
      setChildTask("");
    }
  }

  async function handleConfirmSettle() {
    if (readOnly) return;
    const ok = await onSettle(session, settleSummary);
    if (ok) {
      setShowSettleInput(false);
      setSettleSummary("");
    }
  }

  async function confirmDestructiveAction() {
    if (!pendingAction) return;
    setConfirmBusy(true);
    try {
      if (pendingAction === "stop") await onStop(session);
      else await onArchive(session);
      setPendingAction(null);
    } finally {
      setConfirmBusy(false);
    }
  }

  return (
    <div className="mt-4 min-w-0 space-y-3 rounded-xl border border-accent/35 bg-surface p-3.5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Bot className="h-4 w-4 shrink-0 text-accent" />
            <span className="truncate text-xs font-bold text-ink">{session.title}</span>
            <span className="rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
              {session.role}
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${STATUS_STYLE[session.status].pill}`}
            >
              {session.status}
            </span>
            {parentSession && (
              <span className="text-[11px] text-ink-muted">
                Reports to{" "}
                <button
                  type="button"
                  onClick={() => onSelectSession(parentSession.id)}
                  className="font-semibold text-accent hover:underline"
                >
                  {parentSession.title}
                </button>
              </span>
            )}
          </div>
          {session.summary && (
            <p className="mt-1 break-words text-xs text-ink-2">{session.summary}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenSession(session.id)}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-semibold text-ink hover:bg-surface-hover"
          >
            <ExternalLink className="h-3 w-3" />
            Transcript
          </button>

          {!readOnly && isOrchestratorRole(session.role) && session.status !== "archived" && (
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
            (session.status === "stopped" ||
              session.status === "error" ||
              session.status === "settled" ||
              session.status === "archived") && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void onResume(session)}
                className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent-surface px-2.5 py-1 text-xs font-semibold text-accent-ink hover:opacity-90"
              >
                <RotateCcw className="h-3 w-3" />
                Resume
              </button>
            )}

          {!readOnly &&
            session.status !== "stopped" &&
            session.status !== "settled" &&
            session.status !== "archived" && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => setPendingAction("stop")}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                <Square className="h-3 w-3" />
                Stop
              </button>
            )}

          {!readOnly && session.status !== "settled" && session.status !== "archived" && (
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

          {!readOnly && session.status !== "archived" && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setPendingAction("archive")}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-surface-hover hover:text-ink"
            >
              <Archive className="h-3 w-3" />
              Archive
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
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
      {!readOnly && session.status !== "settled" && session.status !== "archived" && (
        <form onSubmit={handleGuideSubmit} className="flex min-w-0 gap-2">
          <input
            value={guideText}
            onChange={(e) => setGuideText(e.target.value)}
            placeholder={
              session.status === "working"
                ? `Steer ${session.title} mid-turn...`
                : session.status === "stopped"
                  ? `Wake & guide ${session.title}...`
                  : `Guide ${session.title} next task...`
            }
            className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-3 py-1.5 text-xs text-ink outline-none focus:border-accent"
          />
          <button
            type="submit"
            disabled={actionBusy || !guideText.trim()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            <Send className="h-3 w-3" />
            {session.status === "working" ? "Steer" : "Guide"}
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
            onClick={() => void handleConfirmSettle()}
            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            Confirm Settle
          </button>
        </div>
      )}

      {/* Inline Spawn Child Subagent form */}
      {!readOnly && showChildForm && (
        <form
          onSubmit={handleChildSubmit}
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

      <ConfirmDialog
        open={pendingAction !== null}
        title={
          pendingAction === "stop"
            ? `Stop "${session.title}"?`
            : pendingAction === "archive"
              ? `Archive "${session.title}"?`
              : "Confirm session action?"
        }
        message={
          pendingAction === "stop"
            ? "The running agent process is terminated. Unsent work is lost; you can resume the session later from the inspector."
            : pendingAction === "archive"
              ? "The session is removed from the active map. Its transcript, findings, and evidence are kept and it can be resumed from history."
              : ""
        }
        confirmLabel={pendingAction === "stop" ? "Stop session" : "Archive session"}
        busy={confirmBusy}
        onCancel={() => {
          if (!confirmBusy) setPendingAction(null);
        }}
        onConfirm={() => void confirmDestructiveAction()}
      />
    </div>
  );
}
