import type { Finding, FindingSeverity } from "@riftor/contracts";
import { type FormEvent, useState } from "react";
import { apiFetch, SAVE_TIMEOUT_MS } from "../api.ts";
import { useAsyncAction } from "../lib/asyncAction.ts";
import { ActionError } from "./ActionError.tsx";
import { Modal } from "./Modal.tsx";

export function AddFindingModal({ engagementId, onAdded, onClose }: {
  engagementId: string;
  onAdded: (finding: Finding) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [severity, setSeverity] = useState<FindingSeverity>("medium");
  const [endpoint, setEndpoint] = useState("");
  const [description, setDescription] = useState("");
  const [impact, setImpact] = useState("");
  const [remediation, setRemediation] = useState("");
  const { run, busy, error } = useAsyncAction();

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const res = await apiFetch<{ finding: Finding }>(`/api/engagements/${engagementId}/findings`, {
        method: "POST",
        signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
        body: JSON.stringify({ title, severity, endpoint, description, impact, remediation }),
      });
      onAdded(res.finding);
      onClose();
    });
  }

  return (
    <Modal aria-label="Add security finding" onDismiss={busy ? undefined : onClose}>
      <form
        onSubmit={submit}
        className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
      >
        <h3 className="text-sm font-bold text-ink">Add Security Finding</h3>
        <div className="grid grid-cols-3 gap-3">
          <label className="col-span-2 text-xs font-medium text-ink-2">
            Title
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
            />
          </label>
          <label className="text-xs font-medium text-ink-2">
            Severity
            <select
              value={severity}
              onChange={(e) => setSeverity(e.target.value as FindingSeverity)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
            >
              <option value="critical">critical</option>
              <option value="high">high</option>
              <option value="medium">medium</option>
              <option value="low">low</option>
              <option value="info">info</option>
            </select>
          </label>
        </div>
        <label className="block text-xs font-medium text-ink-2">
          Endpoint / Asset
          <input
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
          />
        </label>
        <label className="block text-xs font-medium text-ink-2">
          Description
          <textarea
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
          />
        </label>
        <label className="block text-xs font-medium text-ink-2">
          Impact
          <input
            value={impact}
            onChange={(e) => setImpact(e.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
          />
        </label>
        <label className="block text-xs font-medium text-ink-2">
          Remediation
          <input
            value={remediation}
            onChange={(e) => setRemediation(e.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
          />
        </label>
        <ActionError prefix="Could not save the finding" message={error} />
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Saving..." : "Save Finding"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
