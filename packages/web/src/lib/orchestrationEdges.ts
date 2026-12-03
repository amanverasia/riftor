import type {
  AgentSession,
  OrchestrationEvent,
  OrchestrationEventKind,
} from "@riftor/contracts";

export interface OrchestrationEventVisual {
  text: string;
  direction: "up" | "down" | "static";
  color: string;
  pillClass: string;
}

/**
 * Distinguishes manual hierarchy reparenting/assignment from active task delegation,
 * including legacy `"delegate"` records emitted with label `"Assigned to orchestrator"`.
 */
export function isReparentEvent(kind: OrchestrationEventKind, label?: string): boolean {
  return kind === "reparent" || (kind === "delegate" && label === "Assigned to orchestrator");
}

const LINKED_VISUAL: OrchestrationEventVisual = {
  text: "Linked",
  direction: "static",
  color: "var(--ink-muted)",
  pillClass: "border-border bg-canvas text-ink-muted shadow-sm",
};

/**
 * Maps an orchestration event to its display badge text, flow direction, and theme tokens.
 */
export function getOrchestrationEventVisual(
  kind: OrchestrationEventKind,
  label?: string,
): OrchestrationEventVisual {
  if (isReparentEvent(kind, label)) {
    return LINKED_VISUAL;
  }

  switch (kind) {
    case "reparent":
      return LINKED_VISUAL;
    case "report_up":
      return {
        text: "↑ Output reported",
        direction: "up",
        color: "var(--accent)",
        pillClass: "border-accent/45 bg-surface text-accent-ink shadow-sm",
      };
    case "read_output":
      return {
        text: "↑ Reading output",
        direction: "up",
        color: "var(--info)",
        pillClass: "border-info/45 bg-surface text-info shadow-sm",
      };
    case "guide":
      return {
        text: "↓ Guiding",
        direction: "down",
        color: "var(--warn)",
        pillClass: "border-warn/45 bg-surface text-warn shadow-sm",
      };
    case "delegate":
      return {
        text: "↓ Delegated",
        direction: "down",
        color: "var(--accent)",
        pillClass: "border-accent/45 bg-surface text-accent-ink shadow-sm",
      };
    case "settled":
      return {
        text: "✓ Settled",
        direction: "static",
        color: "var(--accent)",
        pillClass: "border-accent/45 bg-accent-surface text-accent-ink shadow-sm",
      };
    case "archived":
      return {
        text: "▣ Archived",
        direction: "static",
        color: "var(--ink-muted)",
        pillClass: "border-border bg-canvas text-ink-muted shadow-sm",
      };
  }
}

function isInactiveSession(session: AgentSession | undefined): boolean {
  return session?.status === "stopped" || session?.status === "archived";
}

/**
 * Determines whether an edge between two sessions should display an active signal pulse
 * or badge within the animation window.
 */
export function shouldShowEdgePulse(
  ev: OrchestrationEvent,
  sessionMap: ReadonlyMap<string, AgentSession>,
): boolean {
  if (isReparentEvent(ev.kind, ev.label)) return false;

  const fromSession = sessionMap.get(ev.fromSessionId);
  const toSession = ev.toSessionId ? sessionMap.get(ev.toSessionId) : undefined;

  if (ev.kind === "delegate" || ev.kind === "guide" || ev.kind === "report_up") {
    return !isInactiveSession(fromSession) && !isInactiveSession(toSession);
  }

  if (ev.kind === "read_output") {
    return !isInactiveSession(fromSession);
  }

  // settled / archived are static pills with no animated motion
  return true;
}
