import type {
  AgentSession,
  Engagement,
  Machine,
  SessionMessage,
} from "@riftor/contracts";
import type { LiveDeltaStore } from "../../lib/liveDeltas.ts";

export interface OpsConsoleProps {
  engagement: Engagement;
  machines: Machine[];
  sessions: AgentSession[];
  activeSessionId: string | null;
  messages: SessionMessage[];
  messagesLoading?: boolean;
  messagesError?: string | null;
  onRetryMessages?: () => void;
  liveDeltas: LiveDeltaStore;
  readOnly?: boolean;
  initialSessionFilter?: "all" | "attention" | "working";
  onSelectSession: (id: string) => void;
  onSessionCreated: (s: AgentSession) => void;
  onSessionUpdated?: (s: AgentSession) => void;
  onOpenMachine?: (machineId: string) => void;
}

export type SessionFilter = "all" | "attention" | "working";

export type ScanType = "quick" | "baseline" | "full";

export const STATUS_DOT: Record<AgentSession["status"], string> = {
  starting: "bg-info animate-pulse",
  idle: "bg-accent",
  working: "bg-warn animate-pulse",
  blocked: "bg-warn animate-ping",
  stopped: "bg-ink-muted/40",
  settled: "bg-accent",
  archived: "bg-ink-muted/30",
  error: "bg-danger",
};

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function isLiveSession(session: AgentSession | null): boolean {
  return Boolean(
    session &&
      session.status !== "stopped" &&
      session.status !== "settled" &&
      session.status !== "archived",
  );
}

export function canResumeSession(session: AgentSession | null): boolean {
  return Boolean(
    session &&
      (session.status === "stopped" ||
        session.status === "error" ||
        session.status === "settled" ||
        session.status === "archived"),
  );
}

export function isAttentionSession(session: AgentSession): boolean {
  return (
    session.status === "blocked" ||
    session.status === "error" ||
    session.connectionWarning === "machine_offline"
  );
}

export function isWorkingSession(session: AgentSession): boolean {
  return session.status === "working" || session.status === "starting";
}
