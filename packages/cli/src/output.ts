import type {
  AccessTokenRecord,
  AgentSession,
  ApprovalRequest,
  Engagement,
  Machine,
  NodeJoinTokenRecord,
} from "@riftor/contracts";

/** The subset of `GET /api/state` the CLI summarises. */
export interface StateSnapshot {
  engagements: Engagement[];
  machines: Machine[];
  sessions: AgentSession[];
  approvals: ApprovalRequest[];
}

export interface StatusSummary {
  url: string;
  engagements: number;
  machines: { total: number; online: number };
  sessions: { total: number; working: number; blocked: number };
  approvals: { pending: number };
}

/** Stable shape for `riftor status --json` (counts only, never full entities). */
export function summarizeStatus(url: string, state: StateSnapshot): StatusSummary {
  return {
    url,
    engagements: state.engagements.length,
    machines: {
      total: state.machines.length,
      online: state.machines.filter((m) => m.status === "online").length,
    },
    sessions: {
      total: state.sessions.length,
      working: state.sessions.filter((s) => s.status === "working").length,
      blocked: state.sessions.filter((s) => s.status === "blocked").length,
    },
    approvals: {
      pending: state.approvals.filter((a) => a.status === "pending").length,
    },
  };
}

/** Wraps a list in a predictable `{ <key>: [...] }` envelope for `--json`. */
export function jsonList<K extends string, T>(key: K, items: readonly T[]): { [P in K]: T[] } {
  return { [key]: [...items] } as { [P in K]: T[] };
}

export function formatSessionLine(s: AgentSession): string {
  const title = s.title || s.summary || "(untitled)";
  return `${s.id}  [${s.status}]  ${s.provider}/${s.role}  eng=${s.engagementId}  machine=${s.machineId}  ${title}  updated=${s.updatedAt}`;
}

export function formatApprovalLine(a: ApprovalRequest): string {
  return `${a.id}  [${a.kind}]  session=${a.sessionId}  ${a.title}: ${a.message}`;
}

export function formatEngagementLine(e: Engagement): string {
  return `${e.id}  ${e.name}  [${e.scope.target}]  (${e.scope.mode} / ${e.noiseProfile})`;
}

export function formatMachineLine(m: Machine): string {
  const kali = m.capabilities.isKali ? " [Kali]" : "";
  return `${m.id}  ${m.name}${kali}  kind=${m.kind}  status=${m.status}  tools=${m.capabilities.tools.length}`;
}

function tokenStatus(t: { revokedAt?: string; expiresAt?: string }): string {
  return t.revokedAt ? "REVOKED" : t.expiresAt ? `exp=${t.expiresAt}` : "active";
}

export function formatShareTokenLine(t: AccessTokenRecord): string {
  return `${t.id}  ${t.tokenPrefix}…  [${t.role}]  ${t.label}  eng=${t.engagementId || "*"}  ${tokenStatus(t)}`;
}

export function formatNodeTokenLine(t: NodeJoinTokenRecord): string {
  return `${t.id}  ${t.tokenPrefix}…  ${t.label}  machine=${t.machineId || "pending"}  ${tokenStatus(t)}`;
}
