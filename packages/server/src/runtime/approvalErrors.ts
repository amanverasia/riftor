import type { ApprovalRequest } from "@riftor/contracts";

/**
 * Typed error for approval conflicts and delivery failures. Transport drops
 * can be retried (`503`), while resolved approvals and runtime exits return `409`.
 */
export class ApprovalDeliveryError extends Error {
  readonly statusCode: 409 | 503;
  readonly retryable: boolean;
  readonly approval: ApprovalRequest | undefined;

  constructor(
    message: string,
    opts: { statusCode: 409 | 503; retryable: boolean; approval?: ApprovalRequest | undefined },
  ) {
    super(message);
    this.name = "ApprovalDeliveryError";
    this.statusCode = opts.statusCode;
    this.retryable = opts.retryable;
    this.approval = opts.approval;
  }
}

export function approvalAlreadyResolved(approval: ApprovalRequest | null, id: string): ApprovalDeliveryError {
  return new ApprovalDeliveryError(`Approval already resolved: ${id}`, {
    statusCode: 409,
    retryable: false,
    approval: approval ?? undefined,
  });
}
