import { ChevronDown, ChevronRight, Terminal } from "lucide-react";
import { memo } from "react";
import { sameToolGroup, type ToolRunGroup } from "../../lib/transcriptGrouping.ts";

interface OpsToolGroupCardProps {
  entry: ToolRunGroup;
  defaultOpen: boolean;
  groupOpen: boolean;
  expandedTools: Record<string, boolean>;
  onToggleGroup: (groupId: string, defaultOpen: boolean) => void;
  onSetAllTools: (itemIds: string[], expanded: boolean) => void;
  onToggleTool: (itemId: string, defaultOpen: boolean) => void;
}

/**
 * Collapsible tool-call batch entry in the Ops transcript feed, showing group
 * summary badges, bulk Expand/Collapse controls, and per-invocation I/O details.
 */
export const OpsToolGroupCard = memo(function OpsToolGroupCard({
  entry,
  defaultOpen,
  groupOpen,
  expandedTools,
  onToggleGroup,
  onSetAllTools,
  onToggleTool,
}: OpsToolGroupCardProps) {
  const hasErrors = entry.errorCount > 0;
  const toolNamesPreview = `${entry.toolNames.slice(0, 4).join(", ")}${
    entry.toolNames.length > 4 ? ` +${entry.toolNames.length - 4}` : ""
  }`;
  const endedLabel = entry.endedAt ? new Date(entry.endedAt).toLocaleTimeString() : "";
  const itemIds = entry.items.map((item) => item.id);

  return (
    <div
      className={`min-w-0 max-w-full overflow-hidden rounded-lg border text-xs ${
        hasErrors ? "border-danger/35 bg-danger-surface/35" : "border-border bg-code-bg"
      }`}
    >
      <button
        type="button"
        onClick={() => onToggleGroup(entry.id, defaultOpen)}
        className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left hover:bg-surface-hover/50"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 font-mono">
          {groupOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          )}
          <Terminal className="h-3.5 w-3.5 shrink-0 text-info" />
          <span className="font-semibold text-ink">
            {entry.items.length} tool {entry.items.length === 1 ? "call" : "calls"}
          </span>
          {entry.runningCount > 0 && (
            <span className="rounded bg-warn-surface px-1.5 py-0.5 text-[10px] font-semibold text-warn">
              {entry.runningCount} running
            </span>
          )}
          {entry.errorCount > 0 && (
            <span className="rounded bg-danger-surface px-1.5 py-0.5 text-[10px] font-semibold text-danger">
              {entry.errorCount} {entry.errorCount === 1 ? "error" : "errors"}
            </span>
          )}
          {toolNamesPreview && (
            <span className="truncate text-[11px] text-ink-muted">· {toolNamesPreview}</span>
          )}
        </div>
        {endedLabel && (
          <span className="shrink-0 font-mono text-[10px] text-ink-muted">{endedLabel}</span>
        )}
      </button>

      {groupOpen && (
        <div className="min-w-0 border-t border-border-soft">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-surface/65 px-3 py-1.5 text-[11px]">
            <span className="font-mono text-ink-muted">
              {entry.items.length} {entry.items.length === 1 ? "invocation" : "invocations"}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onSetAllTools(itemIds, true)}
                className="font-semibold text-accent-ink hover:underline"
              >
                Expand all
              </button>
              <span className="text-border">·</span>
              <button
                type="button"
                onClick={() => onSetAllTools(itemIds, false)}
                className="font-semibold text-ink-2 hover:underline"
              >
                Collapse all
              </button>
            </div>
          </div>

          <div className="divide-y divide-border-soft">
            {entry.items.map((item) => {
              const itemOpen = expandedTools[item.id] ?? defaultOpen;
              const statusBadge =
                item.status === "error"
                  ? "border-danger/35 bg-danger-surface text-danger"
                  : item.status === "running"
                    ? "border-warn/35 bg-warn-surface text-warn"
                    : "border-accent/25 bg-accent-surface text-accent-ink";
              const statusLabel =
                item.status === "error" ? "Error" : item.status === "running" ? "Running" : "OK";

              return (
                <div key={item.id} className="min-w-0 bg-surface/40 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => onToggleTool(item.id, defaultOpen)}
                    className="flex w-full min-w-0 items-center justify-between gap-2 text-left"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2 font-mono">
                      {itemOpen ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-ink-muted" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" />
                      )}
                      <span className="truncate font-semibold text-ink">{item.toolName}</span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusBadge}`}
                      >
                        {statusLabel}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                      {new Date(item.completedAt ?? item.createdAt).toLocaleTimeString()}
                    </span>
                  </button>

                  {itemOpen && (
                    <div className="mt-2 min-w-0 space-y-2">
                      {item.toolInput && Object.keys(item.toolInput).length > 0 && (
                        <div className="min-w-0 space-y-1">
                          <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                            Input
                          </div>
                          <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-surface p-2 font-mono text-[11px] text-info">
                            {JSON.stringify(item.toolInput, null, 2)}
                          </pre>
                        </div>
                      )}

                      {item.resultContent !== undefined ? (
                        <div className="min-w-0 space-y-1">
                          <div
                            className={`font-mono text-[10px] font-semibold uppercase tracking-wider ${
                              item.isError ? "text-danger" : "text-ink-muted"
                            }`}
                          >
                            {item.isError ? "Error Output" : "Output"}
                          </div>
                          <pre className="max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-surface p-2 font-mono text-[11px] text-ink">
                            {item.resultContent || "(empty output)"}
                          </pre>
                        </div>
                      ) : (
                        item.callContent && (
                          <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-surface p-2 font-mono text-[11px] text-ink-2">
                            {item.callContent}
                          </pre>
                        )
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}, (prev, next) =>
  // Every new message regroups the transcript, so compare what the group holds.
  sameToolGroup(prev.entry, next.entry) &&
  prev.defaultOpen === next.defaultOpen &&
  prev.groupOpen === next.groupOpen &&
  prev.expandedTools === next.expandedTools &&
  prev.onToggleGroup === next.onToggleGroup &&
  prev.onSetAllTools === next.onSetAllTools &&
  prev.onToggleTool === next.onToggleTool,
);
