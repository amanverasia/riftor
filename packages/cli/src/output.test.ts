import { describe, expect, test } from "bun:test";
import type { AgentSession, ApprovalRequest, Engagement, Machine } from "@riftor/contracts";
import {
  formatApprovalLine,
  formatSessionLine,
  jsonList,
  summarizeStatus,
  type StateSnapshot,
} from "./output.ts";

function state(overrides: Partial<StateSnapshot> = {}): StateSnapshot {
  return {
    engagements: [{} as Engagement],
    machines: [{ status: "online" } as Machine, { status: "offline" } as Machine],
    sessions: [
      { status: "working" } as AgentSession,
      { status: "blocked" } as AgentSession,
      { status: "idle" } as AgentSession,
    ],
    approvals: [
      { status: "pending" } as ApprovalRequest,
      { status: "approved" } as ApprovalRequest,
    ],
    ...overrides,
  };
}

describe("summarizeStatus", () => {
  test("shapes a stable summary with counts", () => {
    expect(summarizeStatus("http://127.0.0.1:4777", state())).toEqual({
      url: "http://127.0.0.1:4777",
      engagements: 1,
      machines: { total: 2, online: 1 },
      sessions: { total: 3, working: 1, blocked: 1 },
      approvals: { pending: 1 },
    });
  });

  test("handles an empty control plane", () => {
    expect(
      summarizeStatus("http://x", { engagements: [], machines: [], sessions: [], approvals: [] }),
    ).toEqual({
      url: "http://x",
      engagements: 0,
      machines: { total: 0, online: 0 },
      sessions: { total: 0, working: 0, blocked: 0 },
      approvals: { pending: 0 },
    });
  });
});

describe("jsonList", () => {
  test("wraps items in a predictable envelope and copies the array", () => {
    const items = [{ id: "a" }];
    const wrapped = jsonList("machines", items);
    expect(wrapped).toEqual({ machines: [{ id: "a" }] });
    expect(wrapped.machines).not.toBe(items);
  });
});

describe("line formatters", () => {
  test("session lines include id, status, provider and engagement", () => {
    const line = formatSessionLine({
      id: "ses_1",
      status: "working",
      provider: "omp",
      role: "orchestrator",
      engagementId: "eng_1",
      machineId: "mach_1",
      title: "Recon",
      workdir: "/tmp/riftor",
      costUsd: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(line).toContain("ses_1");
    expect(line).toContain("[working]");
    expect(line).toContain("omp/orchestrator");
    expect(line).toContain("eng_1");
  });

  test("approval lines include the session and title", () => {
    const line = formatApprovalLine({
      id: "apr_1",
      engagementId: "eng_1",
      sessionId: "ses_1",
      machineId: "mach_1",
      kind: "agent_confirm",
      title: "Run nmap",
      message: "needs approval",
      details: {},
      status: "pending",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(line).toBe("apr_1  [agent_confirm]  session=ses_1  Run nmap: needs approval");
  });
});
