import { describe, expect, test } from "bun:test";
import type { ApprovalRequest } from "@riftor/contracts";
import { ApiError } from "../api.ts";
import {
  classifyApprovalResolveError,
  formatPendingApprovalError,
  prunePendingResolveErrors,
} from "./approvalDrawerState.ts";

function makeApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "apr_1",
    engagementId: "eng_1",
    sessionId: "ses_1",
    machineId: "mch_1",
    kind: "agent_confirm",
    title: "Approve probe?",
    message: "Allow probe?",
    details: {},
    status: "pending",
    createdAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

describe("approvalDrawerState", () => {
  test("classifies 503 offline node response as retryable with pending approval", () => {
    const pending = makeApproval({ status: "pending" });
    const err = new ApiError(
      "Approval apr_1 is still pending: it could not be delivered to the agent (Remote node offline). Retry once the node is back online.",
      503,
      { retryable: true, approval: pending },
    );

    expect(classifyApprovalResolveError(err)).toEqual({
      message: err.message,
      retryable: true,
      updatedApproval: pending,
    });
  });

  test("classifies 409 dead runtime response as terminal with expired approval", () => {
    const expired = makeApproval({ status: "expired", decisionNote: "Delivery to agent failed: exited" });
    const err = new ApiError(
      "Approval apr_1 could not be delivered to the agent: the agent RPC process has exited",
      409,
      { retryable: false, approval: expired },
    );

    expect(classifyApprovalResolveError(err)).toEqual({
      message: err.message,
      retryable: false,
      updatedApproval: expired,
    });
  });

  test("treats non-pending approval payload as non-retryable even when retryable flag is omitted", () => {
    const approved = makeApproval({ status: "approved" });
    const err = new ApiError("Already resolved", 409, { approval: approved });

    expect(classifyApprovalResolveError(err)).toEqual({
      message: "Already resolved",
      retryable: false,
      updatedApproval: approved,
    });
  });

  test("treats generic network errors as retryable", () => {
    const result = classifyApprovalResolveError(new Error("Failed to fetch"));
    expect(result).toEqual({
      message: "Failed to fetch",
      retryable: true,
    });
  });

  test("formats retryable messages without duplicating still-pending or retry text", () => {
    const serverMsg =
      "Approval apr_1 is still pending: it could not be delivered to the agent. Retry once the node is back online.";
    expect(formatPendingApprovalError(serverMsg)).toBe(serverMsg);
    expect(formatPendingApprovalError("Network timeout.")).toBe(
      "Could not resolve this gate: Network timeout. It is still pending — retry below.",
    );
  });

  test("prunes stale card errors while keeping reference equality when unchanged", () => {
    const initial = { apr_1: "Error 1", apr_2: "Error 2" };
    const unchanged = prunePendingResolveErrors(initial, new Set(["apr_1", "apr_2", "apr_3"]));
    expect(unchanged).toBe(initial);

    const pruned = prunePendingResolveErrors(initial, new Set(["apr_2"]));
    expect(pruned).toEqual({ apr_2: "Error 2" });
  });
});
