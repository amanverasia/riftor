import {
  type AgentSession,
  type ApprovalRequest,
  type ExplorationNode,
  type Finding,
  isOrchestratorRole,
  type Machine,
  type SessionStatus,
  severityRank,
} from "@riftor/contracts";
import type { TuiModel } from "./model.ts";
import { oneLine } from "./text.ts";

/** How something should look: the TUI maps these to the terminal's own colours. */
export type Tone = "text" | "ok" | "warn" | "bad" | "info" | "accent" | "dim";

/** One thing that needs a person, most urgent first. Mirrors the web app's attention queue. */
export interface AttentionItem {
  id: string;
  kind: "integrity" | "gate" | "error" | "auth" | "blocked" | "node" | "review" | "budget";
  priority: number;
  tone: Tone;
  glyph: string;
  title: string;
  /** The session, machine or source it comes from. */
  from: string;
  at?: string;
  approvalId?: string;
  sessionId?: string;
  machineId?: string;
  findingId?: string;
}

/** Sessions that still run, as opposed to stopped, settled and archived ones. */
export const LIVE_STATUSES: ReadonlySet<SessionStatus> = new Set(["starting", "working", "idle", "blocked", "error"]);

export function engagementSessions(model: TuiModel): AgentSession[] {
  return model.sessions.filter((s) => s.engagementId === model.engagementId);
}

export function pendingApprovals(model: TuiModel): ApprovalRequest[] {
  return model.approvals.filter((a) => a.engagementId === model.engagementId && a.status === "pending");
}

export function sessionApproval(model: TuiModel, sessionId: string): ApprovalRequest | undefined {
  return model.approvals.find((a) => a.sessionId === sessionId && a.status === "pending");
}

export function machineName(model: TuiModel, machineId: string): string {
  return model.machines.find((m) => m.id === machineId)?.name ?? machineId;
}

export function spend(model: TuiModel): { spent: number; budget?: number } {
  const spent = engagementSessions(model).reduce((sum, s) => sum + (s.costUsd || 0), 0);
  const budget = model.engagement?.budgetUsd;
  return budget && budget > 0 ? { spent, budget } : { spent };
}

function timeMs(iso: string | undefined): number {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/** Everything that waits for a person, in the order of the web app's attention queue. */
export function attentionItems(model: TuiModel): AttentionItem[] {
  const items: AttentionItem[] = [];
  const sessions = engagementSessions(model);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const machines = new Map(model.machines.map((m) => [m.id, m]));
  const title = (sessionId: string) => byId.get(sessionId)?.title ?? sessionId;

  if (model.snapshot?.evidenceChain.valid === false) {
    items.push({
      id: "integrity",
      kind: "integrity",
      priority: 0,
      tone: "bad",
      glyph: "✕",
      title: "Stored evidence failed its SHA-256 chain check",
      from: model.snapshot.evidenceChain.brokenAtId ?? "evidence",
    });
  }

  for (const approval of pendingApprovals(model)) {
    items.push({
      id: `approval:${approval.id}`,
      kind: "gate",
      priority: 1,
      tone: "warn",
      glyph: "◆",
      title: approval.title,
      from: title(approval.sessionId),
      at: approval.createdAt,
      approvalId: approval.id,
      sessionId: approval.sessionId,
    });
  }

  for (const session of sessions) {
    if (session.status !== "error" && session.status !== "blocked") continue;
    const where = machines.get(session.machineId)?.name;
    const detail = session.statusDetail?.trim();
    if (session.status === "error") {
      const auth = session.errorCategory === "provider_auth";
      items.push({
        id: `session:${session.id}`,
        kind: auth ? "auth" : "error",
        priority: 2,
        tone: "bad",
        glyph: "!",
        title: detail || (auth ? "Provider authentication failed" : "Session error"),
        from: where ? `${session.title} @${where}` : session.title,
        at: session.updatedAt,
        sessionId: session.id,
      });
    } else {
      const offline = session.errorCategory === "machine_offline";
      items.push({
        id: `session:${session.id}`,
        kind: offline ? "node" : "blocked",
        priority: 3,
        tone: "warn",
        glyph: "■",
        title: detail || (offline ? "Remote node offline past the reconnect window" : "Waiting for input or approval"),
        from: session.title,
        at: session.updatedAt,
        sessionId: session.id,
        machineId: session.machineId,
      });
    }
  }

  const reported = new Set<string>();
  for (const machine of model.machines) {
    if (machine.status !== "offline" && machine.status !== "degraded") continue;
    const affected = sessions.filter((s) => s.machineId === machine.id && LIVE_STATUSES.has(s.status));
    if (affected.length === 0) continue;
    reported.add(machine.id);
    items.push({
      id: `machine:${machine.id}`,
      kind: "node",
      priority: 4,
      tone: machine.status === "offline" ? "bad" : "warn",
      glyph: "▲",
      title: `${machine.name} is ${machine.status} · ${affected.length} active session${affected.length === 1 ? "" : "s"} affected`,
      from: affected.map((s) => s.title).join(", "),
      at: machine.updatedAt,
      machineId: machine.id,
    });
  }
  const waiting = new Map<string, AgentSession[]>();
  for (const session of sessions) {
    if (session.connectionWarning !== "machine_offline" || reported.has(session.machineId)) continue;
    if (!LIVE_STATUSES.has(session.status) || session.errorCategory === "machine_offline") continue;
    waiting.set(session.machineId, [...(waiting.get(session.machineId) ?? []), session]);
  }
  for (const [machineId, affected] of waiting) {
    items.push({
      id: `machine:${machineId}`,
      kind: "node",
      priority: 4,
      tone: "bad",
      glyph: "▲",
      title: `${machines.get(machineId)?.name ?? machineId} disconnected · waiting for it to reconnect`,
      from: affected.map((s) => s.title).join(", "),
      at: affected.reduce((latest, s) => (s.updatedAt > latest ? s.updatedAt : latest), ""),
      machineId,
    });
  }

  for (const finding of model.snapshot?.findings ?? []) {
    if ((finding.reviewState ?? "needs_review") !== "needs_review") continue;
    items.push({
      id: `finding:${finding.id}`,
      kind: "review",
      priority: 5,
      tone: "accent",
      glyph: "★",
      title: `#${finding.number} ${finding.title} · ${finding.severity}`,
      from: finding.createdBySessionId ? title(finding.createdBySessionId) : "manual",
      at: finding.updatedAt || finding.createdAt,
      findingId: finding.id,
    });
  }

  const { spent, budget } = spend(model);
  if (budget !== undefined && spent >= budget * 0.8) {
    const over = spent >= budget;
    items.push({
      id: "budget",
      kind: "budget",
      priority: over ? 25 : 55,
      tone: over ? "bad" : "warn",
      glyph: "$",
      title: `Engagement spend ${over ? "exceeded" : "nearing"} budget ($${spent.toFixed(2)} / $${budget.toFixed(2)})`,
      from: "",
    });
  }

  return items.sort((a, b) => a.priority - b.priority || timeMs(a.at) - timeMs(b.at));
}

export interface TreeRow<T> {
  item: T;
  depth: number;
  /** Box-drawing in front of the item, for example `│  ├─ `. */
  prefix: string;
}

function tree<T extends { id: string }>(roots: T[], children: (item: T) => T[], maxDepth: number): TreeRow<T>[] {
  const rows: TreeRow<T>[] = [];
  const seen = new Set<string>();
  const walk = (item: T, depth: number, lead: string, last: boolean) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    rows.push({ item, depth, prefix: depth === 0 ? "" : `${lead}${last ? "└─ " : "├─ "}` });
    const kids = depth < maxDepth ? children(item) : [];
    kids.forEach((kid, i) => walk(kid, depth + 1, depth === 0 ? "" : `${lead}${last ? "   " : "│  "}`, i === kids.length - 1));
  };
  for (const root of roots) walk(root, 0, "", true);
  return rows;
}

/**
 * The engagement's sessions as a tree: orchestrators with their subagents, then the rest.
 * Archived sessions are left out.
 */
export function agentRows(model: TuiModel): TreeRow<AgentSession>[] {
  const sessions = engagementSessions(model).filter((s) => s.status !== "archived");
  const visible = new Set(sessions.map((s) => s.id));
  const byParent = new Map<string, AgentSession[]>();
  for (const s of sessions) {
    if (!s.parentSessionId || !visible.has(s.parentSessionId)) continue;
    byParent.set(s.parentSessionId, [...(byParent.get(s.parentSessionId) ?? []), s]);
  }
  const oldestFirst = (a: AgentSession, b: AgentSession) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  const roots = sessions
    .filter((s) => !s.parentSessionId || !visible.has(s.parentSessionId))
    .sort((a, b) => {
      const lead = (s: AgentSession) => (isOrchestratorRole(s.role) || byParent.has(s.id) ? 0 : 1);
      return lead(a) - lead(b) || oldestFirst(a, b);
    });
  return tree(roots, (s) => (byParent.get(s.id) ?? []).sort(oldestFirst), 3);
}

/** The goal being worked on: one in progress, else the newest. */
export function currentGoal(model: TuiModel): ExplorationNode | undefined {
  const goals = (model.snapshot?.exploration ?? []).filter((n) => n.kind === "goal");
  const newest = (a: ExplorationNode, b: ExplorationNode) => b.updatedAt.localeCompare(a.updatedAt);
  return goals.filter((g) => g.status === "in_progress").sort(newest)[0] ?? goals.sort(newest)[0];
}

/** The current goal and what hangs below it: intents, facts, findings and hints. */
export function goalRows(model: TuiModel): TreeRow<ExplorationNode>[] {
  const goal = currentGoal(model);
  if (!goal) return [];
  const nodes = model.snapshot?.exploration ?? [];
  const byParent = new Map<string, ExplorationNode[]>();
  for (const node of nodes) {
    if (node.parentId) byParent.set(node.parentId, [...(byParent.get(node.parentId) ?? []), node]);
  }
  return tree(
    [goal],
    (n) => (byParent.get(n.id) ?? []).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    4,
  );
}

export function findingCounts(findings: Finding[]): { bySeverity: Record<string, number>; byReview: Record<string, number> } {
  const bySeverity: Record<string, number> = {};
  const byReview: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    const review = f.reviewState ?? "needs_review";
    byReview[review] = (byReview[review] ?? 0) + 1;
  }
  return { bySeverity, byReview };
}

export function sortedFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.number - b.number);
}

export function coverage(model: TuiModel): { tested: number; assets: number; checked: number; checks: number } {
  const snap = model.snapshot;
  return {
    tested: snap?.assets.filter((a) => a.coverageStatus === "tested").length ?? 0,
    assets: snap?.assets.length ?? 0,
    checked: snap?.methodology.filter((m) => m.checked).length ?? 0,
    checks: snap?.methodology.length ?? 0,
  };
}

/** `local`, `node`, or `ssh`, as the fleet lists them. */
export function machineKind(machine: Machine): string {
  return machine.kind === "remote_daemon" ? "node" : machine.kind;
}

/** Which agent runtimes a machine has, and whether their sign-in expired. */
export function machineRuntimes(machine: Machine): Array<{ name: string; tone: Tone }> {
  const runtimes: Array<{ name: string; tone: Tone }> = [];
  for (const provider of ["omp", "pi"] as const) {
    if (!machine.capabilities.providers[provider]) continue;
    const expired = machine.capabilities.providerAuthStatus?.[provider]?.expired;
    runtimes.push(expired ? { name: `${provider} expired`, tone: "warn" } : { name: provider, tone: "ok" });
  }
  return runtimes;
}

export interface ApprovalKey {
  key: "a" | "h" | "d";
  /** What the key does. */
  label: string;
  /** The same in a few words, for narrow places. */
  short: string;
}

function approvalKey(key: ApprovalKey["key"], label: string, short = label): ApprovalKey {
  return { key, label, short };
}

/** The keys that answer an approval, with what they do. Viewers get none. */
export function approvalKeys(model: TuiModel, approval: ApprovalRequest): ApprovalKey[] {
  if (!model.canWrite) return [];
  const host = typeof approval.details.host === "string" ? oneLine(approval.details.host) : "";
  switch (approval.kind) {
    case "agent_select":
      return [approvalKey("a", "choose an answer"), approvalKey("d", "cancel")];
    case "agent_input":
      return [approvalKey("a", "type an answer"), approvalKey("d", "cancel")];
    case "browser_install":
      // Installing the browser affects the whole install, so it needs an unscoped token.
      return model.principal?.engagementId
        ? [approvalKey("d", "deny")]
        : [approvalKey("a", "approve and install", "install"), approvalKey("d", "deny")];
    case "out_of_scope":
      return host
        ? [approvalKey("a", "allow once"), approvalKey("h", `allow ${host} for the engagement`, "allow host"), approvalKey("d", "deny")]
        : [approvalKey("a", "allow once"), approvalKey("d", "deny")];
    default:
      return [approvalKey("a", "allow once"), approvalKey("d", "deny")];
  }
}

export function sessionTone(session: AgentSession): Tone {
  if (session.connectionWarning === "machine_offline") return "bad";
  switch (session.status) {
    case "working":
    case "starting":
      return "ok";
    case "blocked":
      return "warn";
    case "error":
      return "bad";
    default:
      return "dim";
  }
}

/** The status word for a session, with a dropped node first. */
export function sessionStatus(session: AgentSession): string {
  return session.connectionWarning === "machine_offline" ? "node offline" : session.status;
}

export function sessionGlyph(session: AgentSession): string {
  switch (session.status) {
    case "working":
    case "starting":
      return "▶";
    case "blocked":
      return "■";
    case "error":
      return "!";
    case "settled":
      return "✓";
    case "stopped":
    case "archived":
      return "·";
    default:
      return "○";
  }
}

export function relativeTime(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** Local `HH:MM`. */
export function clockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
