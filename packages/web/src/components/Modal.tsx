import { useLayoutEffect, useRef, type AriaAttributes, type KeyboardEvent, type ReactNode } from "react";

interface ModalProps extends Pick<AriaAttributes, "aria-label" | "aria-labelledby" | "aria-describedby"> {
  children: ReactNode;
  role?: "dialog" | "alertdialog";
  placement?: "center" | "left" | "right";
  dismissOnBackdrop?: boolean;
  /** Omit while the dialog cannot be dismissed, e.g. during a destructive request. */
  onDismiss?: (() => void) | undefined;
}

const layout = {
  center: "items-center-safe justify-center p-3 sm:p-4",
  left: "justify-start",
  right: "justify-end",
};

// Native modality prevents background focus. Wrap at the ends so a Tab at the
// boundary goes straight to the other end instead of visiting browser chrome.
function wrapTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const dialog = event.currentTarget;
  const controls = [...dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], iframe, [tabindex]")]
    .filter((el) =>
      el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") && el.getClientRects().length > 0,
    );
  const first = controls[0];
  const last = controls.at(-1);
  if (!first || !last) {
    event.preventDefault();
    dialog.focus();
  } else if (event.target === dialog || event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

/** Mount only while open. The browser owns the modal stack and restores the opener on close. */
export function Modal({ children, placement = "center", dismissOnBackdrop, onDismiss, ...aria }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const initial = dialog.querySelector<HTMLElement>("[data-autofocus]");
    if (initial) initial.autofocus = true;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      {...aria}
      ref={ref}
      aria-modal="true"
      className={`fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto border-0 bg-transparent text-ink open:flex backdrop:bg-black/45 backdrop:backdrop-blur-xs ${layout[placement]}`}
      onKeyDown={wrapTab}
      onCancel={(event) => {
        // Keep React in charge of the open state, including non-dismissible dialogs.
        event.preventDefault();
        event.stopPropagation();
        onDismiss?.();
      }}
      onClick={(event) => {
        if (dismissOnBackdrop && event.target === event.currentTarget) onDismiss?.();
      }}
    >
      {children}
    </dialog>
  );
}
