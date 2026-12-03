import { useState } from "react";
import type { AgentSession, Evidence, Machine } from "@riftor/contracts";

export function EvidenceComparePanel({ evidence, sessions, machines }: {
  evidence: Evidence[];
  sessions: AgentSession[];
  machines: Machine[];
}) {
  const [firstId, setFirstId] = useState("");
  const [secondId, setSecondId] = useState("");
  const first = evidence.find((receipt) => receipt.id === firstId) ?? evidence[0];
  const second = evidence.find((receipt) => receipt.id === secondId && receipt.id !== first?.id)
    ?? evidence.find((receipt) => receipt.id !== first?.id);
  const shown = [first, second, ...evidence.filter((receipt) => receipt !== first && receipt !== second)];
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
      <div className="grid min-w-0 gap-2 xl:grid-cols-2">
        {shown.filter((receipt) => receipt !== undefined).map((receipt) => {
          const session = sessions.find((item) => item.id === receipt.createdBySessionId);
          const machine = machines.find((item) => item.id === receipt.machineId);
          return (
            <article key={receipt.id} className="min-w-0 space-y-2 overflow-hidden rounded-lg border border-border-soft bg-canvas p-3">
              <h5 className="break-words text-xs font-semibold text-ink">{receipt.title}</h5>
              <p className="break-words text-[11px] text-ink-2">
                {receipt.source ?? "Source unknown"} · <time dateTime={receipt.createdAt}>{new Date(receipt.createdAt).toLocaleString()}</time>
                {receipt.createdBySessionId && <> · Session {session?.title ?? receipt.createdBySessionId}</>}
                {receipt.machineId && <> · Machine {machine?.name ?? receipt.machineId}</>}
              </p>
              <p className="break-words font-mono text-[10px] text-ink-muted">{receipt.id} · SHA-256 {receipt.sha256.slice(0, 12)}</p>
              {([["Request", receipt.rawRequest], ["Response", receipt.rawResponse], ["Stored cURL", receipt.curlCommand]] as const)
                .filter(([, text]) => text).map(([label, text]) => (
                  <div key={label} className="min-w-0">
                    <h6 className="mb-1 text-[11px] text-ink-2">{label}</h6>
                    <pre className="max-h-48 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded border border-border-soft bg-code-bg p-2 font-mono text-[11px] text-ink">
                      {text}
                    </pre>
                  </div>
                ))}
            </article>
          );
        })}
      </div>
    </section>
  );
}
