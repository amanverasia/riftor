import { useEffect, useRef, useState } from "react";
import type { CaidoRequestSummary, CaidoStatus, Engagement, Finding } from "@riftor/contracts";
import { Activity, Paperclip, Search } from "lucide-react";
import { apiFetch } from "../api.ts";
import { useAsyncAction } from "../lib/asyncAction.ts";
import { ActionError } from "./ActionError.tsx";

interface Props {
  engagement: Engagement;
  findings: Finding[];
  /** Viewer tokens can browse captured traffic but not reconfigure Caido or attach evidence. */
  readOnly?: boolean;
}

export function CaidoView({ engagement, findings, readOnly = false }: Props) {
  const [status, setStatus] = useState<CaidoStatus | null>(null);
  const [urlInput, setUrlInput] = useState("http://127.0.0.1:8080");
  const [tokenInput, setTokenInput] = useState("");
  const [filter, setFilter] = useState("");
  const [requests, setRequests] = useState<CaidoRequestSummary[]>([]);
  const [selectedReq, setSelectedReq] = useState<CaidoRequestSummary | null>(null);
  const [targetFindingId, setTargetFindingId] = useState(findings[0]?.id ?? "");
  const [notice, setNotice] = useState<string | null>(null);
  const connecting = useAsyncAction();
  const browsing = useAsyncAction();
  const attaching = useAsyncAction();
  /** The request clicked last. Slower answers for earlier clicks must not replace it. */
  const wantedRequestId = useRef<string | null>(null);

  /** Without `expected`, Caido may just not be in use, which is no reason for an error. */
  async function showStatus(next: CaidoStatus, expected: boolean) {
    setStatus(next);
    if (!next.connected) {
      if (expected && next.error) throw new Error(next.error);
      return;
    }
    const list = await apiFetch<{ requests: CaidoRequestSummary[] }>("/api/caido/requests?limit=30");
    setRequests(list.requests);
  }

  useEffect(() => {
    void connecting.run(async () => {
      const current = await apiFetch<CaidoStatus>("/api/caido/status");
      if (current.url) setUrlInput(current.url);
      await showStatus(current, current.configured);
    });
  }, []);

  function saveConfig(e: React.FormEvent) {
    e.preventDefault();
    void connecting.run(async () => {
      const res = await apiFetch<{ status: CaidoStatus }>("/api/caido/config", {
        method: "PUT",
        body: JSON.stringify({ url: urlInput, ...(tokenInput ? { token: tokenInput } : {}) }),
      });
      setTokenInput("");
      await showStatus(res.status, true);
    });
  }

  function searchRequests(e: React.FormEvent) {
    e.preventDefault();
    void browsing.run(async () => {
      const list = await apiFetch<{ requests: CaidoRequestSummary[] }>(
        `/api/caido/requests?filter=${encodeURIComponent(filter)}&limit=40`,
      );
      setRequests(list.requests);
    });
  }

  function inspectRequest(id: string) {
    wantedRequestId.current = id;
    void browsing.run(async () => {
      const res = await apiFetch<{ request: CaidoRequestSummary }>(`/api/caido/requests/${id}`);
      if (wantedRequestId.current === id) setSelectedReq(res.request);
    }, id);
  }

  function attachEvidence() {
    if (!selectedReq) return;
    void attaching.run(async () => {
      await apiFetch(`/api/caido/requests/${selectedReq.id}/attach`, {
        method: "POST",
        body: JSON.stringify({
          engagementId: engagement.id,
          findingId: targetFindingId || undefined,
          title: `Caido: ${selectedReq.method} ${selectedReq.host}${selectedReq.path}`,
        }),
      });
      setNotice("Attached request/response to Evidence Vault.");
      setTimeout(() => setNotice(null), 2500);
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {readOnly ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface p-4">
          <Activity className={`h-4 w-4 ${status?.connected ? "text-accent" : "text-ink-muted"}`} />
          <span className="text-xs font-semibold text-ink">
            Caido {status?.connected ? `Connected (${status.activeProjectName || "ready"})` : "Disconnected"}
          </span>
          <span className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
            Viewer · read-only
          </span>
        </div>
      ) : (
      <form
        onSubmit={saveConfig}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface p-4"
      >
        <div className="mr-2 flex items-center gap-2">
          <Activity className={`h-4 w-4 ${status?.connected ? "text-accent" : "text-ink-muted"}`} />
          <span className="text-xs font-semibold text-ink">
            Caido {status?.connected ? `Connected (${status.activeProjectName || "ready"})` : "Disconnected"}
          </span>
        </div>
        <label className="min-w-48 flex-1 text-xs font-medium text-ink-2">
          Caido URL
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
          />
        </label>
        <label className="min-w-48 flex-1 text-xs font-medium text-ink-2">
          Bearer Token (stored 0600 locally)
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={status?.configured ? "•••••••• (saved)" : "Paste Caido token"}
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
          />
        </label>
        <button
          type="submit"
          disabled={connecting.busy}
          className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
        >
          {connecting.busy ? "Connecting..." : "Save & Connect"}
        </button>
      </form>
      )}
      <ActionError prefix="Not connected" message={connecting.error} />

      <div className="grid gap-4 lg:grid-cols-5">
        <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-surface lg:col-span-2">
          <form onSubmit={searchRequests} className="flex gap-2 border-b border-border p-3">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="HTTPQL filter"
              placeholder='HTTPQL filter e.g. req.host.eq:"example.com"'
              className="flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
            />
            <button
              type="submit"
              aria-label="Search captured requests"
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-3 py-1.5 text-xs text-ink hover:bg-surface-hover"
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          </form>
          <ActionError prefix="Could not search captured requests" message={browsing.error} />
          <div className="max-h-72 flex-1 divide-y divide-border-soft overflow-y-auto">
            {requests.length === 0 ? (
              <div className="p-6 text-center text-xs text-ink-muted">
                {status?.connected ? "No requests matched." : "Connect Caido to browse captured HTTP traffic."}
              </div>
            ) : (
              requests.map((r) => (
                <div key={r.id}>
                <button
                  type="button"
                  onClick={() => inspectRequest(r.id)}
                  className={`w-full px-3 py-2 text-left text-xs ${
                    selectedReq?.id === r.id ? "bg-accent-surface" : "hover:bg-surface-hover"
                  }`}
                >
                  <div className="flex items-center justify-between font-mono">
                    <span className="font-semibold text-info">{r.method}</span>
                    <span className="text-ink-muted">{r.statusCode ?? "-"}</span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-ink">
                    {r.host}
                    {r.path}
                  </div>
                </button>
                <ActionError prefix="Could not load this request" message={browsing.errorFor(r.id)} />
                </div>
              ))
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-surface p-4 lg:col-span-3">
          {selectedReq ? (
            <div className="flex h-full flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-all font-mono text-xs font-semibold text-ink">
                  {selectedReq.method} {selectedReq.host}
                  {selectedReq.path}
                </span>
                {!readOnly && <div className="flex items-center gap-2">
                  <select
                    value={targetFindingId}
                    onChange={(e) => setTargetFindingId(e.target.value)}
                    className="rounded border border-border bg-canvas px-2 py-1 text-xs text-ink"
                  >
                    <option value="">Attach standalone</option>
                    {findings.map((f) => (
                      <option key={f.id} value={f.id}>
                        #{f.number} {f.title}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={attaching.busy}
                    onClick={attachEvidence}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg disabled:opacity-50"
                  >
                    <Paperclip className="h-3.5 w-3.5" />
                    Attach Evidence
                  </button>
                </div>}
              </div>
              {notice && <div className="text-xs font-medium text-accent">{notice}</div>}
              <ActionError prefix="Could not attach the evidence" message={attaching.error} />
              <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-2">
                <pre className="max-h-64 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-code-bg p-3 font-mono text-[11px] text-ink">
                  {selectedReq.rawRequest || "(no raw request)"}
                </pre>
                <pre className="max-h-64 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-code-bg p-3 font-mono text-[11px] text-ink-2">
                  {selectedReq.rawResponse || "(no raw response)"}
                </pre>
              </div>
            </div>
          ) : (
            <div className="flex h-40 items-center justify-center text-xs text-ink-muted">
              Select a captured request to inspect raw HTTP and attach to findings.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
