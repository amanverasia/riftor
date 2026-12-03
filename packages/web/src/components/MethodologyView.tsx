import { useState } from "react";
import type { Engagement, MethodologyItem } from "@riftor/contracts";
import { CheckSquare, Square } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  engagement: Engagement;
  items: MethodologyItem[];
  onUpdated: (item: MethodologyItem) => void;
}

export function MethodologyView({ engagement, items, onUpdated }: Props) {
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");

  const categories = [...new Set(items.map((i) => i.category))];
  const completedCount = items.filter((i) => i.checked).length;

  async function toggle(item: MethodologyItem) {
    const res = await apiFetch<{ item: MethodologyItem }>(
      `/api/engagements/${engagement.id}/methodology/toggle`,
      { method: "POST", body: JSON.stringify({ item: item.id, checked: !item.checked }) },
    );
    onUpdated(res.item);
  }

  async function saveNote(item: MethodologyItem) {
    const res = await apiFetch<{ item: MethodologyItem }>(
      `/api/engagements/${engagement.id}/methodology/toggle`,
      { method: "POST", body: JSON.stringify({ item: item.id, notes: noteDraft }) },
    );
    onUpdated(res.item);
    setEditingNoteId(null);
  }

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex items-center justify-between rounded-xl border border-border bg-surface px-4 py-3 shadow-xs">
        <div>
          <h2 className="text-sm font-bold text-ink">OWASP / PTES Methodology Checklist</h2>
          <p className="text-xs text-ink-muted">
            Auto-ticks as agents execute recon/HTTP checks, or click manually to mark/annotate.
          </p>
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

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {categories.map((cat) => {
          const catItems = items.filter((i) => i.category === cat);
          const done = catItems.filter((i) => i.checked).length;
          const pct = catItems.length ? Math.round((done / catItems.length) * 100) : 0;

          return (
            <div key={cat} className="rounded-xl border border-border bg-surface p-4 shadow-xs space-y-3">
              <div>
                <div className="flex items-center justify-between text-xs font-bold text-ink">
                  <span>{cat}</span>
                  <span className="font-mono text-ink-muted">
                    {done}/{catItems.length}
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
                      <button
                        onClick={() => toggle(item)}
                        className="flex flex-1 items-start gap-2 text-left text-xs"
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
                      <button
                        onClick={() => {
                          setEditingNoteId(editingNoteId === item.id ? null : item.id);
                          setNoteDraft(item.notes || "");
                        }}
                        className="text-[10px] font-medium text-ink-muted hover:text-ink"
                      >
                        note
                      </button>
                    </div>
                    {item.notes && editingNoteId !== item.id && (
                      <div className="mt-1 pl-5 font-mono text-[10px] text-info">{item.notes}</div>
                    )}
                    {editingNoteId === item.id && (
                      <div className="mt-2 flex gap-1.5 pl-5">
                        <input
                          value={noteDraft}
                          onChange={(e) => setNoteDraft(e.target.value)}
                          placeholder="Add note..."
                          className="flex-1 rounded border border-border bg-surface px-2 py-1 text-[11px] text-ink"
                        />
                        <button
                          onClick={() => saveNote(item)}
                          className="rounded bg-accent px-2 py-1 text-[10px] font-semibold text-accent-fg"
                        >
                          Save
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
