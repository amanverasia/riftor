import { useEffect, useState } from "react";
import type { Engagement, Evidence, Finding, FindingSeverity } from "@riftor/contracts";
import { Download, FileCheck2, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  engagement: Engagement;
  findings: Finding[];
  evidence: Evidence[];
  chainValid: boolean;
  readOnly?: boolean;
  initialFindingId?: string | null;
  initialFilter?: { reviewState?: string; severity?: string };
  onFindingUpserted: (f: Finding) => void;
  onFindingDeleted: (id: string) => void;
}

const SEV_COLOR: Record<FindingSeverity, string> = {
  critical: "border-danger/40 bg-danger-surface text-danger",
  high: "border-danger/30 bg-danger-surface text-danger",
  medium: "border-warn/35 bg-warn-surface text-warn",
  low: "border-info/35 bg-info-surface text-info",
  info: "border-border bg-surface-hover text-ink-2",
};

export function FindingsView({
  engagement,
  findings,
  evidence,
  chainValid,
  readOnly = false,
  initialFindingId,
  initialFilter,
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

  useEffect(() => {
    if (initialFindingId) {
      const target = findings.find((f) => f.id === initialFindingId);
      if (target) setSelected(target);
      return;
    }
    if (initialFilter?.severity) {
      const match = findings.find(
        (f) => f.severity === "critical" || f.severity === initialFilter.severity,
      );
      if (match) setSelected(match);
    }
  }, [initialFindingId, initialFilter, findings]);

  useEffect(() => {
    if (!showAdd) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowAdd(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showAdd]);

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
    <div className="flex h-full w-full min-w-0 flex-col gap-3 overflow-hidden">
      {/* Top bar: Severity summary & Export */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface px-4 py-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {(["critical", "high", "medium", "low", "info"] as const).map((sev) => (
            <span key={sev} className={`rounded border px-2 py-0.5 font-mono uppercase ${SEV_COLOR[sev]}`}>
              {sev[0]}: {counts[sev]}
            </span>
          ))}
          <span
            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] ${
              chainValid
                ? "border-accent/35 bg-accent-surface text-accent-ink"
                : "border-danger/35 bg-danger-surface text-danger"
            }`}
          >
            <FileCheck2 className="h-3 w-3" />
            SHA-256 Chain: {chainValid ? "VERIFIED" : "BROKEN"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {readOnly && (
            <span className="rounded-full border border-border bg-canvas px-2.5 py-0.5 text-[11px] font-semibold text-ink-2">
              Viewer · read-only
            </span>
          )}
          {(["markdown", "hackerone", "json", "sarif"] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              onClick={() => downloadReport(fmt)}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-hover"
            >
              <Download className="h-3 w-3" />
              {fmt}
            </button>
          ))}
          {!readOnly && (
            <button
              type="button"
              onClick={() => setShowAdd(true)}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Finding
            </button>
          )}
        </div>
      </div>

      {/* Split view */}
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-5">
        <div className="min-w-0 divide-y divide-border-soft overflow-y-auto rounded-xl border border-border bg-surface shadow-xs lg:col-span-2">
          {findings.length === 0 ? (
            <div className="p-6 text-center text-xs text-ink-muted">No findings logged yet.</div>
          ) : (
            findings.map((f) => (
              <button
                key={f.id}
                onClick={() => setSelected(f)}
                className={`w-full px-4 py-3 text-left transition ${
                  selected?.id === f.id ? "bg-accent-surface/60" : "hover:bg-surface-hover"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${SEV_COLOR[f.severity]}`}>
                    {f.severity}
                  </span>
                  <span className="font-mono text-[11px] text-ink-muted">
                    #{f.number} · {f.status}
                  </span>
                </div>
                <div className="mt-1.5 text-sm font-semibold text-ink">{f.title}</div>
                {f.endpoint && (
                  <div className="mt-0.5 truncate font-mono text-[11px] text-ink-2">{f.endpoint}</div>
                )}
              </button>
            ))
          )}
        </div>

        <div className="min-w-0 overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-3">
          {selected ? (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className={`rounded border px-2 py-0.5 font-mono text-xs font-semibold uppercase ${SEV_COLOR[selected.severity]}`}>
                      {selected.severity}
                    </span>
                    <span className="font-mono text-xs text-ink-muted">#{selected.number}</span>
                    {selected.cwe && <span className="font-mono text-xs text-ink-muted">{selected.cwe}</span>}
                    {selected.cvss && <span className="font-mono text-xs text-ink-muted">CVSS {selected.cvss}</span>}
                  </div>
                  <h3 className="mt-2 text-base font-bold text-ink">{selected.title}</h3>
                  {selected.endpoint && (
                    <div className="mt-1 break-all font-mono text-xs text-info">{selected.endpoint}</div>
                  )}
                </div>
                {!readOnly && (
                  <button
                    type="button"
                    aria-label="Delete finding"
                    onClick={() => deleteFinding(selected.id)}
                    className="shrink-0 rounded-lg border border-danger/35 p-1.5 text-danger hover:bg-danger-surface"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="space-y-2 text-xs text-ink-2">
                <h4 className="font-bold uppercase tracking-wider text-ink-muted">Description</h4>
                <p className="whitespace-pre-wrap leading-relaxed text-ink">
                  {selected.description || "(none)"}
                </p>
              </div>

              {selected.steps.length > 0 && (
                <div className="space-y-1.5 text-xs text-ink">
                  <h4 className="font-bold uppercase tracking-wider text-ink-muted">Steps to Reproduce</h4>
                  <ol className="list-decimal space-y-1 pl-4">
                    {selected.steps.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ol>
                </div>
              )}

              {selected.impact && (
                <div className="space-y-1 text-xs text-ink">
                  <h4 className="font-bold uppercase tracking-wider text-ink-muted">Impact</h4>
                  <p className="whitespace-pre-wrap">{selected.impact}</p>
                </div>
              )}

              {selected.remediation && (
                <div className="space-y-1 text-xs text-ink">
                  <h4 className="font-bold uppercase tracking-wider text-ink-muted">Remediation</h4>
                  <p className="whitespace-pre-wrap">{selected.remediation}</p>
                </div>
              )}

              <div className="space-y-2 border-t border-border-soft pt-3">
                <h4 className="text-xs font-bold uppercase tracking-wider text-ink-muted">
                  Evidence Receipts ({selectedEvidence.length})
                </h4>
                {selectedEvidence.map((ev) => (
                  <div key={ev.id} className="min-w-0 space-y-2 overflow-hidden rounded-lg border border-border-soft bg-canvas p-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-ink">{ev.title}</span>
                      <span className="font-mono text-[10px] text-accent">
                        sha256:{ev.sha256.slice(0, 12)}
                      </span>
                    </div>
                    {ev.curlCommand && (
                      <pre className="max-w-full overflow-x-auto break-words rounded border border-border-soft bg-code-bg p-2 font-mono text-[11px] text-info">
                        {ev.curlCommand}
                      </pre>
                    )}
                    {(ev.rawRequest || ev.rawResponse) && (
                      <pre className="max-h-48 max-w-full overflow-auto whitespace-pre-wrap break-words rounded border border-border-soft bg-code-bg p-2 font-mono text-[11px] text-ink">
                        {[ev.rawRequest, ev.rawResponse].filter(Boolean).join("\n\n---\n\n")}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center text-xs text-ink-muted">
              <ShieldAlert className="mb-2 h-8 w-8 text-ink-muted/50" />
              Select a finding to inspect details & evidence.
            </div>
          )}
        </div>
      </div>

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            onSubmit={addFinding}
            className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 className="text-sm font-bold text-ink">Add Security Finding</h3>
            <div className="grid grid-cols-3 gap-3">
              <label className="col-span-2 text-xs font-medium text-ink-2">
                Title
                <input
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              </label>
              <label className="text-xs font-medium text-ink-2">
                Severity
                <select
                  value={severity}
                  onChange={(e) => setSeverity(e.target.value as FindingSeverity)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="critical">critical</option>
                  <option value="high">high</option>
                  <option value="medium">medium</option>
                  <option value="low">low</option>
                  <option value="info">info</option>
                </select>
              </label>
            </div>
            <label className="block text-xs font-medium text-ink-2">
              Endpoint / Asset
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
              />
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Description
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Impact
              <input
                value={impact}
                onChange={(e) => setImpact(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Remediation
              <input
                value={remediation}
                onChange={(e) => setRemediation(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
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
