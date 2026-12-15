import { isMeaninglessAssistantFiller, type SessionMessage } from "@riftor/contracts";
import { AlertOctagon } from "lucide-react";
import { memo, useEffect } from "react";
import { type LiveDelta, type LiveDeltaStore, useLiveDelta } from "../../lib/liveDeltas.ts";
import type { TranscriptFilter } from "../../lib/transcriptGrouping.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";

/** A finished message. These never change, so each one renders once. */
export const TranscriptMessage = memo(function TranscriptMessage({ message: m }: { message: SessionMessage }) {
  const time = new Date(m.createdAt).toLocaleTimeString();
  if (m.kind === "error" || m.isError) {
    return (
      <div className="min-w-0 max-w-full overflow-hidden rounded-xl border border-danger/35 bg-danger-surface px-3.5 py-2.5 text-xs text-danger">
        <div className="flex items-center gap-2 font-bold">
          <AlertOctagon className="h-4 w-4 shrink-0" />
          <span>Error</span>
          <span className="ml-auto font-mono text-[10px] opacity-75">{time}</span>
        </div>
        <pre className="mt-1.5 max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-xs text-ink">
          {m.content}
        </pre>
      </div>
    );
  }
  return (
    <div
      className={`min-w-0 max-w-full overflow-hidden rounded-xl px-3.5 py-2.5 text-sm shadow-xs ${
        m.role === "user"
          ? "ml-6 border border-accent/25 bg-accent-surface text-ink"
          : m.role === "system"
            ? "border border-border-soft bg-sidebar/60 font-mono text-xs text-ink-muted"
            : "border border-border bg-surface text-ink"
      }`}
    >
      <div className="mb-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
        <span>{m.role}</span>
        <span>{time}</span>
      </div>
      {m.role === "assistant" ? (
        <MarkdownContent text={m.content} />
      ) : (
        <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed">{m.content}</div>
      )}
    </div>
  );
});

function visibleText(delta: LiveDelta | undefined): string {
  return delta && !isMeaninglessAssistantFiller(delta.text) ? delta.text : "";
}

function isWriting(delta: LiveDelta | undefined): boolean {
  return Boolean(delta?.thinking || visibleText(delta));
}

/** The message being written. Only this part of the transcript follows the stream. */
export function LiveMessage({ sessionId, liveDeltas, query, filter, onGrow }: {
  sessionId: string;
  liveDeltas: LiveDeltaStore;
  query: string;
  filter: TranscriptFilter;
  /** Called after the new output is on the page. Must be stable. */
  onGrow: () => void;
}) {
  const delta = useLiveDelta(liveDeltas, sessionId, (current) => current);
  useEffect(() => {
    if (delta) onGrow();
  }, [delta, onGrow]);

  if (!delta || !isWriting(delta) || (filter !== "all" && filter !== "assistant")) return null;
  const text = visibleText(delta);
  const needle = query.trim().toLowerCase();
  if (needle && !`${delta.thinking}\n${text}`.toLowerCase().includes(needle)) return null;
  return (
    <div className="min-w-0 max-w-full space-y-2 overflow-hidden rounded-xl border border-accent/35 bg-surface px-3.5 py-2.5 text-sm shadow-xs">
      {delta.thinking && (
        <div className="max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-code-bg p-2 font-mono text-xs text-ink-muted">
          {delta.thinking}
        </div>
      )}
      {text && (
        <div className="min-w-0 max-w-full">
          <MarkdownContent text={text} />
          <span className="mt-1 inline-block h-3 w-1.5 animate-pulse bg-accent" />
        </div>
      )}
    </div>
  );
}

/** Announces changes of state, not every token or the contents of private messages. */
export function TranscriptStatus({ sessionId, liveDeltas, loading, failed, entryCount, hasEarlier }: {
  sessionId: string;
  liveDeltas: LiveDeltaStore;
  loading: boolean;
  failed: boolean;
  entryCount: number;
  hasEarlier: boolean;
}) {
  const writing = useLiveDelta(liveDeltas, sessionId, isWriting);
  const status = loading
    ? "Loading transcript."
    : writing
      ? "Transcript updating."
      : `Transcript: ${entryCount} ${entryCount === 1 ? "entry" : "entries"}${hasEarlier ? ", earlier ones not loaded" : ""}.`;
  return (
    <div role="status" aria-label="Transcript updates" aria-live="polite" aria-atomic="true" className="sr-only">
      {failed ? "" : status}
    </div>
  );
}
