/** Append-only, engagement-scoped audit timeline of meaningful state changes. */
export type ActivityType =
  | "engagement.created"
  | "engagement.updated"
  | "session.started"
  | "session.status"
  | "session.error"
  | "session.connection"
  | "orchestration"
  | "approval.requested"
  | "approval.resolved"
  | "finding.created"
  | "finding.reviewed"
  | "finding.status"
  | "finding.deleted"
  | "evidence.captured";

export const ACTIVITY_TYPES: readonly ActivityType[] = [
  "engagement.created",
  "engagement.updated",
  "session.started",
  "session.status",
  "session.error",
  "session.connection",
  "orchestration",
  "approval.requested",
  "approval.resolved",
  "finding.created",
  "finding.reviewed",
  "finding.status",
  "finding.deleted",
  "evidence.captured",
];

/** Who caused the change: a human operator, an agent session, or the control plane itself. */
export type ActivityActorKind = "operator" | "session" | "system";

/** What a timeline entry links to, so the UI can deep-link into the right view. */
export type ActivityTargetKind = "engagement" | "session" | "approval" | "finding" | "evidence";

export interface ActivityEvent {
  id: string;
  engagementId: string;
  type: ActivityType;
  /** Display name of the actor: an operator label, a session title, or "Riftor". */
  actor: string;
  actorKind: ActivityActorKind;
  sessionId?: string;
  machineId?: string;
  targetId?: string;
  targetKind?: ActivityTargetKind;
  /** One plain-language sentence. */
  summary: string;
  detail?: Record<string, unknown>;
  createdAt: string;
}

export interface ActivityPage {
  events: ActivityEvent[];
  /** Opaque cursor for the next (older) page, absent on the last page. */
  nextCursor?: string;
}
