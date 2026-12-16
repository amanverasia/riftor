import type { ActivityActorKind, ActivityEvent } from "./activity.ts";
import type { ApprovalRequest } from "./approval.ts";
import type { BrowserContextSummary, BrowserRuntimeStatus } from "./browser.ts";
import type {
  Asset,
  Engagement,
  EngagementNote,
  EvidenceSummary,
  ExplorationNode,
  Finding,
  MethodologyItem,
} from "./engagement.ts";
import type { Machine } from "./machine.ts";
import type { AgentSession, OrchestrationEvent, SessionMessage } from "./session.ts";

export interface EngagementSnapshot {
  engagement: Engagement;
  assets: Asset[];
  exploration: ExplorationNode[];
  findings: Finding[];
  evidence: EvidenceSummary[];
  /** Whether the stored receipts still match their SHA-256 chain. */
  evidenceChain: { valid: boolean; brokenAtId?: string };
  methodology: MethodologyItem[];
  notes: EngagementNote[];
  orchestrationEvents: OrchestrationEvent[];
}

export interface CaidoStatus {
  configured: boolean;
  connected: boolean;
  url?: string;
  activeProjectId?: string;
  activeProjectName?: string;
  error?: string;
}

export interface CaidoRequestSummary {
  id: string;
  method: string;
  host: string;
  port: number;
  path: string;
  query?: string;
  isTls: boolean;
  statusCode?: number;
  length?: number;
  rawRequest?: string;
  rawResponse?: string;
  createdAt?: string;
}

/** How often the control plane sends `heartbeat` to every `/ws` client. */
export const WS_HEARTBEAT_INTERVAL_MS = 15_000;

/** What the activity timeline shows of a finding after its row is gone. */
export type DeletedFinding = Pick<Finding, "number" | "title" | "severity" | "reviewState" | "createdBySessionId">;

export type ServerWsEvent =
  /** Proves a quiet connection is still alive. Browsers hide protocol-level pings. */
  | { type: "heartbeat" }
  | {
      type: "snapshot";
      engagements: Engagement[];
      machines: Machine[];
      sessions: AgentSession[];
      approvals: ApprovalRequest[];
    }
  | { type: "engagement.updated"; engagement: Engagement }
  | { type: "engagement.deleted"; engagementId: string }
  | { type: "machine.updated"; machine: Machine }
  | { type: "machine.deleted"; machineId: string }
  | { type: "session.updated"; session: AgentSession }
  | { type: "session.message"; message: SessionMessage }
  | {
      type: "session.delta";
      sessionId: string;
      kind: "text" | "thinking";
      delta: string;
    }
  | { type: "approval.created"; approval: ApprovalRequest }
  | { type: "approval.resolved"; approval: ApprovalRequest }
  | { type: "finding.upserted"; finding: Finding }
  | {
      type: "finding.deleted";
      engagementId: string;
      findingId: string;
      /** Snapshot taken before the row is deleted, for the activity timeline. */
      finding?: DeletedFinding;
      actor?: string;
      actorKind?: ActivityActorKind;
      sessionId?: string;
    }
  | { type: "asset.upserted"; asset: Asset }
  | { type: "exploration.upserted"; node: ExplorationNode }
  | { type: "methodology.updated"; item: MethodologyItem }
  | { type: "evidence.created"; evidence: EvidenceSummary }
  | { type: "note.created"; note: EngagementNote }
  | { type: "note.deleted"; engagementId: string; noteId: string }
  | { type: "orchestration.event"; event: OrchestrationEvent }
  | { type: "activity.created"; event: ActivityEvent }
  | { type: "browser.context.updated"; context: BrowserContextSummary }
  | { type: "browser.context.closed"; contextId: string; engagementId: string; machineId: string }
  | { type: "browser.runtime.updated"; status: BrowserRuntimeStatus };
