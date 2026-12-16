export const PROVIDER_KINDS = ["omp", "pi", "acp"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
/** The levels that all agents know. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** With those that only omp has. Agents don't refuse an unknown level, but some stop thinking. */
export const ALL_THINKING_LEVELS = [...THINKING_LEVELS, "auto", "persistent"] as const;
export const AGENT_ROLES = [
  "orchestrator",
  "red_teamer",
  "report_maker",
  "planner",
  "operator",
  "recon",
  "tester",
  "analyst",
] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const ORCHESTRATOR_ROLES: ReadonlySet<AgentRole> = new Set([
  "orchestrator",
  "red_teamer",
  "report_maker",
  "planner",
]);

export function isOrchestratorRole(role: AgentRole): boolean {
  return ORCHESTRATOR_ROLES.has(role);
}

export type SessionStatus =
  | "starting"
  | "idle"
  | "working"
  | "blocked"
  | "stopped"
  | "settled"
  | "archived"
  | "error";

export type SessionErrorCategory =
  | "machine_offline"
  | "provider_auth"
  | "provider_runtime"
  | "approval_blocked"
  | "unknown";

export type SessionConnectionWarning = "machine_offline";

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
  errorCategory?: SessionErrorCategory;
  connectionWarning?: SessionConnectionWarning;
  summary?: string;
  lastActivity?: string;
  settledAt?: string;
  archivedAt?: string;
  parentSessionId?: string;
  intentNodeId?: string;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

export type OrchestrationEventKind =
  | "delegate"
  | "reparent"
  | "report_up"
  | "read_output"
  | "guide"
  | "settled"
  | "archived";

const MEANINGLESS_FILLER_RE = /^[.\u2026\u00b7\u2022\-–—_:;,\s]+$/;

/**
 * Returns true for empty or punctuation-only placeholder text blocks (such as
 * "." or "...") emitted by some tool-calling models alongside tool calls.
 */
export function isMeaninglessAssistantFiller(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return MEANINGLESS_FILLER_RE.test(trimmed);
}

export interface OrchestrationEvent {
  id: string;
  engagementId: string;
  kind: OrchestrationEventKind;
  fromSessionId: string;
  toSessionId?: string;
  label: string;
  detail?: string;
  createdAt: string;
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

/** Consecutive messages of one session, oldest first. */
export interface SessionMessagePage {
  messages: SessionMessage[];
  /** Pass as `before` to get the messages that come before these. Absent when there are none. */
  nextBefore?: number;
}
