import { useEffect, useState } from "react";
import type { Engagement, MethodologyItem } from "@riftor/contracts";
import { CheckSquare, Square } from "lucide-react";
import { apiFetch } from "../api.ts";
import { useAsyncAction } from "../lib/asyncAction.ts";
import { ActionError } from "./ActionError.tsx";

interface Props {
  engagement: Engagement;
  items: MethodologyItem[];
  readOnly?: boolean;
  initialOnlyRemaining?: boolean;
  onUpdated: (item: MethodologyItem) => void;
}

export function MethodologyView({
  engagement,
  items,
  readOnly = false,
  initialOnlyRemaining = false,
  onUpdated,
}: Props) {
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [onlyRemaining, setOnlyRemaining] = useState(initialOnlyRemaining);
  const updates = useAsyncAction();

  useEffect(() => {
    setOnlyRemaining(initialOnlyRemaining);
  }, [initialOnlyRemaining]);

  const completedCount = items.filter((i) => i.checked).length;
  const remainingCount = Math.max(0, items.length - completedCount);
  const visibleItems = onlyRemaining ? items.filter((i) => !i.checked) : items;
  const categories = [...new Set(visibleItems.map((i) => i.category))];

  function update(item: MethodologyItem, change: { checked: boolean } | { notes: string }) {
    if (readOnly) return;
    void updates.run(async () => {
      const res = await apiFetch<{ item: MethodologyItem }>(
        `/api/engagements/${engagement.id}/methodology/toggle`,
        { method: "POST", body: JSON.stringify({ item: item.id, ...change }) },
      );
      onUpdated(res.item);
      // Leave a note that was opened on another item meanwhile alone.
      if ("notes" in change) setEditingNoteId((open) => (open === item.id ? null : open));
    }, item.id);
  }

  return (
    <div className="mx-auto w-full max-w-6xl min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface px-4 py-3 shadow-xs">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-bold text-ink">OWASP / PTES Methodology Checklist</h2>
            {readOnly && (
              <span className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                Viewer · read-only
              </span>
            )}
          </div>
          <p className="text-xs text-ink-muted">
            {readOnly
              ? "Auto-ticks as agents execute recon and HTTP checks."
              : "Auto-ticks as agents execute recon/HTTP checks, or click manually to mark/annotate."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg border border-border bg-canvas p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setOnlyRemaining(false)}
              className={`rounded-md px-2.5 py-1 font-medium ${
                !onlyRemaining ? "bg-accent text-accent-fg" : "text-ink-2 hover:bg-surface-hover"
              }`}
            >
              All ({items.length})
            </button>
            <button
              type="button"
              onClick={() => setOnlyRemaining(true)}
              className={`rounded-md px-2.5 py-1 font-medium ${
                onlyRemaining ? "bg-accent text-accent-fg" : "text-ink-2 hover:bg-surface-hover"
              }`}
            >
              Remaining ({remainingCount})
            </button>
          </div>

          <div className="text-right">
            <div className="font-mono text-sm font-bold text-accent">
              {completedCount} / {items.length}
            </div>
            <div className="text-[11px] text-ink-muted">
              {items.length > 0 ? Math.round((completedCount / items.length) * 100) : 0}% complete
            </div>
          </div>
        </div>
      </div>

      {visibleItems.length === 0 ? (
        <div className="rounded-xl border border-border bg-surface p-6 text-center text-xs text-ink-muted shadow-xs">
          {onlyRemaining ? "All methodology checks completed." : "No methodology items found."}
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {categories.map((cat) => {
            const allCatItems = items.filter((i) => i.category === cat);
            const catItems = visibleItems.filter((i) => i.category === cat);
            const done = allCatItems.filter((i) => i.checked).length;
            const pct = allCatItems.length ? Math.round((done / allCatItems.length) * 100) : 0;

            return (
              <div key={cat} className="min-w-0 rounded-xl border border-border bg-surface p-4 shadow-xs space-y-3">
                <div>
                  <div className="flex items-center justify-between text-xs font-bold text-ink">
                    <span>{cat}</span>
                    <span className="font-mono text-ink-muted">
                      {done}/{allCatItems.length}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover">
                    <div className="h-full bg-accent transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>

                <div className="space-y-1.5">
                  {catItems.map((item) => (
                    <div key={item.id} className="rounded-lg border border-border-soft bg-canvas p-2">
                      <div className="flex items-start justify-between gap-2">
                        {readOnly ? (
                          <div className="flex flex-1 items-start gap-2 text-left text-xs">
                            {item.checked ? (
                              <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                            ) : (
                              <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-muted" />
                            )}
                            <span className={item.checked ? "font-medium text-ink" : "text-ink-2"}>
                              {item.name}
                            </span>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={updates.isBusy(item.id)}
                            onClick={() => update(item, { checked: !item.checked })}
                            className="flex flex-1 items-start gap-2 text-left text-xs disabled:opacity-50"
                          >
                            {item.checked ? (
                              <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                            ) : (
                              <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-muted" />
                            )}
                            <span className={item.checked ? "font-medium text-ink" : "text-ink-2"}>
                              {item.name}
                            </span>
                          </button>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingNoteId(editingNoteId === item.id ? null : item.id);
                              setNoteDraft(item.notes || "");
                            }}
                            className="text-[10px] font-medium text-ink-muted hover:text-ink"
                          >
                            note
                          </button>
                        )}
                      </div>
                      {item.notes && editingNoteId !== item.id && (
                        <div className="mt-1 pl-5 font-mono text-[10px] text-info">{item.notes}</div>
                      )}
                      {!readOnly && editingNoteId === item.id && (
                        <div className="mt-2 flex gap-1.5 pl-5">
                          <input
                            value={noteDraft}
                            onChange={(e) => setNoteDraft(e.target.value)}
                            placeholder="Add note..."
                            className="flex-1 rounded border border-border bg-surface px-2 py-1 text-[11px] text-ink"
                          />
                          <button
                            type="button"
                            disabled={updates.isBusy(item.id)}
                            onClick={() => update(item, { notes: noteDraft })}
                            className="rounded bg-accent px-2 py-1 text-[10px] font-semibold text-accent-fg disabled:opacity-50"
                          >
                            Save
                          </button>
                        </div>
                      )}
                      {updates.errorFor(item.id) && (
                        <div className="mt-2 pl-5">
                          <ActionError prefix="Not saved" message={updates.errorFor(item.id)} />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
