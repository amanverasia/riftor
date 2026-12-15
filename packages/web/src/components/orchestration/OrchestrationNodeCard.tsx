import {
  isMeaninglessAssistantFiller,
  type AgentSession,
} from "@riftor/contracts";
import { ExternalLink, Sparkles } from "lucide-react";
import { memo } from "react";
import { type LiveDelta, type LiveDeltaStore, useLiveDelta } from "../../lib/liveDeltas.ts";
import { ROLE_META, STATUS_STYLE } from "./types.ts";

interface OrchestrationNodeCardProps {
  session: AgentSession;
  isRoot: boolean;
  machineName: string;
  selected: boolean;
  inChain: boolean;
  dimmed: boolean;
  hasPulse: boolean;
  liveDeltas: LiveDeltaStore;
  kidsCount: number;
  onToggleSelect: (sessionId: string) => void;
  onOpenSession: (sessionId: string) => void;
}

function livePreview(delta: LiveDelta | undefined): string {
  return delta && !isMeaninglessAssistantFiller(delta.text) ? delta.text.trim().slice(-90) : "";
}

/** What the agent is writing right now, else its last activity and summary. */
function SessionActivity({ session, liveDeltas }: { session: AgentSession; liveDeltas: LiveDeltaStore }) {
  const preview = useLiveDelta(liveDeltas, session.id, livePreview);
  if (preview) {
    return (
      <div className="line-clamp-2 rounded-md border border-accent/25 bg-accent-surface/40 px-2 py-1 font-mono text-[10px] text-ink-2">
        {preview}
      </div>
    );
  }
  return (
    <>
      {session.lastActivity && (
        <div className="flex items-center gap-1.5 rounded-md border border-border-soft bg-canvas px-2 py-1 text-[10.5px] text-ink-2">
          <Sparkles className="h-3 w-3 shrink-0 text-accent" />
          <span className="truncate">{session.lastActivity}</span>
        </div>
      )}
      {session.summary && (
        <p className="line-clamp-2 text-[10.5px] leading-snug text-ink-muted">{session.summary}</p>
      )}
    </>
  );
}

/**
 * Interactive session node card rendered inside the OrchestrationMap tree and
 * standalone list. Preserves `data-node-id` for SVG Bezier connector measurement.
 */
export const OrchestrationNodeCard = memo(function OrchestrationNodeCard({
  session: s,
  isRoot,
  machineName,
  selected,
  inChain,
  dimmed,
  hasPulse,
  liveDeltas,
  kidsCount,
  onToggleSelect,
  onOpenSession,
}: OrchestrationNodeCardProps) {
  const meta = ROLE_META[s.role] ?? ROLE_META.operator;
  const Icon = meta.icon;
  const statusInfo = STATUS_STYLE[s.status] ?? STATUS_STYLE.idle;
  const isWorking = s.status === "working" || s.status === "starting";
  const isArchivingDim = s.status === "archived";

  return (
    <div
      data-node-id={s.id}
      className={`group relative flex min-w-0 flex-col overflow-hidden rounded-xl border bg-surface text-left transition-all ${
        isRoot ? "w-64 sm:w-72" : "w-56 sm:w-60"
      } ${
        selected
          ? "border-accent ring-2 ring-accent/25 shadow-md"
          : inChain
            ? "border-accent/60 shadow-sm"
            : "border-border shadow-xs hover:border-accent/40 hover:bg-surface-raised"
      } ${dimmed || isArchivingDim ? "opacity-60 hover:opacity-100" : ""} ${
        hasPulse ? "riftor-pulse-node" : ""
      }`}
    >
      {/* Top role accent strip */}
      <div className={`h-1 w-full ${meta.topStripClass}`} />

      <div className="min-w-0 space-y-2 p-3">
        {/* Header row: Role + Status */}
        <div className="flex items-center justify-between gap-1.5">
          <span
            className={`inline-flex max-w-[62%] items-center gap-1 truncate rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-bold tracking-wide ${meta.badgeClass}`}
          >
            <Icon className="h-3 w-3 shrink-0" />
            <span className="truncate">{meta.short}</span>
          </span>

          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold uppercase ${statusInfo.pill}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusInfo.dot}`} />
            {statusInfo.label}
          </span>
        </div>

        {/* Title + Host */}
        <div className="min-w-0">
          {/* Stretch the title's hit area over the card, keeping Transcript a separate tab stop. */}
          <button
            type="button"
            title={s.title}
            aria-pressed={selected}
            onClick={() => onToggleSelect(s.id)}
            onDoubleClick={() => onOpenSession(s.id)}
            className="block w-full cursor-pointer truncate text-left text-xs font-bold text-ink after:absolute after:inset-0 after:rounded-xl focus-visible:after:inset-ring-2 focus-visible:after:inset-ring-accent"
          >
            {s.title}
          </button>
          <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-ink-muted">
            <span className="truncate">
              {machineName} · {s.provider}
            </span>
            {kidsCount > 0 && (
              <span className="shrink-0 rounded border border-border-soft bg-canvas px-1.5 py-0.5 text-[9.5px] text-ink-2">
                {kidsCount} sub
              </span>
            )}
          </div>
        </div>

        <SessionActivity session={s} liveDeltas={liveDeltas} />
      </div>

      {/* Footer quick-open */}
      <div className="flex items-center justify-between border-t border-border-soft bg-canvas/70 px-3 py-1.5 text-[10px] text-ink-muted">
        <span className="font-mono">{s.id}</span>
        <button
          type="button"
          aria-label={`Transcript for ${s.title}`}
          onClick={() => onOpenSession(s.id)}
          className="relative inline-flex items-center gap-1 font-semibold text-accent hover:underline"
        >
          Transcript <ExternalLink className="h-2.5 w-2.5" />
        </button>
      </div>

      {/* Animated bottom progress bar when actively running */}
      {isWorking && (
        <div className="h-0.5 w-full overflow-hidden bg-surface-hover">
          <div className="riftor-activity-sweep h-full w-1/3 rounded-full bg-accent" />
        </div>
      )}
    </div>
  );
});
