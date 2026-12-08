import { describe, expect, test } from "bun:test";
import type { AgentSession, ApprovalRequest, Finding, Machine } from "@riftor/contracts";
import {
  buildAttentionQueue,
  formatElapsed,
  formatMachineStatusLabel,
  formatSessionStatusLabel,
  getMachineAffectedSessions,
} from "./attentionQueue.ts";

function makeMachine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "mch_1",
    name: "kali-node",
    kind: "remote_daemon",
    status: "online",
    capabilities: {
      hostname: "kali",
      os: "linux",
      isKali: true,
      providers: { omp: "/usr/bin/omp" },
      tools: ["nmap"],
      wordlists: [],
      caidoDetected: false,
    },
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:05:00.000Z",
    ...overrides,
  };
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "ses_1",
    engagementId: "eng_1",
    machineId: "mch_1",
    provider: "omp",
    role: "recon",
    title: "Subdomain Recon",
    workdir: "/tmp/eng_1",
    status: "working",
    costUsd: 0,
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:10:00.000Z",
    ...overrides,
  };
}

function makeApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "apr_1",
    engagementId: "eng_1",
    sessionId: "ses_1",
    machineId: "mch_1",
    kind: "out_of_scope",
    title: "Approve probe to auth.example.com",
    message: "Host outside strict scope",
    details: {},
    status: "pending",
    createdAt: "2026-12-03T10:12:00.000Z",
    ...overrides,
  };
}

function makeFinding(overrides: Partial<Finding> & { reviewState?: string } = {}): Finding {
  return {
    id: "fnd_1",
    engagementId: "eng_1",
    number: 1,
    title: "Broken Object Level Auth",
    severity: "high",
    confidence: "high",
    status: "open",
    description: "IDOR on /api/users/{id}",
    endpoint: "/api/users/42",
    steps: [],
    impact: "Read other users",
    references: [],
    tags: [],
    assetIds: [],
    evidenceIds: [],
    createdAt: "2026-12-03T10:15:00.000Z",
    updatedAt: "2026-12-03T10:15:00.000Z",
    ...overrides,
  };
}

describe("attentionQueue", () => {
  test("returns empty queue when engagement state is healthy", () => {
    const items = buildAttentionQueue({
      engagementId: "eng_1",
      approvals: [],
      sessions: [makeSession({ status: "working" }), makeSession({ id: "ses_2", status: "settled" })],
      machines: [makeMachine({ status: "online" })],
      findings: [makeFinding()],
      chainValid: true,
    });
    expect(items).toEqual([]);
  });

  test("does not claim an integrity alert (or a clean chain) while the check is pending", () => {
    const pending = buildAttentionQueue({
      engagementId: "eng_1",
      approvals: [],
      sessions: [makeSession({ status: "working" })],
      machines: [makeMachine({ status: "online" })],
      findings: [makeFinding()],
      chainValid: null,
    });
    expect(pending).toEqual([]);

    const failed = buildAttentionQueue({
      engagementId: "eng_1",
      approvals: [],
      sessions: [makeSession({ status: "working" })],
      machines: [makeMachine({ status: "online" })],
      findings: [makeFinding()],
      chainValid: false,
    });
    expect(failed.map((i) => i.kind)).toEqual(["evidence_integrity"]);
  });

  test("orders integrity, approvals, errors, blocked sessions, offline nodes, and needs_review findings", () => {
    const items = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: false,
      brokenAtId: "ev_bad1",
      approvals: [makeApproval()],
      sessions: [
        makeSession({ id: "ses_err", title: "SQLi Tester", status: "error", statusDetail: "Auth expired" }),
        makeSession({ id: "ses_blk", title: "Subdomain Recon", status: "blocked", statusDetail: "Waiting on gate" }),
        makeSession({ id: "ses_live", title: "API Probe", machineId: "mch_off", status: "working" }),
      ],
      machines: [
        makeMachine({ id: "mch_1", name: "local", status: "online" }),
        makeMachine({ id: "mch_off", name: "office-kali", status: "offline" }),
      ],
      findings: [
        makeFinding({ id: "fnd_rev", number: 2, reviewState: "needs_review" }),
        makeFinding({ id: "fnd_ok", number: 3, reviewState: "approved" }),
        makeFinding({ id: "fnd_rej", number: 4, reviewState: "rejected" }),
      ],
    });

    expect(items.map((i) => i.kind)).toEqual([
      "evidence_integrity",
      "pending_approval",
      "session_error",
      "session_blocked",
      "machine_offline",
      "finding_needs_review",
    ]);
    expect(items[0]?.reason).toContain("ev_bad1");
    expect(items[1]?.actionLabel).toBe("Review Gate");
    expect(items[4]?.reason).toContain("1 active session(s) affected: API Probe");
    expect(items[5]?.target).toEqual({
      kind: "navigate",
      intent: {
        tab: "findings",
        findingId: "fnd_rev",
        filter: { reviewState: "needs_review" },
      },
    });
  });

  test("scopes approvals, sessions, and findings strictly to active engagement", () => {
    const items = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [makeApproval({ engagementId: "eng_other" })],
      sessions: [
        makeSession({ id: "ses_other", engagementId: "eng_other", status: "error" }),
        makeSession({ id: "ses_off_other", engagementId: "eng_other", machineId: "mch_off", status: "working" }),
      ],
      machines: [makeMachine({ id: "mch_off", status: "offline" })],
      findings: [makeFinding({ engagementId: "eng_other", reviewState: "needs_review" })],
    });
    expect(items).toEqual([]);
  });

  test("only alerts on offline or degraded machines when live sessions are affected", () => {
    const settledOnly = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      sessions: [
        makeSession({ id: "s1", status: "settled" }),
        makeSession({ id: "s2", status: "archived" }),
        makeSession({ id: "s3", status: "stopped" }),
      ],
      machines: [makeMachine({ id: "mch_1", status: "offline" })],
      findings: [],
    });
    expect(settledOnly).toEqual([]);

    const withLive = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      sessions: [
        makeSession({ id: "s1", title: "Live A", status: "working" }),
        makeSession({ id: "s2", title: "Live B", status: "idle" }),
        makeSession({ id: "s3", title: "Live C", status: "starting" }),
      ],
      machines: [makeMachine({ id: "mch_1", name: "kali-vps", status: "degraded" })],
      findings: [],
    });
    expect(withLive).toHaveLength(1);
    expect(withLive[0]?.badgeLabel).toBe("Node Degraded");
    expect(withLive[0]?.reason).toBe("3 active session(s) affected: Live A, Live B +1 more");
  });

  test("readOnly changes pending approval action label to Inspect Gate", () => {
    const items = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [makeApproval()],
      sessions: [],
      machines: [],
      findings: [],
      readOnly: true,
    });
    expect(items[0]?.actionLabel).toBe("Inspect Gate");
  });

  test("formats elapsed timestamps and status labels consistently", () => {
    const now = Date.parse("2026-12-03T12:00:00.000Z");
    expect(formatElapsed("2026-12-03T11:59:35.000Z", now)).toBe("just now");
    expect(formatElapsed("2026-12-03T12:05:00.000Z", now)).toBe("just now");
    expect(formatElapsed("2026-12-03T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatElapsed("2026-12-03T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatElapsed("2026-12-01T12:00:00.000Z", now)).toBe("2d ago");
    expect(formatElapsed("not-a-date", now)).toBeNull();
    expect(formatElapsed(undefined, now)).toBeNull();

    expect(formatSessionStatusLabel("blocked")).toBe("Blocked");
    expect(formatMachineStatusLabel("degraded")).toBe("Degraded");
  });

  test("getMachineAffectedSessions partitions live, attention, and active sessions", () => {
    const res = getMachineAffectedSessions("mch_1", [
      makeSession({ id: "s1", status: "working" }),
      makeSession({ id: "s2", status: "blocked" }),
      makeSession({ id: "s3", status: "error" }),
      makeSession({ id: "s4", status: "settled" }),
      makeSession({ id: "s5", status: "idle", connectionWarning: "machine_offline" }),
    ]);
    expect(res.live.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s5"]);
    expect(res.attention.map((s) => s.id)).toEqual(["s2", "s3", "s5"]);
    expect(res.active.map((s) => s.id)).toEqual(["s1", "s5"]);
  });

  test("surfaces Auth Error badge and Switch Model CTA for provider_auth session errors", () => {
    const items = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [makeMachine({ id: "mch_1", name: "kali-vps", status: "online" })],
      sessions: [
        makeSession({
          id: "ses_auth",
          title: "SQLi Tester",
          status: "error",
          errorCategory: "provider_auth",
          statusDetail: "401 Invalid credential",
        }),
      ],
      findings: [],
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.badgeLabel).toBe("Auth Error");
    expect(items[0]?.actionLabel).toBe("Switch Model");
    expect(items[0]?.reason).toContain("switch model or refresh credentials");
    expect(items[0]?.target).toEqual({
      kind: "navigate",
      intent: { tab: "ops", sessionId: "ses_auth" },
    });

    const readOnlyItems = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [makeMachine()],
      sessions: [
        makeSession({
          id: "ses_auth",
          status: "error",
          errorCategory: "provider_auth",
        }),
      ],
      findings: [],
      readOnly: true,
    });
    expect(readOnlyItems[0]?.actionLabel).toBe("Open Session");
  });

  test("surfaces Node Offline warning for connectionWarning before machine flips offline without duplicating offline machine rows", () => {
    // Machine still reports online, but session already carries connectionWarning
    const preFlip = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [makeMachine({ id: "mch_1", name: "office-kali", status: "online" })],
      sessions: [
        makeSession({
          id: "ses_w1",
          title: "Active Recon",
          status: "working",
          connectionWarning: "machine_offline",
        }),
        makeSession({
          id: "ses_w2",
          title: "Idle Analyst",
          status: "idle",
          connectionWarning: "machine_offline",
        }),
      ],
      findings: [],
    });

    expect(preFlip).toHaveLength(1);
    expect(preFlip[0]?.kind).toBe("machine_offline");
    expect(preFlip[0]?.badgeLabel).toBe("Node Offline");
    expect(preFlip[0]?.actionLabel).toBe("Open Fleet");
    expect(preFlip[0]?.reason).toContain("Active Recon, Idle Analyst");
    expect(preFlip[0]?.target).toEqual({
      kind: "navigate",
      intent: { tab: "machines", highlightMachineId: "mch_1" },
    });

    // When machine status HAS flipped offline, do not emit duplicate machine rows
    const postFlip = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [makeMachine({ id: "mch_1", name: "office-kali", status: "offline" })],
      sessions: [
        makeSession({
          id: "ses_w1",
          title: "Active Recon",
          status: "working",
          connectionWarning: "machine_offline",
        }),
      ],
      findings: [],
    });
    expect(postFlip.filter((i) => i.kind === "machine_offline")).toHaveLength(1);
  });

  test("routes blocked machine_offline sessions directly to Node Fleet with Open Fleet CTA", () => {
    const items = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [makeMachine({ id: "mch_off", name: "kali-vps", status: "offline" })],
      sessions: [
        makeSession({
          id: "ses_blk_off",
          machineId: "mch_off",
          title: "Recon Worker",
          status: "blocked",
          errorCategory: "machine_offline",
          connectionWarning: "machine_offline",
          statusDetail: "Remote node offline past reconnect window",
        }),
      ],
      findings: [],
    });

    const sessionRow = items.find((i) => i.id === "session:ses_blk_off");
    expect(sessionRow).toBeDefined();
    expect(sessionRow?.badgeLabel).toBe("Node Offline");
    expect(sessionRow?.actionLabel).toBe("Open Fleet");
    expect(sessionRow?.target).toEqual({
      kind: "navigate",
      intent: { tab: "machines", highlightMachineId: "mch_off" },
    });
  });

  test("surfaces budget warning at 80%+ and critical alert at >=100% spend", () => {
    const below = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [],
      sessions: [makeSession({ costUsd: 7.99 })],
      findings: [],
      budgetUsd: 10,
    });
    expect(below.some((i) => i.kind === "budget_alert")).toBe(false);

    const nearing = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [],
      sessions: [makeSession({ costUsd: 8.5 })],
      findings: [],
      budgetUsd: 10,
    });
    const warnItem = nearing.find((i) => i.kind === "budget_alert");
    expect(warnItem).toBeDefined();
    expect(warnItem?.severity).toBe("warning");
    expect(warnItem?.badgeLabel).toBe("Budget 80%+");
    expect(warnItem?.title).toContain("$8.50 / $10.00");

    const exceeded = buildAttentionQueue({
      engagementId: "eng_1",
      chainValid: true,
      approvals: [],
      machines: [],
      sessions: [makeSession({ id: "ses_a", costUsd: 6 }), makeSession({ id: "ses_b", costUsd: 4.25 })],
      findings: [],
      budgetUsd: 10,
    });
    const critItem = exceeded.find((i) => i.kind === "budget_alert");
    expect(critItem).toBeDefined();
    expect(critItem?.severity).toBe("critical");
    expect(critItem?.badgeLabel).toBe("Budget Exceeded");
    expect(critItem?.target).toEqual({ kind: "navigate", intent: { tab: "ops", filter: "working" } });
  });
});
