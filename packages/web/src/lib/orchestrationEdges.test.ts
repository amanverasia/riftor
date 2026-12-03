import { describe, expect, test } from "bun:test";
import type { AgentSession, OrchestrationEvent, SessionStatus } from "@riftor/contracts";
import { getOrchestrationEventVisual, shouldShowEdgePulse } from "./orchestrationEdges.ts";

function makeSession(id: string, status: SessionStatus): AgentSession {
  return {
    id,
    engagementId: "eng_1",
    machineId: "mch_local",
    provider: "omp",
    role: "operator",
    title: id,
    workdir: "/tmp/eng",
    status,
    costUsd: 0,
    createdAt: "2026-12-03T12:00:00.000Z",
    updatedAt: "2026-12-03T12:00:00.000Z",
  };
}

function makeEvent(overrides: Partial<OrchestrationEvent>): OrchestrationEvent {
  return {
    id: "oev_1",
    engagementId: "eng_1",
    kind: "delegate",
    fromSessionId: "parent",
    toSessionId: "child",
    label: "Delegated tester",
    createdAt: "2026-12-03T12:00:01.000Z",
    ...overrides,
  };
}

describe("orchestrationEdges", () => {
  test("renders reparent and legacy Assigned to orchestrator events as static Linked without edge pulse", () => {
    const reparentVisual = getOrchestrationEventVisual("reparent", "Assigned to orchestrator");
    expect(reparentVisual.text).toBe("Linked");
    expect(reparentVisual.direction).toBe("static");

    const legacyVisual = getOrchestrationEventVisual("delegate", "Assigned to orchestrator");
    expect(legacyVisual.text).toBe("Linked");
    expect(legacyVisual.direction).toBe("static");

    const activeMap = new Map([
      ["parent", makeSession("parent", "working")],
      ["child", makeSession("child", "idle")],
    ]);
    expect(shouldShowEdgePulse(makeEvent({ kind: "reparent", label: "Assigned to orchestrator" }), activeMap)).toBe(false);
    expect(shouldShowEdgePulse(makeEvent({ kind: "delegate", label: "Assigned to orchestrator" }), activeMap)).toBe(false);
  });

  test("suppresses delegate, guide, and report_up pulses when either endpoint is stopped or archived", () => {
    const stoppedChildMap = new Map([
      ["parent", makeSession("parent", "working")],
      ["child", makeSession("child", "stopped")],
    ]);
    const archivedParentMap = new Map([
      ["parent", makeSession("parent", "archived")],
      ["child", makeSession("child", "working")],
    ]);
    const activeMap = new Map([
      ["parent", makeSession("parent", "working")],
      ["child", makeSession("child", "idle")],
    ]);

    for (const kind of ["delegate", "guide", "report_up"] as const) {
      const ev = makeEvent({ kind, label: kind });
      expect(shouldShowEdgePulse(ev, stoppedChildMap)).toBe(false);
      expect(shouldShowEdgePulse(ev, archivedParentMap)).toBe(false);
      expect(shouldShowEdgePulse(ev, activeMap)).toBe(true);
    }
  });

  test("allows read_output pulse from active parent reading stopped child, but blocks stopped reader", () => {
    const activeReaderMap = new Map([
      ["parent", makeSession("parent", "working")],
      ["child", makeSession("child", "stopped")],
    ]);
    const stoppedReaderMap = new Map([
      ["parent", makeSession("parent", "stopped")],
      ["child", makeSession("child", "stopped")],
    ]);
    const ev = makeEvent({ kind: "read_output", label: "Inspected output" });

    expect(shouldShowEdgePulse(ev, activeReaderMap)).toBe(true);
    expect(shouldShowEdgePulse(ev, stoppedReaderMap)).toBe(false);
  });

  test("keeps settled and archived static visuals enabled", () => {
    const map = new Map([
      ["parent", makeSession("parent", "stopped")],
      ["child", makeSession("child", "archived")],
    ]);
    expect(getOrchestrationEventVisual("settled").direction).toBe("static");
    expect(getOrchestrationEventVisual("archived").direction).toBe("static");
    expect(shouldShowEdgePulse(makeEvent({ kind: "settled", label: "Settled" }), map)).toBe(true);
    expect(shouldShowEdgePulse(makeEvent({ kind: "archived", label: "Archived" }), map)).toBe(true);
  });
});
