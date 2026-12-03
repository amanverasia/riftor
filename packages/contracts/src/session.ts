export type ProviderKind = "omp" | "pi" | "acp";
export type AgentRole = "operator" | "planner" | "recon" | "tester" | "analyst";
export type SessionStatus =
  | "starting"
  | "idle"
  | "working"
  | "blocked"
  | "stopped"
  | "error";

export interface AgentSession {
  id: string;
  engagementId: string;
  machineId: string;
  provider: ProviderKind;
  role: AgentRole;
  title: string;
  model?: string;
  thinkingLevel?: string;
  workdir: string;
  sessionDir?: string;
  status: SessionStatus;
  statusDetail?: string;
  parentSessionId?: string;
  intentNodeId?: string;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface AvailableModel {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
}

export type SessionMessageRole = "user" | "assistant" | "tool" | "system";
export type SessionMessageKind =
  | "text"
  | "thinking"
  | "tool_call"
  | "tool_result"
  | "notice"
  | "error";

export interface SessionMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: SessionMessageRole;
  kind: SessionMessageKind;
  content: string;
  toolName?: string;
  toolCallId?: string;
  toolInput?: Record<string, unknown>;
  isError?: boolean;
  createdAt: string;
}
