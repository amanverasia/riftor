import type {
  AgentRole,
  AgentSession,
  Engagement,
  Machine,
  OrchestrationEvent,
  ProviderKind,
  SessionStatus,
} from "@riftor/contracts";
import type { LiveDeltaStore } from "../../lib/liveDeltas.ts";
import {
  Crown,
  FileText,
  FlaskConical,
  GitBranch,
  Radar,
  ShieldAlert,
  Terminal,
} from "lucide-react";

export interface OrchestrationMapProps {
  engagement: Engagement;
  machines: Machine[];
  sessions: AgentSession[];
  orchestrationEvents: OrchestrationEvent[];
  liveDeltas: LiveDeltaStore;
  readOnly?: boolean | undefined;
  onOpenSession: (sessionId: string) => void;
  onSessionCreated: (s: AgentSession) => void;
  onSessionUpdated: (s: AgentSession) => void;
}

export type OrchestratorLeadRole = "orchestrator" | "red_teamer" | "report_maker" | "planner";

export interface LaunchOrchestratorParams {
  role: OrchestratorLeadRole;
  title?: string | undefined;
  goal?: string | undefined;
  parentSessionId?: string | undefined;
  machineId?: string | undefined;
  provider?: ProviderKind | undefined;
  model?: string | undefined;
}

export interface MeasuredEdge {
  key: string;
  parentId: string;
  childId: string;
  dDown: string;
  dUp: string;
  px: number;
  py: number;
  cx: number;
  cy: number;
  mx: number;
  my: number;
}

export interface RoleVisualMeta {
  label: string;
  short: string;
  icon: typeof Crown;
  accentCss: string;
  badgeClass: string;
  topStripClass: string;
}

export const ROLE_META: Record<AgentRole, RoleVisualMeta> = {
  orchestrator: {
    label: "Campaign Director",
    short: "ORCHESTRATOR",
    icon: Crown,
    accentCss: "var(--accent)",
    badgeClass: "border-accent/35 bg-accent-surface text-accent-ink",
    topStripClass: "bg-accent",
  },
  red_teamer: {
    label: "Red Teamer",
    short: "RED TEAMER",
    icon: ShieldAlert,
    accentCss: "var(--danger)",
    badgeClass: "border-danger/35 bg-danger-surface text-danger",
    topStripClass: "bg-danger",
  },
  report_maker: {
    label: "Report Maker",
    short: "REPORT MAKER",
    icon: FileText,
    accentCss: "var(--info)",
    badgeClass: "border-info/35 bg-info-surface text-info",
    topStripClass: "bg-info",
  },
  planner: {
    label: "Planner",
    short: "PLANNER",
    icon: GitBranch,
    accentCss: "var(--accent)",
    badgeClass: "border-accent/30 bg-accent-surface text-accent-ink",
    topStripClass: "bg-accent/80",
  },
  operator: {
    label: "Operator",
    short: "OPERATOR",
    icon: Terminal,
    accentCss: "var(--accent)",
    badgeClass: "border-border-soft bg-canvas text-ink-2",
    topStripClass: "bg-ink-2",
  },
  recon: {
    label: "Recon Worker",
    short: "RECON",
    icon: Radar,
    accentCss: "var(--info)",
    badgeClass: "border-info/30 bg-info-surface text-info",
    topStripClass: "bg-info",
  },
  tester: {
    label: "Endpoint Tester",
    short: "TESTER",
    icon: FlaskConical,
    accentCss: "var(--warn)",
    badgeClass: "border-warn/30 bg-warn-surface text-warn",
    topStripClass: "bg-warn",
  },
  analyst: {
    label: "Analyst",
    short: "ANALYST",
    icon: FileText,
    accentCss: "var(--accent)",
    badgeClass: "border-accent/30 bg-accent-surface text-accent-ink",
    topStripClass: "bg-accent",
  },
};

export const STATUS_STYLE: Record<
  SessionStatus,
  { label: string; pill: string; dot: string }
> = {
  starting: {
    label: "starting",
    pill: "bg-info-surface text-info border-info/30",
    dot: "bg-info animate-pulse",
  },
  idle: {
    label: "idle",
    pill: "bg-surface-hover text-ink-2 border-border",
    dot: "bg-accent",
  },
  working: {
    label: "working",
    pill: "bg-accent-surface text-accent-ink border-accent/35",
    dot: "bg-warn animate-pulse",
  },
  blocked: {
    label: "approval",
    pill: "bg-warn-surface text-warn border-warn/40",
    dot: "bg-warn animate-ping",
  },
  stopped: {
    label: "stopped",
    pill: "bg-canvas text-ink-muted border-border-soft",
    dot: "bg-ink-muted/45",
  },
  settled: {
    label: "settled",
    pill: "bg-accent-surface text-accent-ink border-accent/35",
    dot: "bg-accent",
  },
  archived: {
    label: "archived",
    pill: "bg-canvas text-ink-muted border-border-soft",
    dot: "bg-ink-muted/35",
  },
  error: {
    label: "error",
    pill: "bg-danger-surface text-danger border-danger/35",
    dot: "bg-danger",
  },
};

export const ORCHESTRATOR_ROLE_CARDS = [
  {
    role: "red_teamer" as const,
    title: "Red Teamer",
    desc: "Spawns recon & tester subagents, chases active leads, captures verified PoCs.",
  },
  {
    role: "report_maker" as const,
    title: "Report Maker",
    desc: "Spawns analyst subagents to audit evidence chains, deduplicate & compile reports.",
  },
  {
    role: "orchestrator" as const,
    title: "Campaign Director",
    desc: "Top-level supervisor guiding multiple orchestrators (Red Teamer + Report Maker).",
  },
  {
    role: "planner" as const,
    title: "Autonomous Planner",
    desc: "Builds Exploration Graph intents and coordinates parallel workers toward a goal.",
  },
] as const;

export const ACTIVE_PULSE_WINDOW_MS = 6500;

export function rankSessionStatus(status: SessionStatus): number {
  if (status === "working" || status === "starting" || status === "blocked") return 0;
  if (status === "idle" || status === "error") return 1;
  if (status === "stopped") return 2;
  if (status === "settled") return 3;
  return 4;
}
