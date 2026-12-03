import { useState } from "react";
import type { Engagement, Evidence, Finding, FindingSeverity } from "@riftor/contracts";
import { Download, FileCheck2, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  engagement: Engagement;
  findings: Finding[];
  evidence: Evidence[];
  chainValid: boolean;
  onFindingUpserted: (f: Finding) => void;
  onFindingDeleted: (id: string) => void;
}

const SEV_COLOR: Record<FindingSeverity, string> = {
  critical: "border-rose-500/40 bg-rose-950/50 text-rose-300",
  high: "border-orange-500/40 bg-orange-950/50 text-orange-300",
  medium: "border-amber-500/40 bg-amber-950/50 text-amber-300",
  low: "border-sky-500/40 bg-sky-950/50 text-sky-300",
  info: "border-slate-700 bg-slate-800/70 text-slate-300",
};

export function FindingsView({
  engagement,
  findings,
  evidence,
  chainValid,
  onFindingUpserted,
  onFindingDeleted,
}: Props) {
  const [selected, setSelected] = useState<Finding | null>(findings[0] ?? null);
  const [showAdd, setShowAdd] = useState(false);
  const [title, setTitle] = useState("");
  const [severity, setSeverity] = useState<FindingSeverity>("medium");
  const [endpoint, setEndpoint] = useState("");
  const [description, setDescription] = useState("");
  const [impact, setImpact] = useState("");
  const [remediation, setRemediation] = useState("");

  async function addFinding(e: React.FormEvent) {
    e.preventDefault();
    const res = await apiFetch<{ finding: Finding }>(`/api/engagements/${engagement.id}/findings`, {
      method: "POST",
      body: JSON.stringify({ title, severity, endpoint, description, impact, remediation }),
    });
    onFindingUpserted(res.finding);
    setSelected(res.finding);
    setShowAdd(false);
    setTitle("");
    setEndpoint("");
    setDescription("");
    setImpact("");
    setRemediation("");
  }

  async function deleteFinding(id: string) {
    await apiFetch(`/api/engagements/${engagement.id}/findings/${id}`, { method: "DELETE" });
    onFindingDeleted(id);
    if (selected?.id === id) setSelected(null);
  }

  async function downloadReport(format: "markdown" | "hackerone" | "json" | "sarif") {
    const res = await apiFetch<{ content: string }>(
      `/api/engagements/${engagement.id}/report?format=${format}`,
    );
    const blob = new Blob([res.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${engagement.slug}-${format}.${format === "json" || format === "sarif" ? "json" : "md"}`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const counts = {
    critical: findings.filter((f) => f.severity === "critical").length,
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
    low: findings.filter((f) => f.severity === "low").length,
    info: findings.filter((f) => f.severity === "info").length,
  };

  const selectedEvidence = selected
    ? evidence.filter((e) => e.findingId === selected.id || selected.evidenceIds.includes(e.id))
    : [];

  return (
    <div className="flex h-full flex-col gap-3">
      {/* Top bar: Severity summary & Export */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#0d121b] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {(["critical", "high", "medium", "low", "info"] as const).map((sev) => (
            <span key={sev} className={`rounded border px-2 py-0.5 font-mono uppercase ${SEV_COLOR[sev]}`}>
              {sev[0]}: {counts[sev]}
            </span>
          ))}
          <span
            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] ${
              chainValid
                ? "border-emerald-700/50 bg-emerald-950/30 text-emerald-300"
                : "border-rose-700/50 bg-rose-950/30 text-rose-300"
            }`}
          >
            <FileCheck2 className="h-3 w-3" />
            SHA-256 Chain: {chainValid ? "VERIFIED" : "BROKEN"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(["markdown", "hackerone", "json", "sarif"] as const).map((fmt) => (
            <button
              key={fmt}
              onClick={() => downloadReport(fmt)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
            >
              <Download className="h-3 w-3" />
              {fmt}
            </button>
          ))}
          <button
            onClick={() => setShowAdd(true)}
            className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-500"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Finding
          </button>
        </div>
      </div>

      {/* Split view */}
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-5">
        <div className="divide-y divide-slate-800/70 overflow-y-auto rounded-xl border border-slate-800 bg-[#0d121b] lg:col-span-2">
          {findings.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No findings logged yet.
            </div>
          ) : (
            findings.map((f) => (
              <button
                key={f.id}
                onClick={() => setSelected(f)}
                className={`w-full px-4 py-3 text-left transition ${
                  selected?.id === f.id ? "bg-slate-800/70" : "hover:bg-slate-900/60"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${SEV_COLOR[f.severity]}`}>
                    {f.severity}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500">#{f.number} · {f.status}</span>
                </div>
                <div className="mt-1.5 text-sm font-medium text-slate-100">{f.title}</div>
                {f.endpoint && (
                  <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">{f.endpoint}</div>
                )}
              </button>
            ))
          )}
        </div>

        <div className="overflow-y-auto rounded-xl border border-slate-800 bg-[#0d121b] p-4 lg:col-span-3">
          {selected ? (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className={`rounded border px-2 py-0.5 font-mono text-xs uppercase ${SEV_COLOR[selected.severity]}`}>
                      {selected.severity}
                    </span>
                    <span className="font-mono text-xs text-slate-400">#{selected.number}</span>
                    {selected.cwe && <span className="font-mono text-xs text-slate-400">{selected.cwe}</span>}
                    {selected.cvss && <span className="font-mono text-xs text-slate-400">CVSS {selected.cvss}</span>}
                  </div>
                  <h3 className="mt-2 text-base font-semibold text-slate-100">{selected.title}</h3>
                  {selected.endpoint && (
                    <div className="mt-1 font-mono text-xs text-sky-300">{selected.endpoint}</div>
                  )}
                </div>
                <button
                  onClick={() => deleteFinding(selected.id)}
                  className="rounded-lg border border-rose-800/60 p-1.5 text-rose-400 hover:bg-rose-950/40"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>

              <div className="space-y-2 text-xs text-slate-300">
                <h4 className="font-semibold uppercase tracking-wider text-slate-400">Description</h4>
                <p className="whitespace-pre-wrap leading-relaxed">{selected.description || "(none)"}</p>
              </div>

              {selected.steps.length > 0 && (
                <div className="space-y-1.5 text-xs text-slate-300">
                  <h4 className="font-semibold uppercase tracking-wider text-slate-400">Steps to Reproduce</h4>
                  <ol className="list-decimal space-y-1 pl-4">
                    {selected.steps.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ol>
                </div>
              )}

              {selected.impact && (
                <div className="space-y-1 text-xs text-slate-300">
                  <h4 className="font-semibold uppercase tracking-wider text-slate-400">Impact</h4>
                  <p className="whitespace-pre-wrap">{selected.impact}</p>
                </div>
              )}

              {selected.remediation && (
                <div className="space-y-1 text-xs text-slate-300">
                  <h4 className="font-semibold uppercase tracking-wider text-slate-400">Remediation</h4>
                  <p className="whitespace-pre-wrap">{selected.remediation}</p>
                </div>
              )}

              <div className="space-y-2 border-t border-slate-800 pt-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Evidence Receipts ({selectedEvidence.length})
                </h4>
                {selectedEvidence.map((ev) => (
                  <div key={ev.id} className="rounded-lg border border-slate-800 bg-slate-900/50 p-3 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-200">{ev.title}</span>
                      <span className="font-mono text-[10px] text-emerald-400">sha256:{ev.sha256.slice(0, 12)}</span>
                    </div>
                    {ev.curlCommand && (
                      <pre className="overflow-x-auto rounded bg-black/50 p-2 font-mono text-[11px] text-sky-300">
                        {ev.curlCommand}
                      </pre>
                    )}
                    {(ev.rawRequest || ev.rawResponse) && (
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-black/50 p-2 font-mono text-[11px] text-slate-300">
                        {[ev.rawRequest, ev.rawResponse].filter(Boolean).join("\n\n---\n\n")}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center text-xs text-slate-500">
              <ShieldAlert className="mb-2 h-8 w-8 text-slate-700" />
              Select a finding to inspect details & evidence.
            </div>
          )}
        </div>
      </div>

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={addFinding}
            className="w-full max-w-lg space-y-3 rounded-xl border border-slate-800 bg-[#0f1520] p-5"
          >
            <h3 className="text-sm font-semibold text-slate-100">Add Security Finding</h3>
            <div className="grid grid-cols-3 gap-3">
              <label className="col-span-2 text-xs text-slate-400">
                Title
                <input
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                />
              </label>
              <label className="text-xs text-slate-400">
                Severity
                <select
                  value={severity}
                  onChange={(e) => setSeverity(e.target.value as FindingSeverity)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                >
                  <option value="critical">critical</option>
                  <option value="high">high</option>
                  <option value="medium">medium</option>
                  <option value="low">low</option>
                  <option value="info">info</option>
                </select>
              </label>
            </div>
            <label className="block text-xs text-slate-400">
              Endpoint / Asset
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <label className="block text-xs text-slate-400">
              Description
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <label className="block text-xs text-slate-400">
              Impact
              <input
                value={impact}
                onChange={(e) => setImpact(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <label className="block text-xs text-slate-400">
              Remediation
              <input
                value={remediation}
                onChange={(e) => setRemediation(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white"
              >
                Save Finding
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
