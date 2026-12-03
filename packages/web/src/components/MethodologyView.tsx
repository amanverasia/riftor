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
    <div className="space-y-4">
      <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-[#0d121b] px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">OWASP / PTES Methodology Checklist</h2>
          <p className="text-xs text-slate-400">
            Auto-ticks as agents execute recon/HTTP checks, or click manually to mark/annotate.
          </p>
        </div>
        <div className="text-right">
          <div className="font-mono text-sm font-semibold text-emerald-400">
            {completedCount} / {items.length}
          </div>
          <div className="text-[11px] text-slate-500">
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
            <div key={cat} className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-3">
              <div>
                <div className="flex items-center justify-between text-xs font-semibold text-slate-200">
                  <span>{cat}</span>
                  <span className="font-mono text-slate-400">
                    {done}/{catItems.length}
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div className="h-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
                </div>
              </div>

              <div className="space-y-1.5">
                {catItems.map((item) => (
                  <div key={item.id} className="rounded-lg border border-slate-800/70 bg-slate-900/40 p-2">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        onClick={() => toggle(item)}
                        className="flex flex-1 items-start gap-2 text-left text-xs"
                      >
                        {item.checked ? (
                          <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        ) : (
                          <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
                        )}
                        <span className={item.checked ? "text-slate-200" : "text-slate-400"}>
                          {item.name}
                        </span>
                      </button>
                      <button
                        onClick={() => {
                          setEditingNoteId(editingNoteId === item.id ? null : item.id);
                          setNoteDraft(item.notes || "");
                        }}
                        className="text-[10px] text-slate-500 hover:text-slate-300"
                      >
                        note
                      </button>
                    </div>
                    {item.notes && editingNoteId !== item.id && (
                      <div className="mt-1 pl-5 font-mono text-[10px] text-sky-300/80">{item.notes}</div>
                    )}
                    {editingNoteId === item.id && (
                      <div className="mt-2 flex gap-1.5 pl-5">
                        <input
                          value={noteDraft}
                          onChange={(e) => setNoteDraft(e.target.value)}
                          placeholder="Add note..."
                          className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-200"
                        />
                        <button
                          onClick={() => saveNote(item)}
                          className="rounded bg-emerald-600 px-2 py-1 text-[10px] font-semibold text-white"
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
