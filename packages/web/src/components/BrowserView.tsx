import { useCallback, useEffect, useMemo, useState } from "react";
import { Play, Square } from "lucide-react";
import type { Machine } from "@riftor/contracts";
import { apiFetch, apiFetchBlobUrl } from "../api.ts";

interface LiveStream {
  machineId: string;
  streamId: string;
  running: boolean;
  url?: string;
  error?: string;
}

/**
 * Live view of the stealth browser running on a worker node.
 *
 * The node streams JPEG screenshots at ~1 fps over its WebSocket; the control
 * plane keeps only the newest frame per machine, so this tab is a simple image
 * poll rather than a video pipeline.
 */
export function BrowserView({ machines, engagementId }: { machines: Machine[]; engagementId?: string }) {
  const nodes = useMemo(() => machines.filter((m) => m.kind === "remote_daemon" && m.status === "online"), [machines]);
  const [machineId, setMachineId] = useState("");
  const [url, setUrl] = useState("");
  const [stream, setStream] = useState<LiveStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [frameBroken, setFrameBroken] = useState(false);

  useEffect(() => {
    if (!machineId && nodes[0]) setMachineId(nodes[0].id);
  }, [machineId, nodes]);

  const refreshStatus = useCallback(async () => {
    try {
      const data = await apiFetch<{ streams: LiveStream[] }>("/api/browser/view");
      const mine = data.streams.find((s) => s.machineId === machineId) ?? null;
      setStream(mine);
      if (mine?.url && !url) setUrl(mine.url);
    } catch {
      // status polling is best-effort
    }
  }, [machineId, url]);

  useEffect(() => {
    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), 3000);
    return () => clearInterval(timer);
  }, [refreshStatus]);

  // Frames need the bearer token, which an <img> cannot send: fetch as a blob.
  useEffect(() => {
    if (!stream?.running || !machineId) return;
    let cancelled = false;
    let current: string | null = null;
    const load = async () => {
      try {
        const url = await apiFetchBlobUrl(`/api/browser/frame?machineId=${encodeURIComponent(machineId)}&t=${Date.now()}`);
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        if (current) URL.revokeObjectURL(current);
        current = url;
        setFrameSrc(url);
        setFrameBroken(false);
      } catch {
        if (!cancelled) setFrameBroken(true);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 900);
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (current) URL.revokeObjectURL(current);
    };
  }, [stream?.running, machineId]);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/api/browser/start", {
        method: "POST",
        body: JSON.stringify({ machineId, url, engagementId }),
      });
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/api/browser/stop", { method: "POST", body: JSON.stringify({ machineId }) });
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      <section className="rounded-xl border border-border bg-surface p-4">
        <h2 className="text-sm font-semibold text-ink">Live browser</h2>
        <p className="mt-1 text-xs text-ink-muted">
          Opens the stealth browser on a worker node and mirrors it here. The frame is the worker's real DOM, so a hunt can be watched as it
          happens.
        </p>
        <div className="mt-3 grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto]">
          <label className="min-w-0 text-xs text-ink-muted">
            Worker
            <select
              value={machineId}
              onChange={(e) => setMachineId(e.target.value)}
              className="mt-1 w-full min-w-0 rounded-md border border-border bg-canvas px-2 py-1.5 text-sm text-ink"
            >
              {nodes.length === 0 && <option value="">No online nodes</option>}
              {nodes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <label className="min-w-0 text-xs text-ink-muted">
            URL
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://app.example.com"
              className="mt-1 w-full min-w-0 rounded-md border border-border bg-canvas px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <div className="flex items-end gap-2">
            <button
              type="button"
              disabled={busy || !machineId || !url || stream?.running}
              onClick={() => void start()}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-canvas px-3 py-1.5 text-sm text-ink disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" aria-hidden /> Start
            </button>
            <button
              type="button"
              disabled={busy || !stream?.running}
              onClick={() => void stop()}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-canvas px-3 py-1.5 text-sm text-ink disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5" aria-hidden /> Stop
            </button>
          </div>
        </div>
        {error && <p className="mt-2 text-xs text-danger">{error}</p>}
        {stream?.error && <p className="mt-2 text-xs text-warn">Worker: {stream.error}</p>}
      </section>

      <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-surface">
        <div className="flex items-center justify-between border-b border-border px-4 py-2 text-xs text-ink-muted">
          <span className="truncate">
            {stream?.running ? `Streaming · ${stream.url ?? ""}` : "Not running"}
            {stream ? ` · ${stream.streamId}` : ""}
          </span>
          <span>{stream?.running ? "~1 fps" : ""}</span>
        </div>
        <div className="flex min-h-[320px] items-center justify-center bg-canvas p-2">
          {stream?.running && frameSrc && !frameBroken ? (
            <img
              src={frameSrc}
              alt="Live browser frame from the worker"
              className="max-h-[70vh] w-auto max-w-full rounded-md border border-border"
              onError={() => setFrameBroken(true)}
            />
          ) : (
            <p className="text-xs text-ink-muted">
              {stream?.running ? "Waiting for the first frame…" : "Start a stream to see the worker's browser here."}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
