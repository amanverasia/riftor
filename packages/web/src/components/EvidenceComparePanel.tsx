import { useEffect, useState } from "react";
import type { AgentSession, Evidence, EvidenceSummary, Machine } from "@riftor/contracts";
import { apiFetch } from "../api.ts";
import { errorMessage } from "../lib/asyncAction.ts";

/**
 * What these receipts captured. Always requested together: viewers see secrets
 * as numbered placeholders, and only within one response does the same number
 * mean the same secret.
 */
function useCaptures(engagementId: string, ids: string[]) {
  const [captures, setCaptures] = useState<ReadonlyMap<string, Evidence>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const query = ids.join(",");
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    setError(null);
    apiFetch<{ evidence: Evidence[] }>(`/api/engagements/${engagementId}/evidence?ids=${query}`, { signal: controller.signal })
      .then(({ evidence }) => setCaptures(new Map(evidence.map((receipt) => [receipt.id, receipt]))))
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [engagementId, query, attempt]);
  return { captures, error, retry: () => setAttempt((n) => n + 1) };
}

function Capture({ receipt }: { receipt: Evidence }) {
  const parts = ([["Request", receipt.rawRequest], ["Response", receipt.rawResponse], ["Stored cURL", receipt.curlCommand]] as const)
    .filter(([, text]) => text);
  if (parts.length === 0) return <p className="text-[11px] text-ink-muted">No captured request or response.</p>;
  return parts.map(([label, text]) => (
    <div key={label} className="min-w-0">
      <h6 className="mb-1 text-[11px] text-ink-2">{label}</h6>
      <pre className="max-h-48 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded border border-border-soft bg-code-bg p-2 font-mono text-[11px] text-ink">
        {text}
      </pre>
    </div>
  ));
}

export function EvidenceComparePanel({ engagementId, evidence, sessions, machines }: {
  engagementId: string;
  evidence: EvidenceSummary[];
  sessions: AgentSession[];
  machines: Machine[];
}) {
  const [firstId, setFirstId] = useState("");
  const [secondId, setSecondId] = useState("");
  const [openedIds, setOpenedIds] = useState<readonly string[]>([]);
  const first = evidence.find((receipt) => receipt.id === firstId) ?? evidence[0];
  const second = evidence.find((receipt) => receipt.id === secondId && receipt.id !== first?.id)
    ?? evidence.find((receipt) => receipt.id !== first?.id);
  const compared = [first, second].filter((receipt) => receipt !== undefined);
  const shown = [...compared, ...evidence.filter((receipt) => !compared.includes(receipt))];
  const isOpen = (receipt: EvidenceSummary) => compared.includes(receipt) || openedIds.includes(receipt.id);
  const { captures, error, retry } = useCaptures(engagementId, shown.filter(isOpen).map((receipt) => receipt.id));
  return (
    <section className="min-w-0 space-y-2 border-t border-border-soft pt-3" aria-label="Evidence receipts">
      <h4 className="text-xs font-semibold text-ink">Evidence receipts ({evidence.length})</h4>
      {!evidence.length && <p className="text-xs text-ink-muted">No linked receipts.</p>}
      {first && second && (
        <div className="grid min-w-0 gap-2 xl:grid-cols-2">
          {([["First receipt", first, second, setFirstId], ["Second receipt", second, first, setSecondId]] as const).map(
            ([label, selected, other, change]) => (
              <label key={label} className="min-w-0 text-xs text-ink-2">{label}
                <select className="mt-1 block w-full rounded-lg border border-border bg-canvas p-1.5 text-ink"
                  value={selected.id} onChange={(event) => change(event.target.value)}>
                  {evidence.map((receipt) => (
                    <option key={receipt.id} value={receipt.id} disabled={other.id === receipt.id}>{receipt.title}</option>
                  ))}
                </select>
              </label>
            ),
          )}
        </div>
      )}
      {error && (
        <div role="alert" className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/35 bg-danger-surface px-2.5 py-1.5 text-xs text-danger">
          <span className="min-w-0 break-words">Could not load the captured contents: {error}</span>
          <button type="button" onClick={retry}
            className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover">
            Retry
          </button>
        </div>
      )}
      <div className="grid min-w-0 gap-2 xl:grid-cols-2">
        {shown.map((receipt) => {
          const session = sessions.find((item) => item.id === receipt.createdBySessionId);
          const machine = machines.find((item) => item.id === receipt.machineId);
          const capture = captures.get(receipt.id);
          return (
            <article key={receipt.id} className="min-w-0 space-y-2 overflow-hidden rounded-lg border border-border-soft bg-canvas p-3">
              <h5 className="break-words text-xs font-semibold text-ink">{receipt.title}</h5>
              <p className="break-words text-[11px] text-ink-2">
                {receipt.source ?? "Source unknown"} · <time dateTime={receipt.createdAt}>{new Date(receipt.createdAt).toLocaleString()}</time>
                {receipt.createdBySessionId && <> · Session {session?.title ?? receipt.createdBySessionId}</>}
                {receipt.machineId && <> · Machine {machine?.name ?? receipt.machineId}</>}
              </p>
              <p className="break-words font-mono text-[10px] text-ink-muted">{receipt.id} · SHA-256 {receipt.sha256.slice(0, 12)}</p>
              {!compared.includes(receipt) && (
                <button
                  type="button"
                  aria-expanded={isOpen(receipt)}
                  onClick={() => setOpenedIds((ids) =>
                    ids.includes(receipt.id) ? ids.filter((id) => id !== receipt.id) : [...ids, receipt.id])}
                  className="rounded-lg border border-border bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink-2 hover:bg-surface-hover"
                >
                  {isOpen(receipt) ? "Hide contents" : "Show contents"}
                </button>
              )}
              {isOpen(receipt) && (capture
                ? <Capture receipt={capture} />
                : !error && <p className="text-[11px] text-ink-muted">Loading contents...</p>)}
            </article>
          );
        })}
      </div>
    </section>
  );
}
