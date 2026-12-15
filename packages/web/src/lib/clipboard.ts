import { useEffect, useRef, useState } from "react";

/**
 * Copy text and report whether it worked. Browsers only expose the clipboard
 * API on HTTPS and localhost, so plain-HTTP Tailnet URLs need the older command.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied, or the document lost focus. The fallback may still work.
  }
  const active = document.activeElement;
  // Everything outside an open modal is inert, so the field has to live inside it.
  const host = active?.closest("dialog[open]") ?? document.body;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.setAttribute("aria-hidden", "true");
  field.className = "fixed top-0 left-0 h-px w-px opacity-0";
  host.append(field);
  try {
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
  }
}

/** Which copy button was last used, and whether its text reached the clipboard. */
export function useCopy() {
  const [result, setResult] = useState<{ key: string; ok: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  return {
    copy: async (text: string, key = "") => {
      const ok = await copyText(text);
      setResult({ key, ok });
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setResult(null), ok ? 1600 : 4000);
    },
    copied: (key = "") => result?.key === key && result.ok,
    failed: (key = "") => result?.key === key && !result.ok,
  };
}
