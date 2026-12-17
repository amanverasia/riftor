import { describe, expect, test } from "bun:test";
import {
  agentRows,
  approvalKeys,
  attentionItems,
  clockTime,
  coverage,
  currentGoal,
  findingCounts,
  goalRows,
  machineKind,
  machineName,
  machineRuntimes,
  pendingApprovals,
  relativeTime,
  sessionApproval,
  sessionGlyph,
  sessionStatus,
  sessionTone,
  sortedFindings,
  spend,
} from "./select.ts";
import {
  ADMIN,
  at,
  makeApproval,
  makeEngagement,
  makeFinding,
  makeMachine,
  makeNode,
  makeSession,
  modelWith,
  T0,
  VIEWER,
} from "./testFixtures.ts";

describe("attentionItems", () => {
  test("orders what needs a person like the web app's attention queue", () => {
    const model = modelWith({
      engagements: [makeEngagement({ budgetUsd: 10 })],
      machines: [makeMachine(), makeMachine({ id: "mch_2", name: "kali-lab-02", status: "offline", updatedAt: at(3) })],
      sessions: [
        makeSession({ id: "ses_err", status: "error", statusDetail: "Model refused", costUsd: 6, updatedAt: at(2) }),
        makeSession({ id: "ses_auth", status: "error", errorCategory: "provider_auth", costUsd: 0, updatedAt: at(1) }),
        makeSession({ id: "ses_blocked", status: "blocked", costUsd: 2, updatedAt: at(4) }),
        makeSession({ id: "ses_gone", status: "blocked", errorCategory: "machine_offline", costUsd: 0, updatedAt: at(5) }),
        makeSession({ id: "ses_remote", machineId: "mch_2", status: "working", costUsd: 3, title: "Edge sweep" }),
        makeSession({ id: "ses_other", engagementId: "eng_2", status: "error" }),
      ],
      approvals: [
        makeApproval({ id: "apr_late", createdAt: at(9) }),
        makeApproval({ id: "apr_early", createdAt: at(8), sessionId: "ses_blocked" }),
        makeApproval({ id: "apr_done", status: "approved" }),
        makeApproval({ id: "apr_other", engagementId: "eng_2" }),
      ],
      snapshot: {
        evidenceChain: { valid: false, brokenAtId: "evd_7" },
        findings: [
          makeFinding(),
          makeFinding({ id: "fnd_2", number: 2, reviewState: "approved" }),
          makeFinding({ id: "fnd_3", number: 3, createdBySessionId: "ses_blocked" }),
        ],
      },
    });
    const items = attentionItems(model);
    expect(items.map((i) => i.id)).toEqual([
      "integrity",
      "approval:apr_early",
      "approval:apr_late",
      "session:ses_auth",
      "session:ses_err",
      "session:ses_blocked",
      "session:ses_gone",
      "machine:mch_2",
      "finding:fnd_1",
      "finding:fnd_3",
      "budget",
    ]);
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get("integrity")?.from).toBe("evd_7");
    expect(byId.get("session:ses_auth")?.kind).toBe("auth");
    expect(byId.get("session:ses_auth")?.title).toBe("Provider authentication failed");
    expect(byId.get("session:ses_err")).toMatchObject({ kind: "error", title: "Model refused", from: "Search injection @kali-lab-01" });
    expect(byId.get("session:ses_gone")?.kind).toBe("node");
    expect(byId.get("machine:mch_2")).toMatchObject({ title: "kali-lab-02 is offline · 1 active session affected", from: "Edge sweep" });
    // Like the web app: over budget ranks 25, nearing it 55, so both come after reviews.
    expect(byId.get("budget")).toMatchObject({ priority: 25, tone: "bad", title: "Engagement spend exceeded budget ($11.00 / $10.00)" });
    expect(byId.get("finding:fnd_3")?.from).toBe("Search injection");
    expect(byId.get("finding:fnd_1")?.from).toBe("manual");
  });

  test("a dropped connection is reported once per node, while it waits for the reconnect", () => {
    const model = modelWith({
      sessions: [
        makeSession({ id: "ses_a", connectionWarning: "machine_offline", updatedAt: at(1) }),
        makeSession({ id: "ses_b", connectionWarning: "machine_offline", updatedAt: at(4), title: "Other" }),
        makeSession({ id: "ses_c", connectionWarning: "machine_offline", status: "stopped" }),
      ],
    });
    expect(attentionItems(model)).toEqual([
      {
        id: "machine:mch_1",
        kind: "node",
        priority: 4,
        tone: "bad",
        glyph: "▲",
        title: "kali-lab-01 disconnected · waiting for it to reconnect",
        from: "Search injection, Other",
        at: at(4),
        machineId: "mch_1",
      },
    ]);
  });

  test("spend near the budget comes last", () => {
    const model = modelWith({
      engagements: [makeEngagement({ budgetUsd: 10 })],
      sessions: [makeSession({ costUsd: 8.5 })],
      snapshot: { findings: [makeFinding()] },
    });
    expect(attentionItems(model).map((i) => [i.id, i.priority])).toEqual([
      ["finding:fnd_1", 5],
      ["budget", 55],
    ]);
    expect(attentionItems(modelWith({ sessions: [makeSession({ costUsd: 100 })] }))).toEqual([]);
  });
});

describe("trees", () => {
  test("agentRows puts orchestrators first with their subagents below them", () => {
    const model = modelWith({
      sessions: [
        makeSession({ id: "solo", title: "Solo recon", role: "recon", createdAt: at(1) }),
        makeSession({ id: "lead", title: "Planner", role: "planner", createdAt: at(2) }),
        makeSession({ id: "kid_b", title: "B", parentSessionId: "lead", createdAt: at(4) }),
        makeSession({ id: "kid_a", title: "A", parentSessionId: "lead", createdAt: at(3) }),
        makeSession({ id: "grandkid", title: "A1", parentSessionId: "kid_a", createdAt: at(5) }),
        makeSession({ id: "old", title: "Archived", status: "archived" }),
        makeSession({ id: "orphan", title: "Orphan", parentSessionId: "old", createdAt: at(6) }),
      ],
    });
    expect(agentRows(model).map((r) => `${r.prefix}${r.item.title}`)).toEqual([
      "Planner",
      "├─ A",
      "│  └─ A1",
      "└─ B",
      "Solo recon",
      "Orphan",
    ]);
  });

  test("agentRows tie-breaks same-millisecond siblings by id regardless of input order", () => {
    const lead = makeSession({ id: "lead", title: "Planner", role: "planner", createdAt: at(1) });
    const a = makeSession({ id: "ses_1", title: "First", parentSessionId: "lead", createdAt: at(2) });
    const b = makeSession({ id: "ses_2", title: "Second", parentSessionId: "lead", createdAt: at(2) });
    const c = makeSession({ id: "ses_3", title: "Third", parentSessionId: "lead", createdAt: at(2) });
    const forward = agentRows(modelWith({ sessions: [lead, a, b, c] })).map((r) => r.item.id);
    const shuffled = agentRows(modelWith({ sessions: [c, lead, b, a] })).map((r) => r.item.id);
    expect(forward).toEqual(["lead", "ses_1", "ses_2", "ses_3"]);
    expect(shuffled).toEqual(forward);
  });

  test("goalRows shows the goal in progress, with what hangs below it", () => {
    const model = modelWith({
      snapshot: {
        exploration: [
          makeNode({ id: "done", status: "completed", updatedAt: at(50) }),
          makeNode({ id: "goal", title: "Current goal", updatedAt: at(10) }),
          makeNode({ id: "i2", kind: "intent", title: "Second", parentId: "goal", createdAt: at(2) }),
          makeNode({ id: "i1", kind: "intent", title: "First", parentId: "goal", createdAt: at(1) }),
          makeNode({ id: "f1", kind: "fact", title: "A fact", parentId: "i1" }),
        ],
      },
    });
    expect(currentGoal(model)?.id).toBe("goal");
    expect(goalRows(model).map((r) => `${r.prefix}${r.item.title}`)).toEqual(["Current goal", "├─ First", "│  └─ A fact", "└─ Second"]);
    expect(goalRows(modelWith())).toEqual([]);
    const finished = modelWith({ snapshot: { exploration: [makeNode({ id: "a", status: "completed", updatedAt: at(1) }), makeNode({ id: "b", status: "completed", updatedAt: at(2) })] } });
    expect(currentGoal(finished)?.id).toBe("b");
  });
});

describe("approvalKeys", () => {
  const keys = (approval: Parameters<typeof approvalKeys>[1], principal = ADMIN) =>
    approvalKeys(modelWith({ principal }), approval).map((k) => `${k.key}:${k.label}${k.short === k.label ? "" : ` (${k.short})`}`);

  test("allow once, allow the host for the engagement, or deny", () => {
    expect(keys(makeApproval())).toEqual(["a:allow once", "h:allow static.acmecdn.test for the engagement (allow host)", "d:deny"]);
    expect(keys(makeApproval({ details: {} }))).toEqual(["a:allow once", "d:deny"]);
    expect(keys(makeApproval({ kind: "dangerous_command", details: { host: "x.test" } }))).toEqual(["a:allow once", "d:deny"]);
  });

  test("questions from the agent are answered, or cancelled", () => {
    expect(keys(makeApproval({ kind: "agent_select", options: ["one", "two"] }))).toEqual(["a:choose an answer", "d:cancel"]);
    expect(keys(makeApproval({ kind: "agent_input" }))).toEqual(["a:type an answer", "d:cancel"]);
  });

  test("installing the browser needs an unscoped token, and viewers can't answer anything", () => {
    expect(keys(makeApproval({ kind: "browser_install" }))).toEqual(["a:approve and install (install)", "d:deny"]);
    expect(keys(makeApproval({ kind: "browser_install" }), { ...ADMIN, isMaster: false, engagementId: "eng_1" })).toEqual(["d:deny"]);
    expect(keys(makeApproval(), VIEWER)).toEqual([]);
  });
});

describe("lookups and labels", () => {
  test("approvals, machines and spend of the open engagement", () => {
    const model = modelWith({
      engagements: [makeEngagement({ budgetUsd: 0 })],
      sessions: [makeSession({ costUsd: 1.25 }), makeSession({ id: "ses_2", costUsd: 2 }), makeSession({ id: "ses_x", engagementId: "eng_2", costUsd: 50 })],
      approvals: [makeApproval(), makeApproval({ id: "apr_x", engagementId: "eng_2", sessionId: "ses_x" })],
    });
    expect(pendingApprovals(model).map((a) => a.id)).toEqual(["apr_1"]);
    expect(sessionApproval(model, "ses_1")?.id).toBe("apr_1");
    expect(sessionApproval(model, "ses_2")).toBeUndefined();
    expect(machineName(model, "mch_1")).toBe("kali-lab-01");
    expect(machineName(model, "mch_gone")).toBe("mch_gone");
    // A budget of 0 means none.
    expect(spend(model)).toEqual({ spent: 3.25 });
  });

  test("coverage counts tested assets and checked methodology items", () => {
    const asset = { engagementId: "eng_1", kind: "subdomain" as const, tags: [], metadata: {}, createdAt: at(0), updatedAt: at(0) };
    const model = modelWith({
      snapshot: {
        assets: [
          { ...asset, id: "a1", value: "a.test", normalizedValue: "a.test", coverageStatus: "tested" },
          { ...asset, id: "a2", value: "b.test", normalizedValue: "b.test", coverageStatus: "untested" },
        ],
        methodology: [{ id: "m1", engagementId: "eng_1", category: "Auth", name: "Session fixation", checked: true, updatedAt: at(0) }],
      },
    });
    expect(coverage(model)).toEqual({ tested: 1, assets: 2, checked: 1, checks: 1 });
    expect(coverage(modelWith({ snapshot: null }))).toEqual({ tested: 0, assets: 0, checked: 0, checks: 0 });
  });

  test("machines show their kind and which runtimes need a new sign-in", () => {
    const machine = makeMachine();
    expect(machineKind(machine)).toBe("node");
    expect(machineKind(makeMachine({ kind: "local" }))).toBe("local");
    expect(machineRuntimes(machine)).toEqual([{ name: "omp", tone: "ok" }]);
    const expired = makeMachine({
      capabilities: { ...machine.capabilities, providers: { omp: "omp", pi: "pi" }, providerAuthStatus: { pi: { expired: true, expiredProviders: ["anthropic"] } } },
    });
    expect(machineRuntimes(expired)).toEqual([
      { name: "omp", tone: "ok" },
      { name: "pi expired", tone: "warn" },
    ]);
  });

  test("session status, tone and glyph", () => {
    const cases: Array<[Parameters<typeof makeSession>[0], string, string, string]> = [
      [{ status: "working" }, "working", "ok", "▶"],
      [{ status: "starting" }, "starting", "ok", "▶"],
      [{ status: "blocked" }, "blocked", "warn", "■"],
      [{ status: "error" }, "error", "bad", "!"],
      [{ status: "settled" }, "settled", "dim", "✓"],
      [{ status: "stopped" }, "stopped", "dim", "·"],
      [{ status: "idle" }, "idle", "dim", "○"],
      [{ status: "working", connectionWarning: "machine_offline" }, "node offline", "bad", "▶"],
    ];
    for (const [overrides, status, tone, glyph] of cases) {
      const session = makeSession(overrides);
      expect([sessionStatus(session), sessionTone(session), sessionGlyph(session)]).toEqual([status, tone, glyph]);
    }
  });

  test("findings are counted and sorted by severity", () => {
    const findings = [
      makeFinding({ id: "low", number: 3, severity: "low", reviewState: "approved" }),
      makeFinding({ id: "crit2", number: 2 }),
      makeFinding({ id: "crit1", number: 1 }),
    ];
    expect(sortedFindings(findings).map((f) => f.id)).toEqual(["crit1", "crit2", "low"]);
    expect(findingCounts(findings)).toEqual({
      bySeverity: { low: 1, critical: 2 },
      byReview: { approved: 1, needs_review: 2 },
    });
  });

  test("times", () => {
    expect(relativeTime(at(0), T0 + 59_000)).toBe("59s");
    expect(relativeTime(at(0), T0 + 61_000)).toBe("1m");
    expect(relativeTime(at(0), T0 + 2 * 3_600_000)).toBe("2h");
    expect(relativeTime(at(0), T0 + 3 * 86_400_000)).toBe("3d");
    expect(relativeTime(at(10), T0)).toBe("0s");
    expect(relativeTime(undefined, T0)).toBe("");
    expect(relativeTime("not a date", T0)).toBe("");
    const local = new Date(T0);
    expect(clockTime(at(0))).toBe(`${String(local.getHours()).padStart(2, "0")}:${String(local.getMinutes()).padStart(2, "0")}`);
    expect(clockTime("not a date")).toBe("");
  });
});
