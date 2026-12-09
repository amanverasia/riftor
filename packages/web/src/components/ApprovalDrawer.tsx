import { useEffect, useRef, useState } from "react";
import type { ApprovalRequest } from "@riftor/contracts";
import { AlertTriangle, Check, Clock, Globe, ShieldAlert, X } from "lucide-react";
import { apiFetch } from "../api.ts";
import {
  type ApprovalResolveFailureNotice,
  classifyApprovalResolveError,
  formatPendingApprovalError,
  prunePendingResolveErrors,
} from "../lib/approvalDrawerState.ts";
import { formatElapsed } from "../lib/attentionQueue.ts";
import { useModalFocus } from "../lib/useModalFocus.ts";

interface Props {
  approvals: ApprovalRequest[];
  open: boolean;
  readOnly?: boolean;
  /** False for engagement-scoped tokens: approving a browser_install is install-wide (#195). */
  canManageInstall?: boolean;
  highlightApprovalId?: string | null;
  activeEngagementId?: string | null;
  onClose: () => void;
  onResolved: (approval: ApprovalRequest) => void;
}

export function ApprovalDrawer({
  approvals,
  open,
  readOnly = false,
  canManageInstall = true,
  highlightApprovalId,
  activeEngagementId,
  onClose,
  onResolved,
}: Props) {
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [resolveErrors, setResolveErrors] = useState<Record<string, string>>({});
  const [drawerNotices, setDrawerNotices] = useState<ApprovalResolveFailureNotice[]>([]);
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocus(open, panelRef);

  useEffect(() => {
    const pendingIds = new Set(approvals.filter((a) => a.status === "pending").map((a) => a.id));
    setResolveErrors((prev) => prunePendingResolveErrors(prev, pendingIds));
  }, [approvals]);

  useEffect(() => {
    if (!open) {
      setDrawerNotices((prev) => (prev.length === 0 ? prev : []));
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const pending = [...approvals]
    .filter((a) => a.status === "pending")
    .sort((a, b) => {
      if (highlightApprovalId) {
        if (a.id === highlightApprovalId) return -1;
        if (b.id === highlightApprovalId) return 1;
      }
      if (activeEngagementId) {
        const aInEng = a.engagementId === activeEngagementId ? 0 : 1;
        const bInEng = b.engagementId === activeEngagementId ? 0 : 1;
        if (aInEng !== bInEng) return aInEng - bInEng;
      }
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    });

  async function resolve(
    id: string,
    approved: boolean,
    value?: string,
    allowHostForEngagement = false,
  ) {
    if (readOnly) return;
    const target = approvals.find((a) => a.id === id);
    setBusyId(id);
    setResolveErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setDrawerNotices((prev) => (prev.some((n) => n.approvalId === id) ? prev.filter((n) => n.approvalId !== id) : prev));
    try {
      const res = await apiFetch<{ approval: ApprovalRequest }>(`/api/approvals/${id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ approved, value, allowHostForEngagement }),
      });
      onResolved(res.approval);
    } catch (err) {
      const classified = classifyApprovalResolveError(err);
      if (!classified.retryable) {
        if (classified.updatedApproval) {
          onResolved(classified.updatedApproval);
        }
        setDrawerNotices((prev) => [
          {
            approvalId: id,
            title: target?.title ?? id,
            sessionId: target?.sessionId ?? "",
            message: classified.message,
            expired: classified.updatedApproval?.status === "expired",
          },
          ...prev.filter((n) => n.approvalId !== id),
        ]);
      } else {
        setResolveErrors((prev) => ({
          ...prev,
          [id]: formatPendingApprovalError(classified.message),
        }));
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="approval-drawer-title"
        className="flex h-full w-full max-w-md flex-col border-l border-border bg-surface shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-warn" />
            <h2 id="approval-drawer-title" className="text-sm font-bold text-ink">Pending Approvals ({pending.length})</h2>
            {readOnly && (
              <span className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                Viewer · read-only
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="Close approvals drawer"
            onClick={onClose}
            className="rounded-md p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {drawerNotices.map((notice) => (
            <div
              key={notice.approvalId}
              role="alert"
              className="min-w-0 rounded-xl border border-danger/40 bg-danger-surface p-3 text-xs text-danger"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-ink">{notice.title}</span>
                    {notice.expired && (
                      <span className="rounded border border-danger/30 bg-surface px-1.5 py-0.5 text-[10px] font-bold uppercase text-danger">
                        Expired
                      </span>
                    )}
                  </div>
                  {notice.sessionId && (
                    <div className="font-mono text-[10px] text-ink-muted">{notice.sessionId}</div>
                  )}
                  <p className="break-words">{notice.message}</p>
                </div>
                <button
                  type="button"
                  aria-label="Dismiss approval error"
                  onClick={() =>
                    setDrawerNotices((prev) => prev.filter((n) => n.approvalId !== notice.approvalId))
                  }
                  className="shrink-0 rounded p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}

          {pending.length === 0 ? (
            <div className="rounded-xl border border-border bg-canvas p-6 text-center text-sm text-ink-muted">
              No pending approval gates. Agents are clear to proceed.
            </div>
          ) : (
            pending.map((a) => {
              const targetHost = typeof a.details?.host === "string" ? a.details.host : "";
              const elapsed = formatElapsed(a.createdAt);
              const isHighlighted = highlightApprovalId === a.id;
              return (
                <div
                  key={a.id}
                  className={`rounded-xl border border-warn/30 bg-warn-surface p-4 space-y-3 ${
                    isHighlighted ? "ring-2 ring-accent" : ""
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="inline-flex items-center gap-1 rounded bg-surface px-2 py-0.5 text-[10px] font-bold uppercase text-warn border border-warn/25">
                        <AlertTriangle className="h-3 w-3" />
                        {a.kind.replaceAll("_", " ")}
                      </span>
                      <h3 className="mt-1.5 text-sm font-bold text-ink">{a.title}</h3>
                    </div>
                    <div className="shrink-0 text-right">
                      <span className="block font-mono text-[11px] text-ink-muted">{a.sessionId}</span>
                      {elapsed && (
                        <span className="mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] text-ink-muted">
                          <Clock className="h-2.5 w-2.5" />
                          {elapsed}
                        </span>
                      )}
                    </div>
                  </div>

                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface p-2.5 font-mono text-xs text-ink">
                    {a.message}
                  </pre>

                  {resolveErrors[a.id] && (
                    <p
                      role="alert"
                      className="min-w-0 break-words rounded-lg border border-danger/40 bg-danger-surface px-2.5 py-1.5 text-[11px] text-danger"
                    >
                      {resolveErrors[a.id]}
                    </p>
                  )}

                  {readOnly ? (
                    <div className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-ink-2">
                      Viewer role is read-only. An operator or admin must approve or deny this gate.
                    </div>
                  ) : a.options && a.options.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {a.options.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, true, opt)}
                          className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover"
                        >
                          {opt}
                        </button>
                      ))}
                      <button
                        type="button"
                        disabled={busyId === a.id}
                        onClick={() => resolve(a.id, false)}
                        className="rounded-lg border border-danger/40 bg-danger-surface px-3 py-1.5 text-xs font-semibold text-danger hover:opacity-90"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : a.kind === "agent_input" ? (
                    <div className="space-y-2">
                      <input
                        type="text"
                        value={inputValues[a.id] ?? ""}
                        onChange={(e) =>
                          setInputValues((prev) => ({ ...prev, [a.id]: e.target.value }))
                        }
                        placeholder={String(a.details?.placeholder || "Enter value...")}
                        className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs text-ink outline-none focus:border-accent"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, true, inputValues[a.id] ?? "")}
                          className="flex-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
                        >
                          Submit
                        </button>
                        <button
                          type="button"
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, false)}
                          className="rounded-lg border border-danger/40 bg-danger-surface px-3 py-1.5 text-xs font-semibold text-danger"
                        >
                          Deny
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {a.kind === "browser_install" && !canManageInstall && (
                        <p className="break-words text-[11px] text-ink-muted">
                          Installing the browser runtime affects the whole install, so it needs an unscoped token. You
                          can still deny this request.
                        </p>
                      )}
                      <div className="flex gap-2">
                        {(a.kind !== "browser_install" || canManageInstall) && (
                          <button
                            type="button"
                            disabled={busyId === a.id}
                            onClick={() => resolve(a.id, true)}
                            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                          >
                            <Check className="h-3.5 w-3.5" />
                            {a.kind === "browser_install" ? "Approve & Install" : "Allow Once"}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, false)}
                          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-danger/40 bg-danger-surface px-3 py-2 text-xs font-semibold text-danger hover:opacity-90 disabled:opacity-50"
                        >
                          <X className="h-3.5 w-3.5" />
                          Deny
                        </button>
                      </div>
                      {a.kind === "out_of_scope" && targetHost && (
                        <button
                          type="button"
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, true, undefined, true)}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
                        >
                          <Globe className="h-3.5 w-3.5 text-accent" />
                          Allow {targetHost} for Engagement
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
