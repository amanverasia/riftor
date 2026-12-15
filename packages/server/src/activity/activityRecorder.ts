import type {
  ActivityEvent,
  AgentSession,
  ApprovalRequest,
  Engagement,
  EvidenceSummary,
  Finding,
  OrchestrationEvent,
  ServerWsEvent,
  Loose,
} from "@riftor/contracts";
import type { RiftorStores } from "../db/stores.ts";

type ActivityInput = Loose<Omit<ActivityEvent, "id" | "createdAt">>;

/** Session statuses worth a timeline entry; working/idle churn and settle/archive (covered by orchestration events) are skipped. */
/** A session first seen within this window of its creation counts as newly started. */
const FRESH_SESSION_MS = 60_000;

const NOTABLE_SESSION_STATUS = new Set<AgentSession["status"]>(["blocked", "stopped", "error"]);
const INACTIVE_SESSION_STATUS = new Set<AgentSession["status"]>(["stopped", "error", "settled", "archived"]);

const ORCHESTRATION_VERB: Record<OrchestrationEvent["kind"], string> = {
  delegate: "delegated to",
  reparent: "assigned",
  report_up: "reported to",
  read_output: "read the output of",
  guide: "sent guidance to",
  settled: "settled",
  archived: "archived",
};

const REVIEW_LABEL: Record<NonNullable<Finding["reviewState"]>, string> = {
  needs_review: "needs review",
  approved: "approved",
  rejected: "rejected",
  needs_more_evidence: "needs more evidence",
};

function clip(text: string | undefined, max = 160): string | undefined {
  if (!text) return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

interface SessionSnapshot {
  engagementId: string;
  status: AgentSession["status"];
  connectionWarning: boolean;
}

interface FindingSnapshot {
  engagementId: string;
  reviewState?: Finding["reviewState"];
  status: Finding["status"];
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Derives the engagement activity timeline from the same WebSocket events the UI
 * already receives, so every mutation path (REST, MCP, session runtime, node hub)
 * is covered without instrumenting each call site. It remembers the last seen
 * state of sessions, findings, and engagements to tell creations from transitions,
 * seeded from the database so a restart doesn't replay history as new events.
 */
export class ActivityRecorder {
  private static readonly MAX_SESSIONS = 4_000;
  private static readonly MAX_FINDINGS = 4_000;
  private static readonly MAX_ENGAGEMENTS = 1_000;

  private readonly sessions = new Map<string, SessionSnapshot>();
  private readonly findings = new Map<string, FindingSnapshot>();
  private readonly engagements = new Map<string, string>();

  constructor(
    private readonly stores: RiftorStores,
    private readonly publish: (event: ActivityEvent) => void,
  ) {
    for (const eng of stores.listEngagements()) {
      setBoundedMap(this.engagements, eng.id, this.engagementFingerprint(eng), ActivityRecorder.MAX_ENGAGEMENTS);
      for (const f of stores.listFindings(eng.id)) {
        setBoundedMap(this.findings, f.id, { engagementId: eng.id, reviewState: f.reviewState, status: f.status }, ActivityRecorder.MAX_FINDINGS);
      }
    }
    for (const s of stores.listSessions()) {
      setBoundedMap(
        this.sessions,
        s.id,
        { engagementId: s.engagementId, status: s.status, connectionWarning: Boolean(s.connectionWarning) },
        ActivityRecorder.MAX_SESSIONS,
      );
    }
  }

  /** Feed every broadcast event here. Never throws. */
  observe(event: ServerWsEvent): void {
    try {
      for (const input of this.derive(event)) {
        const stored = this.stores.appendActivity(input);
        this.publish(stored);
      }
    } catch {
      // The timeline is best-effort; it must never break the mutation that triggered it.
    }
  }

  private derive(event: ServerWsEvent): ActivityInput[] {
    switch (event.type) {
      case "engagement.updated":
        return this.onEngagement(event.engagement);
      case "engagement.deleted":
        this.engagements.delete(event.engagementId);
        for (const [sid, snap] of this.sessions) {
          if (snap.engagementId === event.engagementId) this.sessions.delete(sid);
        }
        for (const [fid, snap] of this.findings) {
          if (snap.engagementId === event.engagementId) this.findings.delete(fid);
        }
        return [];
      case "session.updated":
        return this.onSession(event.session);
      case "orchestration.event":
        return this.onOrchestration(event.event);
      case "approval.created":
        return this.onApprovalCreated(event.approval);
      case "approval.resolved":
        return this.onApprovalResolved(event.approval);
      case "finding.upserted":
        return this.onFinding(event.finding);
      case "finding.deleted":
        return this.onFindingDeleted(event);
      case "evidence.created":
        return this.onEvidence(event.evidence);
      default:
        return [];
    }
  }

  private sessionActor(sessionId: string | undefined): { actor: string; machineId?: string } | null {
    if (!sessionId) return null;
    const ses = this.stores.getSession(sessionId);
    return ses ? { actor: ses.title, machineId: ses.machineId } : { actor: `Session ${sessionId}` };
  }

  private machineName(machineId: string | undefined): string | undefined {
    return machineId ? (this.stores.getMachine(machineId)?.name ?? machineId) : undefined;
  }

  private engagementFingerprint(eng: Engagement): string {
    return JSON.stringify([eng.name, eng.status, eng.noiseProfile, eng.scope.mode, eng.scope.inScope, eng.scope.outOfScope]);
  }

  private onEngagement(eng: Engagement): ActivityInput[] {
    const prev = this.engagements.get(eng.id);
    const next = this.engagementFingerprint(eng);
    setBoundedMap(this.engagements, eng.id, next, ActivityRecorder.MAX_ENGAGEMENTS);
    if (prev === next) return [];
    const base = { engagementId: eng.id, actor: "Operator", actorKind: "operator" as const, targetId: eng.id, targetKind: "engagement" as const };
    if (prev === undefined) {
      // Content written alongside the engagement without its own broadcast (e.g. the
      // sample seeder) becomes the baseline, so later edits diff instead of reading as new.
      this.seedEngagementContents(eng.id);
      return [
        {
          ...base,
          type: "engagement.created",
          summary: `Engagement "${eng.name}" created targeting ${eng.scope.target} (${eng.scope.mode} scope, ${eng.noiseProfile} noise).`,
          detail: { inScope: eng.scope.inScope, outOfScope: eng.scope.outOfScope },
        },
      ];
    }
    return [
      {
        ...base,
        type: "engagement.updated",
        summary: `Engagement settings updated: ${eng.status}, ${eng.scope.mode} scope, ${eng.noiseProfile} noise, ${eng.scope.inScope.length} in-scope / ${eng.scope.outOfScope.length} out-of-scope rules.`,
        detail: { inScope: eng.scope.inScope, outOfScope: eng.scope.outOfScope },
      },
    ];
  }

  private seedEngagementContents(engagementId: string): void {
    for (const f of this.stores.listFindings(engagementId)) {
      if (!this.findings.has(f.id)) {
        setBoundedMap(
          this.findings,
          f.id,
          { engagementId, reviewState: f.reviewState, status: f.status },
          ActivityRecorder.MAX_FINDINGS,
        );
      }
    }
    for (const s of this.stores.listSessions(engagementId)) {
      if (!this.sessions.has(s.id)) {
        setBoundedMap(
          this.sessions,
          s.id,
          { engagementId, status: s.status, connectionWarning: Boolean(s.connectionWarning) },
          ActivityRecorder.MAX_SESSIONS,
        );
      }
    }
  }

  private onSession(ses: AgentSession): ActivityInput[] {
    const prev = this.sessions.get(ses.id);
    // First sighting of an old session (written without a broadcast): baseline it silently.
    if (!prev && Date.now() - Date.parse(ses.createdAt) > FRESH_SESSION_MS) {
      setBoundedMap(
        this.sessions,
        ses.id,
        { engagementId: ses.engagementId, status: ses.status, connectionWarning: Boolean(ses.connectionWarning) },
        ActivityRecorder.MAX_SESSIONS,
      );
      return [];
    }
    const warning = Boolean(ses.connectionWarning);
    setBoundedMap(
      this.sessions,
      ses.id,
      { engagementId: ses.engagementId, status: ses.status, connectionWarning: warning },
      ActivityRecorder.MAX_SESSIONS,
    );
    const base = {
      engagementId: ses.engagementId,
      actor: ses.title,
      actorKind: "session" as const,
      sessionId: ses.id,
      machineId: ses.machineId,
      targetId: ses.id,
      targetKind: "session" as const,
    };
    const machine = this.machineName(ses.machineId);
    const out: ActivityInput[] = [];

    if (!prev) {
      out.push({
        ...base,
        type: "session.started",
        summary: `Started ${ses.role} session "${ses.title}" (${ses.provider}) on ${machine}.`,
        detail: { role: ses.role, provider: ses.provider, parentSessionId: ses.parentSessionId },
      });
      return out;
    }

    if (prev.status !== ses.status) {
      if (ses.status === "error") {
        out.push({
          ...base,
          type: "session.error",
          summary: `"${ses.title}" failed${ses.statusDetail ? `: ${clip(ses.statusDetail, 140)}` : "."}`,
          detail: { errorCategory: ses.errorCategory, statusDetail: ses.statusDetail },
        });
      } else if (NOTABLE_SESSION_STATUS.has(ses.status)) {
        out.push({
          ...base,
          type: "session.status",
          summary:
            ses.status === "blocked"
              ? `"${ses.title}" is blocked waiting for an operator decision.`
              : `"${ses.title}" stopped.`,
          detail: { from: prev.status, to: ses.status },
        });
      } else if (INACTIVE_SESSION_STATUS.has(prev.status) && !INACTIVE_SESSION_STATUS.has(ses.status)) {
        out.push({
          ...base,
          type: "session.status",
          summary: `"${ses.title}" resumed.`,
          detail: { from: prev.status, to: ses.status },
        });
      }
    }

    // A warning cleared because the session stopped or failed is not a reconnection.
    const clearedByShutdown = !warning && INACTIVE_SESSION_STATUS.has(ses.status);
    if (prev.connectionWarning !== warning && !clearedByShutdown) {
      out.push({
        ...base,
        type: "session.connection",
        actor: "Riftor",
        actorKind: "system",
        summary: warning
          ? `Lost connection to ${machine}; "${ses.title}" may be stale until it reconnects.`
          : `${machine} reconnected; "${ses.title}" is live again.`,
        detail: warning ? { connectionWarning: ses.connectionWarning } : undefined,
      });
    }
    return out;
  }

  private onOrchestration(ev: OrchestrationEvent): ActivityInput[] {
    const from = this.sessionActor(ev.fromSessionId);
    const to = ev.toSessionId ? this.stores.getSession(ev.toSessionId) : null;
    const verb = ORCHESTRATION_VERB[ev.kind] ?? ev.kind;
    const target = to ? `"${to.title}"` : "";
    const label = clip(ev.label, 120);
    return [
      {
        engagementId: ev.engagementId,
        type: "orchestration",
        actor: from?.actor ?? "Operator",
        actorKind: ev.kind === "reparent" ? "operator" : "session",
        sessionId: ev.fromSessionId,
        machineId: from?.machineId,
        targetId: ev.toSessionId ?? ev.fromSessionId,
        targetKind: "session",
        summary: `${from?.actor ?? "Operator"} ${verb}${target ? ` ${target}` : ""}${label ? `: ${label}` : "."}`,
        detail: { kind: ev.kind, toSessionId: ev.toSessionId, excerpt: clip(ev.detail, 400) },
      },
    ];
  }

  private onApprovalCreated(apr: ApprovalRequest): ActivityInput[] {
    const from = this.sessionActor(apr.sessionId);
    return [
      {
        engagementId: apr.engagementId,
        type: "approval.requested",
        actor: from?.actor ?? "Agent",
        actorKind: "session",
        sessionId: apr.sessionId,
        machineId: apr.machineId,
        targetId: apr.id,
        targetKind: "approval",
        summary: `Approval requested: ${clip(apr.title, 140)}`,
        detail: { kind: apr.kind, message: clip(apr.message, 400) },
      },
    ];
  }

  private onApprovalResolved(apr: ApprovalRequest): ActivityInput[] {
    if (apr.status === "pending") return [];
    return [
      {
        engagementId: apr.engagementId,
        type: "approval.resolved",
        actor: apr.status === "expired" ? "Riftor" : (apr.resolvedBy ?? "Operator"),
        actorKind: apr.status === "expired" ? "system" : "operator",
        sessionId: apr.sessionId,
        machineId: apr.machineId,
        targetId: apr.id,
        targetKind: "approval",
        summary: `Approval ${apr.status}: ${clip(apr.title, 140)}${apr.decisionNote ? ` (${clip(apr.decisionNote, 100)})` : ""}`,
        detail: { kind: apr.kind, status: apr.status, decisionNote: apr.decisionNote },
      },
    ];
  }

  private onFinding(f: Finding): ActivityInput[] {
    const prev = this.findings.get(f.id);
    setBoundedMap(
      this.findings,
      f.id,
      { engagementId: f.engagementId, reviewState: f.reviewState, status: f.status },
      ActivityRecorder.MAX_FINDINGS,
    );
    // First sighting of a finding that has already been edited: we can't know what changed.
    if (!prev && f.createdAt !== f.updatedAt) return [];
    const creator = this.sessionActor(f.createdBySessionId);
    const base = { engagementId: f.engagementId, targetId: f.id, targetKind: "finding" as const };
    const ref = `#${f.number} "${clip(f.title, 100)}"`;

    if (!prev) {
      return [
        {
          ...base,
          type: "finding.created",
          actor: creator?.actor ?? f.reviewedBy ?? "Operator",
          actorKind: creator ? "session" : "operator",
          sessionId: f.createdBySessionId,
          machineId: creator?.machineId,
          summary: `New ${f.severity} finding ${ref}${f.reviewState ? `, ${REVIEW_LABEL[f.reviewState]}` : ""}.`,
          detail: { severity: f.severity, reviewState: f.reviewState, endpoint: f.endpoint },
        },
      ];
    }

    const out: ActivityInput[] = [];
    if (f.reviewState && prev.reviewState !== f.reviewState) {
      out.push({
        ...base,
        type: "finding.reviewed",
        actor: f.reviewedBy ?? "Operator",
        actorKind: "operator",
        summary: `Finding ${ref} marked ${REVIEW_LABEL[f.reviewState]}${f.reviewRationale ? `: ${clip(f.reviewRationale, 140)}` : "."}`,
        detail: { from: prev.reviewState, to: f.reviewState, rationale: f.reviewRationale },
      });
    }
    if (prev.status !== f.status) {
      out.push({
        ...base,
        type: "finding.status",
        actor: "Operator",
        actorKind: "operator",
        summary: `Finding ${ref} status changed from ${prev.status} to ${f.status}.`,
        detail: { from: prev.status, to: f.status },
      });
    }
    return out;
  }

  private onFindingDeleted(event: Extract<ServerWsEvent, { type: "finding.deleted" }>): ActivityInput[] {
    const finding = event.finding;
    this.findings.delete(event.findingId);
    const actorSession = this.sessionActor(event.sessionId);
    return [
      {
        engagementId: event.engagementId,
        type: "finding.deleted",
        actor: event.actor ?? actorSession?.actor ?? "Operator",
        actorKind: event.actorKind ?? (event.sessionId ? "session" : "operator"),
        sessionId: event.sessionId,
        machineId: actorSession?.machineId,
        targetId: event.findingId,
        targetKind: "finding",
        summary: finding
          ? `Finding #${finding.number} "${clip(finding.title, 100)}" deleted.`
          : "A finding was deleted.",
        detail: finding
          ? {
              number: finding.number,
              title: clip(finding.title, 100),
              severity: finding.severity,
              reviewState: finding.reviewState,
              createdBySessionId: finding.createdBySessionId,
            }
          : { findingId: event.findingId },
      },
    ];
  }

  private onEvidence(ev: EvidenceSummary): ActivityInput[] {
    const from = this.sessionActor(ev.createdBySessionId);
    return [
      {
        engagementId: ev.engagementId,
        type: "evidence.captured",
        actor: from?.actor ?? (ev.source === "caido" ? "Caido" : "Operator"),
        actorKind: from ? "session" : "operator",
        sessionId: ev.createdBySessionId,
        machineId: ev.machineId ?? from?.machineId,
        targetId: ev.findingId ?? ev.id,
        targetKind: ev.findingId ? "finding" : "evidence",
        summary: `Captured ${ev.kind.replace(/_/g, " ")} evidence: ${clip(ev.title, 120)}`,
        detail: { evidenceId: ev.id, kind: ev.kind, source: ev.source, findingId: ev.findingId, sha256: ev.sha256 },
      },
    ];
  }
}
