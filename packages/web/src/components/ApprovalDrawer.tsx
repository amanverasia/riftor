import { useState } from "react";
import type { ApprovalRequest } from "@riftor/contracts";
import { AlertTriangle, Check, Globe, ShieldAlert, X } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  approvals: ApprovalRequest[];
  open: boolean;
  onClose: () => void;
  onResolved: (approval: ApprovalRequest) => void;
}

export function ApprovalDrawer({ approvals, open, onClose, onResolved }: Props) {
  const pending = approvals.filter((a) => a.status === "pending");
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!open) return null;

  async function resolve(
    id: string,
    approved: boolean,
    value?: string,
    allowHostForEngagement = false,
  ) {
    setBusyId(id);
    try {
      const res = await apiFetch<{ approval: ApprovalRequest }>(`/api/approvals/${id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ approved, value, allowHostForEngagement }),
      });
      onResolved(res.approval);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-md flex-col border-l border-border bg-surface shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-warn" />
            <h2 className="text-sm font-bold text-ink">Pending Approvals ({pending.length})</h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {pending.length === 0 ? (
            <div className="rounded-xl border border-border bg-canvas p-6 text-center text-sm text-ink-muted">
              No pending approval gates. Agents are clear to proceed.
            </div>
          ) : (
            pending.map((a) => {
              const targetHost = typeof a.details?.host === "string" ? a.details.host : "";
              return (
                <div
                  key={a.id}
                  className="rounded-xl border border-warn/30 bg-warn-surface p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="inline-flex items-center gap-1 rounded bg-surface px-2 py-0.5 text-[10px] font-bold uppercase text-warn border border-warn/25">
                        <AlertTriangle className="h-3 w-3" />
                        {a.kind.replaceAll("_", " ")}
                      </span>
                      <h3 className="mt-1.5 text-sm font-bold text-ink">{a.title}</h3>
                    </div>
                    <span className="font-mono text-[11px] text-ink-muted">{a.sessionId}</span>
                  </div>

                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-2.5 font-mono text-xs text-ink">
                    {a.message}
                  </pre>

                  {a.options && a.options.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {a.options.map((opt) => (
                        <button
                          key={opt}
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, true, opt)}
                          className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover"
                        >
                          {opt}
                        </button>
                      ))}
                      <button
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
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, true, inputValues[a.id] ?? "")}
                          className="flex-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
                        >
                          Submit
                        </button>
                        <button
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
                      <div className="flex gap-2">
                        <button
                          disabled={busyId === a.id}
                          onClick={() => resolve(a.id, true)}
                          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" />
                          Allow Once
                        </button>
                        <button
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
