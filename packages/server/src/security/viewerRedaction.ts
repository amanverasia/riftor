import type { AuthPrincipal, ServerWsEvent } from "@riftor/contracts";
import { ReportRedactor } from "./redact.ts";

export function isViewerPrincipal(principal: AuthPrincipal | null | undefined): boolean {
  return principal?.role === "viewer";
}

/**
 * Project a read payload for a `viewer` principal through the report redactor
 * (deterministic `[REDACTED_*_N]` placeholders), consistent with redacted
 * report exports. Operators/admins — and session tokens, which carry no
 * principal here — receive the payload unchanged.
 *
 * This is a response-time projection only: the redactor never mutates its
 * input when it replaces values, and stored evidence/findings rows (and the
 * SHA-256 evidence chain over them) are untouched.
 */
export function redactForViewer<T>(principal: AuthPrincipal | null | undefined, data: T): T {
  if (!isViewerPrincipal(principal)) return data;
  return new ReportRedactor().redact(data);
}

/**
 * Redacted copy of a WebSocket event for viewer sockets. Browser runtime
 * status additionally keeps the established viewer rule of stripping the
 * executable path (and forbidding installs), on top of redaction.
 */
export function redactWsEventForViewer(event: ServerWsEvent): ServerWsEvent {
  const base: ServerWsEvent =
    event.type === "browser.runtime.updated"
      ? (() => {
          const { executablePath: _ignored, ...rest } = event.status;
          return {
            type: "browser.runtime.updated",
            status: { ...rest, canInstall: false },
          } as ServerWsEvent;
        })()
      : event;
  return new ReportRedactor().redact(base);
}
