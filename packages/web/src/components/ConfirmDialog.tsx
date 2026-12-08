import { useId, useRef, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { useModalFocus } from "../lib/useModalFocus.ts";

interface ConfirmDialogProps {
  open: boolean;
  /** Short question naming the item, e.g. `Delete finding #12?`. */
  title: string;
  /** What happens if the operator confirms, including the item name and consequence. */
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Disable the buttons while the destructive request is in flight. */
  busy?: boolean;
  /** Failure from the last attempt; the dialog stays open so the operator can retry. */
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * One reusable, accessible confirmation dialog for destructive actions.
 * Traps focus, closes on Escape/backdrop click, restores focus to the opener,
 * and styles the confirm button as the dangerous choice.
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Delete",
  cancelLabel = "Cancel",
  busy = false,
  error,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const messageId = useId();
  const errorId = useId();

  useModalFocus(open, panelRef, busy ? undefined : onCancel);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={error ? `${messageId} ${errorId}` : messageId}
        className="w-full max-w-sm min-w-0 space-y-4 rounded-2xl border border-danger/30 bg-surface p-5 shadow-2xl"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <div className="min-w-0">
            <h3 id={titleId} className="break-words text-sm font-bold text-ink">
              {title}
            </h3>
            <div id={messageId} className="mt-1 break-words text-xs leading-relaxed text-ink-muted">
              {message}
            </div>
          </div>
        </div>

        {error && (
          <p
            id={errorId}
            role="alert"
            className="break-words rounded-lg border border-danger/35 bg-danger-surface px-2.5 py-1.5 text-[11px] text-danger"
          >
            {error}
          </p>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="rounded-lg bg-danger px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Working..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
