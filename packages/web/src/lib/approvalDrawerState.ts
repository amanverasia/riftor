import type { ApprovalRequest } from "@riftor/contracts";
import { ApiError } from "../api.ts";

export interface ApprovalResolveFailureNotice {
  approvalId: string;
  title: string;
  sessionId: string;
  message: string;
  expired: boolean;
}

export interface ClassifiedApprovalResolveError {
  message: string;
  retryable: boolean;
  updatedApproval?: ApprovalRequest;
}

function isApprovalRequest(val: unknown): val is ApprovalRequest {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    typeof rec.sessionId === "string" &&
    typeof rec.engagementId === "string" &&
    typeof rec.status === "string"
  );
}

/**
 * Classifies an approval resolution failure as retryable (keeping the gate
 * actionable) or terminal (expired/settled, carrying any returned approval).
 */
export function classifyApprovalResolveError(err: unknown): ClassifiedApprovalResolveError {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = rawMessage.trim() || "Failed to resolve approval";

  if (err instanceof ApiError) {
    const updatedApproval = isApprovalRequest(err.data.approval) ? err.data.approval : undefined;
    const retryable =
      err.data.retryable === false || (updatedApproval !== undefined && updatedApproval.status !== "pending")
        ? false
        : true;
    return {
      message,
      retryable,
      ...(updatedApproval ? { updatedApproval } : {}),
    };
  }

  return { message, retryable: true };
}

/**
 * Formats an inline retryable error for a still-pending approval card without
 * duplicating "still pending" / "retry" wording already in server messages.
 */
export function formatPendingApprovalError(message: string): string {
  const trimmed = message.trim() || "Failed to resolve approval";
  if (/still pending|retry/i.test(trimmed)) {
    return trimmed;
  }
  return `Could not resolve this gate: ${trimmed.replace(/\.+$/, "")}. It is still pending — retry below.`;
}

/**
 * Drops stale per-card errors whose approvals are no longer pending while
 * preserving referential equality when nothing changed.
 */
export function prunePendingResolveErrors(
  errors: Record<string, string>,
  pendingIds: ReadonlySet<string>,
): Record<string, string> {
  const entries = Object.entries(errors);
  if (entries.every(([id]) => pendingIds.has(id))) {
    return errors;
  }
  const next: Record<string, string> = {};
  for (const [id, msg] of entries) {
    if (pendingIds.has(id)) {
      next[id] = msg;
    }
  }
  return next;
}
