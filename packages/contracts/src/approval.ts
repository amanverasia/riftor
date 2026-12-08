export type ApprovalKind =
  | "out_of_scope"
  | "dangerous_command"
  | "budget_limit"
  | "browser_install"
  | "agent_confirm"
  | "agent_select"
  | "agent_input";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalRequest {
  id: string;
  engagementId: string;
  sessionId: string;
  machineId: string;
  kind: ApprovalKind;
  title: string;
  message: string;
  details: Record<string, unknown>;
  options?: string[];
  rpcRequestId?: string;
  status: ApprovalStatus;
  decisionNote?: string;
  responseValue?: unknown;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
}
