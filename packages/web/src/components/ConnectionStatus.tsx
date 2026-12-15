import { RefreshCw, WifiOff } from "lucide-react";
import { useEffect, useReducer } from "react";
import type { LiveConnection, LiveConnectionState } from "../lib/useLiveConnection.ts";

const STALE_AFTER_MS = 30_000;

const BADGE: Record<LiveConnectionState, { dot: string; label: string; text: string }> = {
  live: { dot: "bg-accent", label: "Live", text: "text-accent-ink" },
  connecting: { dot: "bg-info animate-pulse", label: "Connecting...", text: "text-info" },
  reconnecting: { dot: "bg-warn animate-pulse", label: "Reconnecting...", text: "text-warn" },
  disconnected: { dot: "bg-danger", label: "Disconnected", text: "text-danger" },
};

/** Follows a time that changes on every frame by re-reading it every few seconds. */
function useSyncedAt({ getSyncedAt }: LiveConnection): number | null {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const id = setInterval(refresh, 5_000);
    return () => clearInterval(id);
  }, []);
  return getSyncedAt();
}

export function ConnectionBadge({ connection }: { connection: LiveConnection }) {
  const syncedAt = useSyncedAt(connection);
  const badge = BADGE[connection.state];
  return (
    <span
      title={syncedAt === null ? badge.label : `Last synced ${new Date(syncedAt).toLocaleTimeString()}`}
      className={`inline-flex items-center gap-1 rounded-md border border-border-soft bg-surface px-1.5 py-1 font-mono text-[10px] font-semibold ${badge.text}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
      {badge.label}
    </span>
  );
}

/** Shown only while the live stream is down. */
export function ConnectionBanner({ connection }: { connection: LiveConnection }) {
  if (connection.state !== "reconnecting" && connection.state !== "disconnected") return null;
  return <LostConnection connection={connection} />;
}

function LostConnection({ connection }: { connection: LiveConnection }) {
  const { state, attempt, reconnect } = connection;
  const syncedAt = useSyncedAt(connection);
  const stale = syncedAt !== null && Date.now() - syncedAt > STALE_AFTER_MS;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-warn/30 bg-warn-surface px-4 py-2 text-xs text-warn"
    >
      <div className="flex min-w-0 items-center gap-2">
        <WifiOff className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">
          {state === "reconnecting"
            ? `Live connection lost — reconnecting${attempt > 0 ? ` (attempt ${attempt})` : ""}.`
            : "Live connection disconnected."}
          {stale ? " Displayed state may be stale." : ""}
        </span>
      </div>
      <button
        type="button"
        onClick={reconnect}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-warn/40 bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-surface-hover"
      >
        <RefreshCw className="h-3 w-3" />
        Reconnect now
      </button>
    </div>
  );
}
