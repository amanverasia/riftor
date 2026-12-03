import { useEffect, useRef, useState } from "react";
import type { Engagement } from "@riftor/contracts";
import { apiFetch } from "../api.ts";

const formats = [
  { id: "markdown", label: "Markdown", extension: "md", mime: "text/markdown" },
  { id: "hackerone", label: "HackerOne", extension: "md", mime: "text/markdown" },
  { id: "json", label: "JSON", extension: "json", mime: "application/json" },
  { id: "sarif", label: "SARIF", extension: "sarif", mime: "application/sarif+json" },
] as const;

interface Preview {
  content: string;
  redacted: boolean;
  redactionSummary: { totalReplacements: number; byCategory: Record<string, number> };
}

export function ReportPreviewModal({ engagement, readOnly = true, close }: {
  engagement: Engagement;
  readOnly?: boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState<(typeof formats)[number]>(formats[0]);
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [unredacted, setUnredacted] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const redacted = readOnly || !unredacted;
  const params = new URLSearchParams({
    format: format.id,
    redacted: String(redacted),
    reviewFilter: approvedOnly ? "approved" : "non_rejected",
  });
  const request = `/api/engagements/${engagement.id}/report?${params}`;
  const [response, setResponse] = useState<{ request: string; preview?: Preview; error?: string } | null>(null);
  const current = response?.request === request ? response : null;
  const preview = current?.preview?.redacted === redacted ? current.preview : undefined;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<Preview>(request, { signal: controller.signal }).then((preview) => {
      if (controller.signal.aborted) return;
      if (preview.redacted !== redacted) throw new Error("Report redaction did not match the preview request");
      setResponse({ request, preview });
    }).catch((error) => {
      if (!controller.signal.aborted) setResponse({ request, error: String(error.message ?? error) });
    });
    return () => controller.abort();
  }, [request, redacted]);

  function changeOptions(update: () => void) {
    setResponse(null);
    setCopyStatus("");
    update();
  }

  async function copy() {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopyStatus("Copied.");
    } catch {
      setCopyStatus("Could not copy. Select the preview text to copy it.");
    }
  }

  function download() {
    if (!preview) return;
    const blob = new Blob([preview.content], { type: `${format.mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${engagement.slug}-${format.id}.${format.extension}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <dialog ref={dialog} onCancel={(event) => { event.preventDefault(); if (confirming) setConfirming(false); else close(); }}
      aria-labelledby="report-preview-title"
      className="m-auto max-h-[90dvh] w-[min(94vw,60rem)] min-w-0 overflow-auto rounded-xl border border-border bg-surface p-4 text-ink shadow-xl backdrop:bg-black/45">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="report-preview-title" className="text-base font-semibold">Report preview</h2>
        <button type="button" onClick={close} autoFocus className="rounded-lg border border-border px-2 py-1 text-xs hover:bg-surface-hover">Close</button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="Report format">
        {formats.map((choice) => (
          <button type="button" key={choice.id} aria-pressed={choice.id === format.id}
            onClick={() => { if (choice.id !== format.id) changeOptions(() => setFormat(choice)); }}
            className="rounded-lg border border-border px-2 py-1 text-xs hover:bg-surface-hover aria-pressed:bg-accent-surface">
            {choice.label}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={approvedOnly} onChange={(event) => {
            const checked = event.target.checked;
            changeOptions(() => setApprovedOnly(checked));
          }} />
          Approved only
        </label>
        {!readOnly && <button type="button" aria-pressed={!redacted} className="rounded-lg border border-border px-2 py-1 hover:bg-surface-hover"
          onClick={() => {
            if (redacted) setConfirming(true);
            else changeOptions(() => setUnredacted(false));
          }}>
          {redacted ? "Show unredacted" : "Restore redaction"}
        </button>}
        {preview && redacted && <span className="rounded-lg border border-border bg-canvas px-2 py-1">
          Redacted · {preview.redactionSummary.totalReplacements} replacements
        </span>}
      </div>
      {!readOnly && confirming && <div className="mt-3 space-y-2 rounded-lg border border-warn bg-warn-surface p-3 text-xs">
        <p>Unredacted reports may contain credentials and local paths. Confirm to reveal them.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setConfirming(false)} className="rounded border border-border px-2 py-1">Cancel</button>
          <button type="button" onClick={() => {
            setConfirming(false);
            changeOptions(() => setUnredacted(true));
          }} className="rounded border border-warn px-2 py-1">Confirm unredacted preview</button>
        </div>
      </div>}
      {!redacted && <p role="status" className="mt-3 rounded-lg border border-warn bg-warn-surface p-2 text-xs">
        Unredacted output may contain credentials and local paths.
      </p>}
      {current?.error && <p role="alert" className="mt-3 break-words text-xs text-danger">{current.error}</p>}
      {!current && <p role="status" className="mt-3 text-xs text-ink-muted">Loading report…</p>}
      {preview && (
        <pre tabIndex={0} aria-label="Report content"
          className="mt-3 max-h-[55dvh] min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-code-bg p-3 text-xs">
          {preview.content}
        </pre>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 text-xs">
        {copyStatus && <span role="status" className="text-ink-2">{copyStatus}</span>}
        <button type="button" disabled={!preview} onClick={() => void copy()}
          className="rounded-lg border border-border px-3 py-1.5 hover:bg-surface-hover disabled:opacity-50">Copy</button>
        <button type="button" disabled={!preview} onClick={download}
          className="rounded-lg bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50">Download</button>
      </div>
    </dialog>
  );
}
