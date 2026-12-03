import { useEffect, useState } from "react";
import type { CaidoRequestSummary, CaidoStatus, Engagement, Finding } from "@riftor/contracts";
import { Activity, Paperclip, Search } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  engagement: Engagement;
  findings: Finding[];
}

export function CaidoView({ engagement, findings }: Props) {
  const [status, setStatus] = useState<CaidoStatus | null>(null);
  const [urlInput, setUrlInput] = useState("http://127.0.0.1:8080");
  const [tokenInput, setTokenInput] = useState("");
  const [filter, setFilter] = useState("");
  const [requests, setRequests] = useState<CaidoRequestSummary[]>([]);
  const [selectedReq, setSelectedReq] = useState<CaidoRequestSummary | null>(null);
  const [targetFindingId, setTargetFindingId] = useState(findings[0]?.id ?? "");
  const [notice, setNotice] = useState<string | null>(null);

  async function refreshStatus() {
    const s = await apiFetch<CaidoStatus>("/api/caido/status");
    setStatus(s);
    if (s.url) setUrlInput(s.url);
    if (s.connected) {
      const list = await apiFetch<{ requests: CaidoRequestSummary[] }>("/api/caido/requests?limit=30");
      setRequests(list.requests);
    }
  }

  useEffect(() => {
    void refreshStatus().catch(() => {});
  }, []);

  async function saveConfig(e: React.FormEvent) {
    e.preventDefault();
    const res = await apiFetch<{ status: CaidoStatus }>("/api/caido/config", {
      method: "PUT",
      body: JSON.stringify({ url: urlInput, ...(tokenInput ? { token: tokenInput } : {}) }),
    });
    setStatus(res.status);
    setTokenInput("");
    if (res.status.connected) {
      const list = await apiFetch<{ requests: CaidoRequestSummary[] }>("/api/caido/requests?limit=30");
      setRequests(list.requests);
    }
  }

  async function searchRequests(e: React.FormEvent) {
    e.preventDefault();
    const list = await apiFetch<{ requests: CaidoRequestSummary[] }>(
      `/api/caido/requests?filter=${encodeURIComponent(filter)}&limit=40`,
    );
    setRequests(list.requests);
  }

  async function inspectRequest(id: string) {
    const res = await apiFetch<{ request: CaidoRequestSummary }>(`/api/caido/requests/${id}`);
    setSelectedReq(res.request);
  }

  async function attachEvidence() {
    if (!selectedReq) return;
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
  }

  return (
    <div className="flex h-full flex-col gap-4">
      <form
        onSubmit={saveConfig}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-800 bg-[#0d121b] p-4"
      >
        <div className="flex items-center gap-2 mr-2">
          <Activity className={`h-4 w-4 ${status?.connected ? "text-emerald-400" : "text-slate-500"}`} />
          <span className="text-xs font-semibold text-slate-200">
            Caido {status?.connected ? `Connected (${status.activeProjectName || "ready"})` : "Disconnected"}
          </span>
        </div>
        <label className="flex-1 min-w-48 text-xs text-slate-400">
          Caido URL
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100"
          />
        </label>
        <label className="flex-1 min-w-48 text-xs text-slate-400">
          Bearer Token (stored 0600 locally)
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={status?.configured ? "•••••••• (saved)" : "Paste Caido token"}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100"
          />
        </label>
        <button
          type="submit"
          className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
        >
          Save & Connect
        </button>
      </form>

      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-5">
        <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0d121b] lg:col-span-2">
          <form onSubmit={searchRequests} className="flex gap-2 border-b border-slate-800 p-3">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder='HTTPQL filter e.g. req.host.eq:"example.com"'
              className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-xs text-slate-200"
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          </form>
          <div className="flex-1 divide-y divide-slate-800/70 overflow-y-auto">
            {requests.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                {status?.connected ? "No requests matched." : "Connect Caido to browse captured HTTP traffic."}
              </div>
            ) : (
              requests.map((r) => (
                <button
                  key={r.id}
                  onClick={() => inspectRequest(r.id)}
                  className={`w-full px-3 py-2 text-left text-xs ${
                    selectedReq?.id === r.id ? "bg-slate-800/70" : "hover:bg-slate-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between font-mono">
                    <span className="font-semibold text-sky-300">{r.method}</span>
                    <span className="text-slate-400">{r.statusCode ?? "-"}</span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-slate-200">
                    {r.host}
                    {r.path}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0d121b] p-4 lg:col-span-3">
          {selectedReq ? (
            <div className="flex h-full flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-semibold text-slate-100">
                  {selectedReq.method} {selectedReq.host}
                  {selectedReq.path}
                </span>
                <div className="flex items-center gap-2">
                  <select
                    value={targetFindingId}
                    onChange={(e) => setTargetFindingId(e.target.value)}
                    className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                  >
                    <option value="">Attach standalone</option>
                    {findings.map((f) => (
                      <option key={f.id} value={f.id}>
                        #{f.number} {f.title}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={attachEvidence}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white"
                  >
                    <Paperclip className="h-3.5 w-3.5" />
                    Attach Evidence
                  </button>
                </div>
              </div>
              {notice && <div className="text-xs text-emerald-400">{notice}</div>}
              <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-2">
                <pre className="overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-black/50 p-3 font-mono text-[11px] text-sky-200">
                  {selectedReq.rawRequest || "(no raw request)"}
                </pre>
                <pre className="overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-black/50 p-3 font-mono text-[11px] text-slate-300">
                  {selectedReq.rawResponse || "(no raw response)"}
                </pre>
              </div>
            </div>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-slate-500">
              Select a captured request to inspect raw HTTP and attach to findings.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
