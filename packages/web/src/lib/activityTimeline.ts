import type { ActivityEvent, ActivityType } from "@riftor/contracts";
import type { NavIntent } from "./attentionQueue.ts";

export const ACTIVITY_GROUPS: ReadonlyArray<{ id: string; label: string; types: ActivityType[] }> = [
  { id: "sessions", label: "Sessions", types: ["session.started", "session.status", "session.error", "session.connection"] },
  { id: "orchestration", label: "Delegation & guidance", types: ["orchestration"] },
  { id: "approvals", label: "Approvals", types: ["approval.requested", "approval.resolved"] },
  { id: "findings", label: "Findings & reviews", types: ["finding.created", "finding.reviewed", "finding.status", "finding.deleted"] },
  { id: "evidence", label: "Evidence", types: ["evidence.captured"] },
  { id: "engagement", label: "Engagement settings", types: ["engagement.created", "engagement.updated"] },
];

export function activityGroupTypes(groupId: string): ActivityType[] {
  return ACTIVITY_GROUPS.find((g) => g.id === groupId)?.types ?? [];
}

const TYPE_LABEL: Record<ActivityType, string> = {
  "engagement.created": "Engagement",
  "engagement.updated": "Settings",
  "session.started": "Session started",
  "session.status": "Session",
  "session.error": "Session error",
  "session.connection": "Connection",
  orchestration: "Orchestration",
  "approval.requested": "Approval requested",
  "approval.resolved": "Approval decided",
  "finding.created": "New finding",
  "finding.reviewed": "Review decision",
  "finding.status": "Finding status",
  "finding.deleted": "Finding deleted",
  "evidence.captured": "Evidence",
};

export function activityTypeLabel(type: ActivityType): string {
  return TYPE_LABEL[type] ?? type;
}

/** Client-side mirror of the server filter, used to decide whether a live event belongs in the current view. */
export function activityMatches(
  ev: ActivityEvent,
  filters: { query?: string; types?: ActivityType[]; sessionId?: string },
): boolean {
  if (filters.types && filters.types.length > 0 && !filters.types.includes(ev.type)) return false;
  if (filters.sessionId && ev.sessionId !== filters.sessionId) return false;
  const q = filters.query?.trim().toLowerCase();
  if (q) {
    const haystack = `${ev.summary}\n${ev.actor}\n${ev.detail ? JSON.stringify(ev.detail) : ""}`.toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

export type ActivityLink =
  | { kind: "nav"; label: string; intent: NavIntent }
  | { kind: "approval"; label: string; approvalId: string };

/** Where a timeline entry deep-links: the session in Ops Console, the finding, or the approval drawer. */
export function linkForActivity(ev: ActivityEvent): ActivityLink | null {
  if (!ev.targetId || ev.type === "finding.deleted") return null;
  switch (ev.targetKind) {
    case "session":
      return { kind: "nav", label: "Open session", intent: { tab: "ops", sessionId: ev.targetId } };
    case "finding":
      return { kind: "nav", label: "Open finding", intent: { tab: "findings", findingId: ev.targetId } };
    case "approval":
      return { kind: "approval", label: "Open approval", approvalId: ev.targetId };
    case "engagement":
      return { kind: "nav", label: "Open dashboard", intent: { tab: "dashboard" } };
    default:
      return null;
  }
}

export function formatActivityTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatActivityDay(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}
