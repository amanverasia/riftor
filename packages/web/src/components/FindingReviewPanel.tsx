import { useState } from "react";
import type { Finding, FindingReviewState, FindingStatus } from "@riftor/contracts";

export const REVIEW_LABELS: Record<FindingReviewState, string> = {
  needs_review: "Needs review",
  approved: "Approved",
  rejected: "Rejected",
  needs_more_evidence: "Needs more evidence",
};
export const FINDING_STATUSES: FindingStatus[] = ["open", "confirmed", "duplicate", "wontfix", "fixed", "accepted"];

type Decision = Pick<Finding, "reviewState" | "reviewRationale">;
const controlClass = "mt-1 block w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-ink";

export function FindingReviewPanel({ finding, readOnly, save }: {
  finding: Finding;
  readOnly: boolean;
  save: (change: Decision | Pick<Finding, "status">) => Promise<void>;
}) {
  const reviewState = finding.reviewState ?? "needs_review";
  return (
    <section aria-label="Human review" className="min-w-0 space-y-2 rounded-lg border border-border p-3 text-xs">
      <h4 className="font-semibold text-ink">Human review</h4>
      <p className="break-words text-ink-2">{REVIEW_LABELS[reviewState]}
        {finding.reviewedBy && <> · {finding.reviewedBy}</>}
        {finding.reviewedAt && <> · <time dateTime={finding.reviewedAt}>{new Date(finding.reviewedAt).toLocaleString()}</time></>}
      </p>
      {finding.reviewRationale && <p className="whitespace-pre-wrap break-words text-ink-2">{finding.reviewRationale}</p>}
      {readOnly ? <p className="text-ink-2">Remediation status: {finding.status}</p> :
        <ReviewControls
          key={JSON.stringify([finding.id, reviewState, finding.reviewRationale])}
          reviewState={reviewState}
          rationale={finding.reviewRationale ?? ""}
          status={finding.status}
          save={save}
        />}
    </section>
  );
}

function ReviewControls({ reviewState, rationale, status, save }: {
  reviewState: FindingReviewState;
  rationale: string;
  status: FindingStatus;
  save: (change: Decision | Pick<Finding, "status">) => Promise<void>;
}) {
  const [decision, setDecision] = useState(reviewState);
  const [draft, setDraft] = useState(rationale);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rationaleNeeded = decision === "rejected" || decision === "needs_more_evidence";

  async function submit(change: Decision | Pick<Finding, "status">) {
    setBusy(true);
    setError("");
    try {
      await save(change);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save finding");
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <label className="block text-ink-2">Remediation status
        <select className={controlClass} value={status} onChange={(event) =>
          void submit({ status: event.target.value as FindingStatus })
        }>
          {FINDING_STATUSES.map((value) => <option key={value}>{value}</option>)}
        </select>
      </label>
      <form className="min-w-0 space-y-2" onSubmit={(event) => {
        event.preventDefault();
        if (rationaleNeeded && !draft.trim()) {
          setError("Enter a rationale for this decision.");
          return;
        }
        void submit({ reviewState: decision, reviewRationale: draft.trim() });
      }}>
        <label className="block text-ink-2">Review decision
          <select className={controlClass} value={decision} onChange={(event) => setDecision(event.target.value as FindingReviewState)}>
            {Object.entries(REVIEW_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="block text-ink-2">Rationale {rationaleNeeded && "(required)"}
          <textarea className={controlClass} value={draft} required={rationaleNeeded} onChange={(event) => setDraft(event.target.value)} />
        </label>
        <button type="submit" className="rounded-lg border border-border px-2 py-1.5 text-ink hover:bg-surface-hover">Save review</button>
      </form>
      {error && <p role="alert" className="break-words text-danger">{error}</p>}
    </fieldset>
  );
}
