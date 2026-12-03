import { useState } from "react";
import type { ApprovalRequest } from "@riftor/contracts";
import { AlertTriangle, Check, ShieldAlert, X } from "lucide-react";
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

  async function resolve(id: string, approved: boolean, value?: string) {
    setBusyId(id);
    try {
      const res = await apiFetch<{ approval: ApprovalRequest }>(`/api/approvals/${id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ approved, value }),
      });
      onResolved(res.approval);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-md flex-col border-l border-slate-800 bg-[#0d121b] shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-amber-400" />
            <h2 className="text-sm font-semibold tracking-wide text-slate-100">
              Pending Approvals ({pending.length})
            </h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {pending.length === 0 ? (
            <div className="rounded-lg border border-slate-800/80 bg-slate-900/40 p-6 text-center text-sm text-slate-400">
              No pending approval gates. Agents are clear to proceed.
            </div>
          ) : (
            pending.map((a) => (
              <div
                key={a.id}
                className="rounded-xl border border-amber-500/30 bg-amber-950/15 p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium uppercase text-amber-300">
                      <AlertTriangle className="h-3 w-3" />
                      {a.kind.replaceAll("_", " ")}
                    </span>
                    <h3 className="mt-1.5 text-sm font-semibold text-slate-100">{a.title}</h3>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">{a.sessionId}</span>
                </div>

                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-black/50 p-2.5 font-mono text-xs text-slate-300">
                  {a.message}
                </pre>

                {a.options && a.options.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {a.options.map((opt) => (
                      <button
                        key={opt}
                        disabled={busyId === a.id}
                        onClick={() => resolve(a.id, true, opt)}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-emerald-500 hover:bg-emerald-950/40"
                      >
                        {opt}
                      </button>
                    ))}
                    <button
                      disabled={busyId === a.id}
                      onClick={() => resolve(a.id, false)}
                      className="rounded-lg border border-rose-800/60 bg-rose-950/30 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-900/40"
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
                      className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 outline-none focus:border-rose-500"
                    />
                    <div className="flex gap-2">
                      <button
                        disabled={busyId === a.id}
                        onClick={() => resolve(a.id, true, inputValues[a.id] ?? "")}
                        className="flex-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                      >
                        Submit
                      </button>
                      <button
                        disabled={busyId === a.id}
                        onClick={() => resolve(a.id, false)}
                        className="rounded-lg border border-rose-800 bg-rose-950/50 px-3 py-1.5 text-xs font-semibold text-rose-300"
                      >
                        Deny
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <button
                      disabled={busyId === a.id}
                      onClick={() => resolve(a.id, true)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      <Check className="h-3.5 w-3.5" />
                      Approve
                    </button>
                    <button
                      disabled={busyId === a.id}
                      onClick={() => resolve(a.id, false)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-rose-700 bg-rose-950/60 px-3 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-900/60 disabled:opacity-50"
                    >
                      <X className="h-3.5 w-3.5" />
                      Deny
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
