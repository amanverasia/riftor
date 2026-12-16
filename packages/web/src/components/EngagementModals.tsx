import type { Engagement, NoiseProfile, ScopeMode } from "@riftor/contracts";
import { type FormEvent, useState } from "react";
import { apiFetch, SAVE_TIMEOUT_MS } from "../api.ts";
import { useAsyncAction } from "../lib/asyncAction.ts";
import { ActionError } from "./ActionError.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Modal } from "./Modal.tsx";

const CANCEL_CLASS =
  "rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover disabled:opacity-50";
const SUBMIT_CLASS =
  "rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50";

/** One scope rule per line, or per comma in the quick-create form. */
function rules(text: string, separator: RegExp): string[] {
  return text.split(separator).map((rule) => rule.trim()).filter(Boolean);
}

export function CreateEngagementModal({ onCreated, onClose }: {
  onCreated: (engagement: Engagement) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [exclusions, setExclusions] = useState("");
  const { run, busy, error } = useAsyncAction();

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const { engagement } = await apiFetch<{ engagement: Engagement }>("/api/engagements", {
        method: "POST",
        signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
        body: JSON.stringify({
          name: name.trim(),
          scope: {
            target: target.trim(),
            inScope: [target.trim()],
            outOfScope: rules(exclusions, /,/),
            mode: "strict",
          },
        }),
      });
      onCreated(engagement);
      onClose();
    });
  }

  return (
    <Modal aria-labelledby="create-eng-title" onDismiss={busy ? undefined : onClose}>
      <form
        onSubmit={submit}
        className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
      >
        <h3 id="create-eng-title" className="text-sm font-bold text-ink">Create Engagement</h3>
        <label className="block text-xs font-medium text-ink-2">
          Engagement Name
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Acme Bug Bounty"
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
          />
        </label>
        <label className="block text-xs font-medium text-ink-2">
          Primary In-Scope Target (domain / wildcard / CIDR)
          <input
            required
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="*.example.com"
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
          />
        </label>
        <label className="block text-xs font-medium text-ink-2">
          Out-of-Scope Exclusions (comma-separated, optional)
          <input
            value={exclusions}
            onChange={(e) => setExclusions(e.target.value)}
            placeholder="billing.example.com, 10.0.99.0/24"
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
          />
        </label>
        <ActionError prefix="Could not create the engagement" message={error} />
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" disabled={busy} onClick={onClose} className={CANCEL_CLASS}>Cancel</button>
          <button type="submit" disabled={busy} className={SUBMIT_CLASS}>{busy ? "Creating..." : "Create"}</button>
        </div>
      </form>
    </Modal>
  );
}

export function EditEngagementModal({ engagement, onSaved, onDelete, onClose }: {
  engagement: Engagement;
  onSaved: (engagement: Engagement) => void;
  /** Omit for tokens that may not delete engagements. */
  onDelete?: (() => void) | undefined;
  onClose: () => void;
}) {
  const [name, setName] = useState(engagement.name);
  const [target, setTarget] = useState(engagement.scope.target);
  const [mode, setMode] = useState<ScopeMode>(engagement.scope.mode);
  const [noise, setNoise] = useState<NoiseProfile>(engagement.noiseProfile);
  const [status, setStatus] = useState<Engagement["status"]>(engagement.status);
  const [inScope, setInScope] = useState(engagement.scope.inScope.join("\n"));
  const [outOfScope, setOutOfScope] = useState(engagement.scope.outOfScope.join("\n"));
  const { run, busy, error } = useAsyncAction();

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const saved = await apiFetch<{ engagement: Engagement }>(`/api/engagements/${engagement.id}`, {
        method: "PATCH",
        signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
        body: JSON.stringify({
          name: name.trim() || engagement.name,
          noiseProfile: noise,
          status,
          scope: {
            ...engagement.scope,
            target: target.trim() || engagement.scope.target,
            mode,
            inScope: rules(inScope, /\r?\n/),
            outOfScope: rules(outOfScope, /\r?\n/),
          },
        }),
      });
      onSaved(saved.engagement);
      onClose();
    });
  }

  return (
    <Modal aria-labelledby="edit-eng-title" onDismiss={busy ? undefined : onClose}>
      <form
        onSubmit={submit}
        className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
      >
        <h3 id="edit-eng-title" className="text-sm font-bold text-ink">Edit Engagement</h3>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-ink-2">
            Name
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
            />
          </label>
          <label className="block text-xs font-medium text-ink-2">
            Primary Target
            <input
              required
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
            />
          </label>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <label className="block text-xs font-medium text-ink-2">
            Scope Mode
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as ScopeMode)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-2 text-xs text-ink"
            >
              <option value="strict">strict</option>
              <option value="flexible">flexible</option>
            </select>
          </label>
          <label className="block text-xs font-medium text-ink-2">
            Noise Profile
            <select
              value={noise}
              onChange={(e) => setNoise(e.target.value as NoiseProfile)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-2 text-xs text-ink"
            >
              <option value="quiet">quiet</option>
              <option value="balanced">balanced</option>
              <option value="aggressive">aggressive</option>
            </select>
          </label>
          <label className="block text-xs font-medium text-ink-2">
            Status
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as Engagement["status"])}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-2 text-xs text-ink"
            >
              <option value="active">active</option>
              <option value="paused">paused</option>
              <option value="archived">archived</option>
            </select>
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-ink-2">
            In-Scope Rules
            <textarea
              rows={4}
              value={inScope}
              onChange={(e) => setInScope(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas p-2 font-mono text-xs text-ink"
            />
          </label>
          <label className="block text-xs font-medium text-ink-2">
            Out-of-Scope Exclusions
            <textarea
              rows={4}
              value={outOfScope}
              onChange={(e) => setOutOfScope(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas p-2 font-mono text-xs text-ink"
            />
          </label>
        </div>
        <ActionError prefix="Could not save your changes" message={error} />
        <div className="flex items-center justify-between pt-2">
          {onDelete ? (
            <button
              type="button"
              disabled={busy}
              onClick={onDelete}
              className="rounded-lg border border-danger/40 bg-danger-surface px-3 py-1.5 text-xs font-semibold text-danger hover:opacity-90 disabled:opacity-50"
            >
              Delete Engagement
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={onClose} className={CANCEL_CLASS}>Cancel</button>
            <button type="submit" disabled={busy} className={SUBMIT_CLASS}>{busy ? "Saving..." : "Save Changes"}</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteEngagementModal({ engagement, onDeleted, onClose }: {
  engagement: Engagement;
  onDeleted: (engagementId: string) => void;
  onClose: () => void;
}) {
  const { run, busy, error } = useAsyncAction();
  return (
    <ConfirmDialog
      open
      title={`Delete "${engagement.name}"?`}
      message={`This stops its running sessions and removes its assets, plan, findings, evidence, transcripts and approvals from the database. Files that agents saved stay on disk, in ${engagement.workdir}.`}
      confirmLabel="Delete Permanently"
      busy={busy}
      error={error}
      onCancel={onClose}
      onConfirm={() =>
        void run(async () => {
          await apiFetch(`/api/engagements/${engagement.id}`, {
            method: "DELETE",
            signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
          });
          onDeleted(engagement.id);
          onClose();
        })
      }
    />
  );
}
