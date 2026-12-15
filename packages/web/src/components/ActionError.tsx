/** Inline reason a control's request failed. Renders nothing while there isn't one. */
export function ActionError({ prefix, message }: { prefix?: string; message: string | null | undefined }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="min-w-0 break-words rounded-lg border border-danger/35 bg-danger-surface px-2.5 py-1.5 text-xs text-danger"
    >
      {prefix ? `${prefix}: ${message}` : message}
    </p>
  );
}
