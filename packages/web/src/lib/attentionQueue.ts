import type {
  AgentSession,
  ApprovalRequest,
  AssetCoverageStatus,
  Finding,
  Machine,
  MachineStatus,
  SessionStatus,
} from "@riftor/contracts";

export type NavTab =
  | "dashboard"
  | "ops"
  | "browser"
  | "scope"
  | "findings"
  | "methodology"
  | "machines"
  | "tailscale"
  | "settings"
  | "activity";

export interface FindingsFilter {
  reviewState?: string | undefined;
  severity?: string | undefined;
  status?: string | undefined;
  q?: string | undefined;
  /** Use `severity` verbatim (URL restore) instead of widening "high" to critical+high. */
  exactSeverity?: boolean | undefined;
}

export type NavIntent =
  | { tab: "dashboard" }
  | { tab: "ops"; sessionId?: string; filter?: "all" | "attention" | "working" }
  | { tab: "browser"; contextId?: string }
  | { tab: "scope"; assetFilter?: "all" | AssetCoverageStatus }
  | { tab: "findings"; findingId?: string; filter?: FindingsFilter | undefined }
  | { tab: "activity"; query?: string; type?: string }
  | { tab: "methodology"; onlyRemaining?: boolean }
  | { tab: "machines"; highlightMachineId?: string }
  | { tab: "tailscale" }
  | { tab: "settings" };

export type AttentionKind =
  | "evidence_integrity"
  | "pending_approval"
  | "session_error"
  | "session_blocked"
  | "machine_offline"
  | "budget_alert"
  | "finding_needs_review";

export type AttentionSeverity = "critical" | "warning" | "info";

export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  priority: number;
  severity: AttentionSeverity;
  badgeLabel: string;
  title: string;
  reason: string;
  timestamp?: string | undefined;
  actionLabel: string;
  target:
    | { kind: "approval"; approvalId: string }
    | { kind: "navigate"; intent: NavIntent };
}

export interface BuildAttentionQueueInput {
  engagementId: string;
  approvals: ApprovalRequest[];
  sessions: AgentSession[];
  machines: Machine[];
  findings: Finding[];
  /** null while the evidence-chain check is pending or unavailable. */
  chainValid: boolean | null;
  brokenAtId?: string | null | undefined;
  readOnly?: boolean | undefined;
  budgetUsd?: number | undefined;
}

const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  starting: "Starting",
  idle: "Idle",
  working: "Working",
  blocked: "Blocked",
  stopped: "Stopped",
  settled: "Settled",
  archived: "Archived",
  error: "Error",
};

const MACHINE_STATUS_LABELS: Record<MachineStatus, string> = {
  online: "Online",
  offline: "Offline",
  degraded: "Degraded",
  unknown: "Unknown",
};

/**
 * Safely read optional `reviewState` without mutating `@riftor/contracts`,
 * allowing Mission Control to surface findings awaiting review as soon as #12 lands.
 */
export function getFindingReviewState(finding: Finding): string | undefined {
  const candidate = (finding as Finding & { reviewState?: unknown }).reviewState;
  return typeof candidate === "string" ? candidate : undefined;
}

/**
 * Format an ISO timestamp into a short relative elapsed string.
 */
export function formatElapsed(iso: string | undefined, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  const diffMs = nowMs - parsed;
  if (diffMs < 60_000) return "just now";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`;
  return `${Math.floor(diffMs / 86_400_000)}d ago`;
}

/**
 * Plain-language label for an agent session lifecycle status.
 */
export function formatSessionStatusLabel(status: SessionStatus): string {
  return SESSION_STATUS_LABELS[status] ?? status;
}

/**
 * Plain-language label for an execution machine status.
 */
export function formatMachineStatusLabel(status: MachineStatus): string {
  return MACHINE_STATUS_LABELS[status] ?? status;
}

/**
 * Partition an engagement's sessions assigned to a machine into live, attention, and active buckets.
 */
export function getMachineAffectedSessions(
  machineId: string,
  engagementSessions: AgentSession[],
): {
  live: AgentSession[];
  attention: AgentSession[];
  active: AgentSession[];
} {
  const onMachine = engagementSessions.filter((s) => s.machineId === machineId);
  const live = onMachine.filter(
    (s) => s.status !== "settled" && s.status !== "archived" && s.status !== "stopped",
  );
  const attention = live.filter(
    (s) =>
      s.status === "blocked" ||
      s.status === "error" ||
      s.connectionWarning === "machine_offline",
  );
  const active = live.filter(
    (s) => s.status === "starting" || s.status === "working" || s.status === "idle",
  );
  return { live, attention, active };
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * Build the prioritized, engagement-scoped Mission Control attention queue.
 */
export function buildAttentionQueue({
  engagementId,
  approvals,
  sessions,
  machines,
  findings,
  chainValid,
  brokenAtId,
  readOnly = false,
  budgetUsd,
}: BuildAttentionQueueInput): AttentionItem[] {
  const items: AttentionItem[] = [];
  const engSessions = sessions.filter((s) => s.engagementId === engagementId);
  const sessionById = new Map(engSessions.map((s) => [s.id, s]));
  const machineById = new Map(machines.map((m) => [m.id, m]));

  if (chainValid === false) {
    items.push({
      id: `integrity:${engagementId}`,
      kind: "evidence_integrity",
      priority: 0,
      severity: "critical",
      badgeLabel: "Integrity Alert",
      title: "Stored evidence SHA-256 chain verification failed",
      reason: brokenAtId
        ? `Stored record ${brokenAtId} failed hash verification in Riftor's database.`
        : "One or more stored evidence records failed SHA-256 verification.",
      actionLabel: "Inspect Findings",
      target: { kind: "navigate", intent: { tab: "findings" } },
    });
  }

  for (const approval of approvals) {
    if (approval.engagementId !== engagementId || approval.status !== "pending") continue;
    const sesTitle = sessionById.get(approval.sessionId)?.title ?? approval.sessionId;
    items.push({
      id: `approval:${approval.id}`,
      kind: "pending_approval",
      priority: 1,
      severity: "warning",
      badgeLabel: "Approval Needed",
      title: approval.title,
      reason: `${approval.kind.replaceAll("_", " ")} · ${sesTitle}`,
      timestamp: approval.createdAt,
      actionLabel: readOnly ? "Inspect Gate" : "Review Gate",
      target: { kind: "approval", approvalId: approval.id },
    });
  }

  for (const session of engSessions) {
    if (session.status !== "error" && session.status !== "blocked") continue;
    const isError = session.status === "error";
    const machineName = machineById.get(session.machineId)?.name;

    if (isError && session.errorCategory === "provider_auth") {
      const detail = session.statusDetail?.trim();
      const baseReason = detail
        ? `${detail} — Open session to switch model or refresh credentials.`
        : "Provider authentication failed — open session to switch model or refresh credentials.";
      items.push({
        id: `session:${session.id}`,
        kind: "session_error",
        priority: 2,
        severity: "critical",
        badgeLabel: "Auth Error",
        title: session.title,
        reason: machineName ? `${baseReason} · ${machineName}` : baseReason,
        timestamp: session.updatedAt,
        actionLabel: readOnly ? "Open Session" : "Switch Model",
        target: { kind: "navigate", intent: { tab: "ops", sessionId: session.id } },
      });
      continue;
    }

    if (!isError && session.errorCategory === "machine_offline") {
      const detail =
        session.statusDetail?.trim() ||
        "Remote node offline past reconnect window — check Node Fleet to reconnect.";
      items.push({
        id: `session:${session.id}`,
        kind: "session_blocked",
        priority: 3,
        severity: "warning",
        badgeLabel: "Node Offline",
        title: session.title,
        reason: machineName ? `${detail} · ${machineName}` : detail,
        timestamp: session.updatedAt,
        actionLabel: "Open Fleet",
        target: {
          kind: "navigate",
          intent: { tab: "machines", highlightMachineId: session.machineId },
        },
      });
      continue;
    }

    const detail =
      session.statusDetail?.trim() ||
      (isError
        ? "Session encountered a runtime or provider error."
        : "Session is paused awaiting input or approval.");
    items.push({
      id: `session:${session.id}`,
      kind: isError ? "session_error" : "session_blocked",
      priority: isError ? 2 : 3,
      severity: isError ? "critical" : "warning",
      badgeLabel: isError ? "Session Error" : "Session Blocked",
      title: session.title,
      reason: machineName ? `${detail} · ${machineName}` : detail,
      timestamp: session.updatedAt,
      actionLabel: "Open Session",
      target: { kind: "navigate", intent: { tab: "ops", sessionId: session.id } },
    });
  }

  const emittedMachineIds = new Set<string>();
  for (const machine of machines) {
    if (machine.status !== "offline" && machine.status !== "degraded") continue;
    const affected = getMachineAffectedSessions(machine.id, engSessions);
    if (affected.live.length === 0) continue;
    emittedMachineIds.add(machine.id);
    const preview = affected.live
      .slice(0, 2)
      .map((s) => s.title)
      .join(", ");
    const overflow = affected.live.length > 2 ? ` +${affected.live.length - 2} more` : "";
    items.push({
      id: `machine:${machine.id}`,
      kind: "machine_offline",
      priority: 4,
      severity: "warning",
      badgeLabel: machine.status === "offline" ? "Node Offline" : "Node Degraded",
      title: `${machine.name} is ${machine.status}`,
      reason: `${affected.live.length} active session(s) affected: ${preview}${overflow}`,
      timestamp: machine.updatedAt,
      actionLabel: "Open Fleet",
      target: {
        kind: "navigate",
        intent: { tab: "machines", highlightMachineId: machine.id },
      },
    });
  }

  const warnByMachine = new Map<string, AgentSession[]>();
  for (const session of engSessions) {
    if (session.connectionWarning !== "machine_offline") continue;
    if (session.status === "settled" || session.status === "archived" || session.status === "stopped") continue;
    if (session.status === "blocked" && session.errorCategory === "machine_offline") continue;
    if (emittedMachineIds.has(session.machineId)) continue;
    const arr = warnByMachine.get(session.machineId) ?? [];
    arr.push(session);
    warnByMachine.set(session.machineId, arr);
  }

  for (const [mId, affectedSessions] of warnByMachine) {
    const machine = machineById.get(mId);
    const machineName = machine?.name ?? mId;
    const preview = affectedSessions
      .slice(0, 2)
      .map((s) => s.title)
      .join(", ");
    const overflow = affectedSessions.length > 2 ? ` +${affectedSessions.length - 2} more` : "";
    const latestTs = affectedSessions.reduce<string | undefined>((best, s) => {
      if (!best) return s.updatedAt;
      return parseTimestampMs(s.updatedAt) > parseTimestampMs(best) ? s.updatedAt : best;
    }, undefined);
    items.push({
      id: `machine:${mId}`,
      kind: "machine_offline",
      priority: 4,
      severity: "warning",
      badgeLabel: "Node Offline",
      title: `${machineName} disconnected`,
      reason: `${affectedSessions.length} active session(s) waiting for reconnect: ${preview}${overflow}`,
      timestamp: latestTs,
      actionLabel: "Open Fleet",
      target: {
        kind: "navigate",
        intent: { tab: "machines", highlightMachineId: mId },
      },
    });
  }

  for (const finding of findings) {
    if (finding.engagementId !== engagementId) continue;
    if (getFindingReviewState(finding) !== "needs_review") continue;
    items.push({
      id: `finding:${finding.id}`,
      kind: "finding_needs_review",
      priority: 5,
      severity: "info",
      badgeLabel: "Needs Review",
      title: `#${finding.number} ${finding.title}`,
      reason: `${finding.severity.toUpperCase()} severity · awaiting human review${
        finding.endpoint ? ` · ${finding.endpoint}` : ""
      }`,
      timestamp: finding.updatedAt || finding.createdAt,
      actionLabel: "Review Finding",
      target: {
        kind: "navigate",
        intent: {
          tab: "findings",
          findingId: finding.id,
          filter: { reviewState: "needs_review" },
        },
      },
    });
  }

  if (budgetUsd && budgetUsd > 0) {
    const totalSpend = engSessions.reduce((sum, s) => sum + (s.costUsd || 0), 0);
    if (totalSpend >= budgetUsd) {
      items.push({
        id: `budget:${engagementId}`,
        kind: "budget_alert",
        priority: 25,
        severity: "critical",
        badgeLabel: "Budget Exceeded",
        title: `Engagement spend exceeded budget ($${totalSpend.toFixed(2)} / $${budgetUsd.toFixed(2)})`,
        reason: "Cumulative session spend reached or exceeded the configured engagement budget.",
        actionLabel: "Inspect Active Sessions",
        target: { kind: "navigate", intent: { tab: "ops", filter: "working" } },
      });
    } else if (totalSpend >= budgetUsd * 0.8) {
      items.push({
        id: `budget:${engagementId}`,
        kind: "budget_alert",
        priority: 55,
        severity: "warning",
        badgeLabel: "Budget 80%+",
        title: `Engagement spend nearing budget ($${totalSpend.toFixed(2)} / $${budgetUsd.toFixed(2)})`,
        reason: "Cumulative session spend is at 80% or more of the configured engagement budget.",
        actionLabel: "Inspect Active Sessions",
        target: { kind: "navigate", intent: { tab: "ops", filter: "working" } },
      });
    }
  }

  return items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return parseTimestampMs(a.timestamp) - parseTimestampMs(b.timestamp);
  });
}
