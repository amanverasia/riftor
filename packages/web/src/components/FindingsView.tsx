import { useEffect, useRef, useState } from "react";
import type { AgentSession, Asset, AuthPrincipal, Engagement, Evidence, Finding, FindingSeverity, Machine } from "@riftor/contracts";
import { Download, FileCheck2, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { apiFetch } from "../api.ts";
import type { FindingsFilter } from "../lib/attentionQueue.ts";
import { EvidenceComparePanel } from "./EvidenceComparePanel.tsx";
import { FINDING_STATUSES, FindingReviewPanel, REVIEW_LABELS } from "./FindingReviewPanel.tsx";
import { ReportPreviewModal } from "./ReportPreviewModal.tsx";
import { useModalFocus } from "../lib/useModalFocus.ts";

interface Props {
  engagement: Engagement;
  findings: Finding[];
  evidence: Evidence[];
  chainValid: boolean;
  readOnly?: boolean;
  initialFindingId?: string | null;
  initialFilter?: FindingsFilter;
  /** Reports selection and filter changes so the parent can persist them (URL, tab switches). */
  onViewStateChange?: (state: { findingId: string | null } & Required<Omit<FindingsFilter, "exactSeverity">>) => void;
  sessions?: AgentSession[];
  machines?: Machine[];
  assets?: Asset[];
  onFindingUpserted: (f: Finding) => void;
  onFindingDeleted: (id: string) => void;
}

function initialSeverity(filter?: FindingsFilter): string {
  if (!filter?.severity) return "";
  if (filter.exactSeverity) return filter.severity;
  return filter.severity === "high" ? "high_risk" : filter.severity;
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
  readOnly: providedReadOnly,
  initialFindingId,
  initialFilter,
  sessions = [],
  machines = [],
  assets = [],
  onFindingUpserted,
  onFindingDeleted,
  onViewStateChange,
}: Props) {
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(initialFindingId ?? null);
  const [search, setSearch] = useState(initialFilter?.q ?? "");
  const [reviewFilter, setReviewFilter] = useState(initialFilter?.reviewState ?? "");
  const [severityFilter, setSeverityFilter] = useState(initialSeverity(initialFilter));
  const [statusFilter, setStatusFilter] = useState(initialFilter?.status ?? "");
  const [assetFilter, setAssetFilter] = useState("");
  const [fetchedReadOnly, setFetchedReadOnly] = useState(true);
  const readOnly = providedReadOnly ?? fetchedReadOnly;

  useEffect(() => {
    if (providedReadOnly !== undefined) return;
    let active = true;
    apiFetch<{ principal: AuthPrincipal }>("/api/auth/me").then(({ principal }) => {
      if (active) setFetchedReadOnly(principal.role === "viewer");
    }).catch(() => {
      if (active) setFetchedReadOnly(true);
    });
    return () => { active = false; };
  }, [providedReadOnly, engagement.id]);

  useEffect(() => {
    setSelectedFindingId(initialFindingId ?? null);
  }, [initialFindingId]);

  useEffect(() => {
    setReviewFilter(initialFilter?.reviewState ?? "");
    setSeverityFilter(initialSeverity(initialFilter));
    setStatusFilter(initialFilter?.status ?? "");
    setSearch(initialFilter?.q ?? "");
  }, [initialFilter]);

  useEffect(() => {
    onViewStateChange?.({
      findingId: selectedFindingId,
      reviewState: reviewFilter,
      severity: severityFilter,
      status: statusFilter,
      q: search,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFindingId, reviewFilter, severityFilter, statusFilter, search]);

  const query = search.trim().toLocaleLowerCase();
  const matching = findings.filter((finding) =>
    (!query || [finding.title, finding.endpoint, finding.cwe, finding.description, ...finding.tags]
      .some((value) => value?.toLocaleLowerCase().includes(query))) &&
    (!reviewFilter || (finding.reviewState ?? "needs_review") === reviewFilter) &&
    (!severityFilter || finding.severity === severityFilter ||
      (severityFilter === "high_risk" && ["critical", "high"].includes(finding.severity))) &&
    (!statusFilter || finding.status === statusFilter) &&
    (!assetFilter || finding.assetIds.includes(assetFilter)),
  );
  const selected = matching.find((finding) => finding.id === selectedFindingId);
  const assetChoices = new Map(assets.map((asset) => [asset.id, asset.value]));
  for (const finding of findings) {
    for (const id of finding.assetIds) if (!assetChoices.has(id)) assetChoices.set(id, finding.endpoint || id);
  }
  const [showAdd, setShowAdd] = useState(false);
  const addFindingRef = useRef<HTMLFormElement>(null);
  useModalFocus(showAdd && !readOnly, addFindingRef);
  const [showReport, setShowReport] = useState(false);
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
    setSelectedFindingId(res.finding.id);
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
    if (selected?.id === id) setSelectedFindingId(null);
  }

  async function saveFinding(id: string, change: Partial<Pick<Finding, "reviewState" | "reviewRationale" | "status">>) {
    const { finding } = await apiFetch<{ finding: Finding }>(
      `/api/engagements/${engagement.id}/findings/${id}`,
      { method: "PATCH", body: JSON.stringify(change) },
    );
    onFindingUpserted(finding);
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
            title="SHA-256 checks the integrity of evidence records stored in Riftor’s database."
            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] ${
              chainValid
                ? "border-accent/35 bg-accent-surface text-accent-ink"
                : "border-danger/35 bg-danger-surface text-danger"
            }`}
          >
            <FileCheck2 className="h-3 w-3" />
            Stored evidence chain: {chainValid ? `Verified (${evidence.length} records)` : "Integrity alert"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {readOnly && <span className="rounded border border-border px-2 py-0.5 text-xs text-ink-2">Viewer · read-only</span>}
          <button type="button" onClick={() => setShowReport(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-hover">
            <Download className="h-3 w-3" />
            Export report
          </button>
          {!readOnly && <button
            onClick={() => setShowAdd(true)}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Finding
          </button>}
        </div>
      </div>

      <div className={`min-w-0 flex-wrap gap-2 rounded-xl border border-border bg-surface p-3 ${selected ? "hidden lg:flex" : "flex"}`}>
        <input aria-label="Search findings" placeholder="Search findings" value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-full min-w-0 rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink sm:w-auto sm:min-w-48 sm:flex-1" />
        <FindingFilter label="Review state" value={reviewFilter} change={setReviewFilter} options={Object.entries(REVIEW_LABELS)} />
        <FindingFilter label="Severity" value={severityFilter} change={setSeverityFilter} options={[["high_risk", "Critical and high"], ...Object.keys(SEV_COLOR).map((value): [string, string] => [value, value])]} />
        <FindingFilter label="Status" value={statusFilter} change={setStatusFilter} options={FINDING_STATUSES.map((value) => [value, value])} />
        <FindingFilter label="Asset" value={assetFilter} change={setAssetFilter} options={[...assetChoices]} />
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 overflow-hidden lg:grid-cols-5">
        <div className={`min-w-0 divide-y divide-border-soft overflow-y-auto rounded-xl border border-border bg-surface shadow-xs lg:col-span-2 ${selected ? "hidden lg:block" : ""}`}>
          {matching.length === 0 ? (
            <div className="p-6 text-center text-xs text-ink-muted">{findings.length ? "No findings match the filters." : "No findings logged yet."}</div>
          ) : (
            matching.map((f) => (
              <button
                key={f.id}
                onClick={() => setSelectedFindingId(f.id)}
                className={`w-full px-4 py-3 text-left transition ${
                  selected?.id === f.id ? "bg-accent-surface/60" : "hover:bg-surface-hover"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${SEV_COLOR[f.severity]}`}>
                    {f.severity}
                  </span>
                  <span className="font-mono text-[11px] text-ink-muted">
                    #{f.number} · {f.status} · {REVIEW_LABELS[f.reviewState ?? "needs_review"]}
                  </span>
                </div>
                <div className="mt-1.5 break-words text-sm font-semibold text-ink">{f.title}</div>
                {f.endpoint && (
                  <div className="mt-0.5 truncate font-mono text-[11px] text-ink-2">{f.endpoint}</div>
                )}
              </button>
            ))
          )}
        </div>

        <div className={`min-w-0 overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-3 ${selected ? "" : "hidden lg:block"}`}>
          {selected ? (
            <div className="min-w-0 space-y-4 break-words">
              <button type="button" onClick={() => setSelectedFindingId(null)}
                className="rounded-lg border border-border px-2 py-1.5 text-xs text-ink lg:hidden">
                Back to Findings
              </button>
              <div className="flex min-w-0 items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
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
                {!readOnly && <button
                  type="button"
                  aria-label="Delete finding"
                  onClick={() => deleteFinding(selected.id)}
                  className="shrink-0 rounded-lg border border-danger/35 p-1.5 text-danger hover:bg-danger-surface"
                >
                  <Trash2 className="h-4 w-4" />
                </button>}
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

              <FindingReviewPanel finding={selected} readOnly={readOnly} save={(change) => saveFinding(selected.id, change)} />
              <EvidenceComparePanel key={selected.id} evidence={selectedEvidence} sessions={sessions} machines={machines} />
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center text-xs text-ink-muted">
              <ShieldAlert className="mb-2 h-8 w-8 text-ink-muted/50" />
              Select a finding to inspect details & evidence.
            </div>
          )}
        </div>
      </div>

      {showReport && <ReportPreviewModal engagement={engagement} readOnly={readOnly} close={() => setShowReport(false)} />}
      {showAdd && !readOnly && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={addFindingRef}
            role="dialog"
            aria-modal="true"
            aria-label="Add security finding"
            onKeyDown={(event) => { if (event.key === "Escape") setShowAdd(false); }}
            onSubmit={addFinding}
            className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 className="text-sm font-bold text-ink">Add Security Finding</h3>
            <div className="grid grid-cols-3 gap-3">
              <label className="col-span-2 text-xs font-medium text-ink-2">
                Title
                <input
                  required
                  autoFocus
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


function FindingFilter({ label, value, change, options }: {
  label: string;
  value: string;
  change: (value: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <select aria-label={label} value={value} onChange={(event) => change(event.target.value)}
      className="min-w-0 max-w-full rounded-lg border border-border bg-canvas p-1.5 text-xs text-ink">
      <option value="">{label}: All</option>
      {options.map(([key, title]) => <option key={key} value={key}>{title}</option>)}
    </select>
  );
}
