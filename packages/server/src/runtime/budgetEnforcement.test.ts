import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWsEvent } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager, type SessionTurnResult } from "./sessionManager.ts";

const MOCK_AGENT_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { provider: "mock", id: "mock-1" }, isStreaming: false }
    }) + "\\n");
  } else if (msg.type === "get_session_stats") {
    const cost = process.env.MOCK_COST_USD ? { total: Number(process.env.MOCK_COST_USD) } : {};
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_session_stats",
      success: true,
      data: { cost }
    }) + "\\n");
  } else if (msg.type === "prompt" || msg.type === "steer") {
    const tag = msg.type === "steer" ? "STEER:" : "PROMPT:";
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: tag + msg.message }] }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

describe("Active Budget Enforcement in SessionManager", () => {
  let tmpDir: string;
  let workDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let broadcasts: ServerWsEvent[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-budget-test-"));
    workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    stores.upsertLocalMachine({
      hostname: "local-test",
      os: "linux/x64",
      isKali: false,
      providers: { omp: "omp" },
      tools: [],
      wordlists: [],
      caidoDetected: false,
    });
    wsHub = new WsHub();
    broadcasts = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createMockSession(engagementId: string, opts: { initialPrompt?: string; parentSessionId?: string; title?: string } = {}) {
    return sessionManager.createSession({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "operator",
      title: opts.title ?? "Mock Budget Session",
      workdir: workDir,
      parentSessionId: opts.parentSessionId,
      initialPrompt: opts.initialPrompt,
      customCommand: { command: process.execPath, args: ["-e", MOCK_AGENT_SCRIPT] },
    });
  }

  test("dispatches prompts normally when below budget or when no budget is configured", async () => {
    const noBudgetEng = stores.createEngagement({
      name: "Unbounded Engagement",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const s1 = await createMockSession(noBudgetEng.id, { initialPrompt: "Check headers" });
    await waitForCondition(() =>
      stores.listSessionMessages(s1.id).some((m) => m.role === "assistant" && m.content === "PROMPT:Check headers"),
    );
    expect(stores.listApprovals().filter((a) => a.kind === "budget_limit")).toHaveLength(0);

    const budgetedEng = stores.createEngagement({
      name: "Budgeted Engagement",
      budgetUsd: 5.0,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const s2 = await createMockSession(budgetedEng.id);
    stores.updateSessionState(s2.id, { costUsd: 4.99 });

    await sessionManager.sendPrompt(s2.id, "Probe /healthz");
    await waitForCondition(() =>
      stores.listSessionMessages(s2.id).some((m) => m.role === "assistant" && m.content === "PROMPT:Probe /healthz"),
    );

    expect(stores.listApprovals().filter((a) => a.kind === "budget_limit")).toHaveLength(0);
    expect(stores.getSession(s2.id)?.status).toBe("idle");
  });

  test("blocks prompts at or over cumulative engagement budget with a budget_limit approval gate", async () => {
    const eng = stores.createEngagement({
      name: "Capped Engagement",
      budgetUsd: 1.5,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });

    const prior = stores.createSessionRecord({
      engagementId: eng.id,
      machineId: "mch_local",
      provider: "omp",
      role: "recon",
      title: "Prior Recon",
      workdir: workDir,
    });
    stores.updateSessionState(prior.id, { costUsd: 0.9, status: "settled" });

    const active = await createMockSession(eng.id);
    stores.updateSessionState(active.id, { costUsd: 0.65 });
    broadcasts.length = 0;

    await sessionManager.sendPrompt(active.id, "Enumerate /api/v1");

    expect(stores.listSessionMessages(active.id)).toHaveLength(0);

    const blocked = stores.getSession(active.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.errorCategory).toBe("approval_blocked");
    expect(blocked.statusDetail).toBe("Engagement budget exceeded ($1.55 / $1.50) — awaiting operator approval");

    const pending = stores.listApprovals("pending").filter((a) => a.sessionId === active.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.kind).toBe("budget_limit");
    expect(pending[0]!.details).toEqual({
      totalSpend: 1.55,
      budgetUsd: 1.5,
      pendingPrompt: "Enumerate /api/v1",
      steer: false,
    });

    expect(
      broadcasts.some(
        (e) =>
          e.type === "session.updated" &&
          e.session.id === active.id &&
          e.session.status === "blocked" &&
          e.session.errorCategory === "approval_blocked",
      ),
    ).toBe(true);
    expect(
      broadcasts.some(
        (e) => e.type === "approval.created" && e.approval.id === pending[0]!.id && e.approval.kind === "budget_limit",
      ),
    ).toBe(true);

    // A second prompt before approval supersedes the prior pending gate rather than stacking duplicates
    await sessionManager.sendPrompt(active.id, "Enumerate /api/v2");
    expect(stores.getApproval(pending[0]!.id)?.status).toBe("expired");
    const nextPending = stores.listApprovals("pending").filter((a) => a.sessionId === active.id);
    expect(nextPending).toHaveLength(1);
    expect(nextPending[0]!.details.pendingPrompt).toBe("Enumerate /api/v2");
  });

  test("approving budget_limit dispatches queued prompt for one turn and gates again on the next prompt", async () => {
    const eng = stores.createEngagement({
      name: "One-Turn Override Engagement",
      budgetUsd: 2.0,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const ses = await createMockSession(eng.id);
    stores.updateSessionState(ses.id, { costUsd: 2.0 });

    await sessionManager.sendPrompt(ses.id, "First over-budget turn");
    const gate1 = stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;
    expect(gate1.kind).toBe("budget_limit");

    const resolved1 = sessionManager.resolveApproval(gate1.id, {
      approved: true,
      note: "Allow one extra check",
      resolvedBy: "operator-alice",
    });
    expect(resolved1.status).toBe("approved");
    expect(resolved1.resolvedBy).toBe("operator-alice");

    await waitForCondition(() =>
      stores
        .listSessionMessages(ses.id)
        .some((m) => m.role === "assistant" && m.content === "PROMPT:First over-budget turn"),
    );
    await waitForCondition(() => stores.getSession(ses.id)?.status === "idle");

    const sesAfterTurn = stores.getSession(ses.id)!;
    expect(sesAfterTurn.status).toBe("idle");
    expect(sesAfterTurn.errorCategory).toBeUndefined();

    // Next prompt at/over budget must gate again because override is strictly single-turn
    await sessionManager.sendPrompt(ses.id, "Second over-budget turn");
    expect(stores.getSession(ses.id)?.status).toBe("blocked");
    const gate2 = stores.listApprovals("pending").find((a) => a.sessionId === ses.id);
    expect(gate2).toBeDefined();
    expect(gate2!.id).not.toBe(gate1.id);
    expect(gate2!.details.pendingPrompt).toBe("Second over-budget turn");
    expect(
      stores.listSessionMessages(ses.id).some((m) => m.content.includes("Second over-budget turn")),
    ).toBe(false);
  });

  test("denying budget_limit leaves session idle (with live runtime) or stopped (without live runtime) without dispatching", async () => {
    const eng = stores.createEngagement({
      name: "Denied Budget Engagement",
      budgetUsd: 1.0,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const ses = await createMockSession(eng.id);
    stores.updateSessionState(ses.id, { costUsd: 1.25 });

    const results: SessionTurnResult[] = [];
    sessionManager.onSessionIdle(ses.id, (result) => results.push(result));
    await sessionManager.sendPrompt(ses.id, "Denied prompt");
    const gate = stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;
    expect(results).toEqual([]);

    const denied = sessionManager.resolveApproval(gate.id, {
      approved: false,
      note: "Budget cap reached for today",
      resolvedBy: "operator-bob",
    });
    expect(denied.status).toBe("denied");
    expect(results).toEqual([{ ok: false, error: "Budget override denied: Budget cap reached for today" }]);

    // Give runtime a moment to verify nothing was dispatched
    await new Promise((r) => setTimeout(r, 50));
    expect(stores.listSessionMessages(ses.id)).toHaveLength(0);

    const afterDeny = stores.getSession(ses.id)!;
    expect(afterDeny.status).toBe("idle");
    expect(afterDeny.errorCategory).toBeUndefined();
    expect(afterDeny.statusDetail).toBe("Budget override denied: Budget cap reached for today");

    // Without a runtime, as on a node that isn't back yet after a restart, denying stops the session.
    await sessionManager.sendPrompt(ses.id, "Stopped before deny");
    const gate2 = stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;
    (sessionManager as unknown as { runtimes: Map<string, unknown> }).runtimes.delete(ses.id);

    const deniedStopped = sessionManager.resolveApproval(gate2.id, { approved: false });
    expect(deniedStopped.status).toBe("denied");
    const afterStoppedDeny = stores.getSession(ses.id)!;
    expect(afterStoppedDeny.status).toBe("stopped");
    expect(afterStoppedDeny.statusDetail).toBe("Budget override denied — engagement budget limit reached");
    expect(stores.listSessionMessages(ses.id)).toHaveLength(0);
  });

  test("gates createSession(initialPrompt) and guideSession(steer) when engagement is at budget", async () => {
    const eng = stores.createEngagement({
      name: "Initial and Guide Budget Engagement",
      budgetUsd: 3.0,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });

    const parent = await createMockSession(eng.id, { title: "Orchestrator" });
    stores.updateSessionState(parent.id, { costUsd: 3.1 });

    // 1. createSession with initialPrompt over budget
    const child = await createMockSession(eng.id, {
      title: "Budgeted Child",
      parentSessionId: parent.id,
      initialPrompt: "Initial over-budget task",
    });
    expect(child.status).toBe("blocked");
    expect(child.errorCategory).toBe("approval_blocked");
    expect(child.statusDetail).toContain("Engagement budget exceeded ($3.10 / $3.00)");
    expect(stores.listSessionMessages(child.id)).toHaveLength(0);

    const initGate = stores.listApprovals("pending").find((a) => a.sessionId === child.id)!;
    expect(initGate.kind).toBe("budget_limit");
    expect(initGate.details.pendingPrompt).toBe("Initial over-budget task");

    sessionManager.resolveApproval(initGate.id, { approved: true });
    await waitForCondition(() =>
      stores
        .listSessionMessages(child.id)
        .some((m) => m.role === "assistant" && m.content === "PROMPT:Initial over-budget task"),
    );
    await waitForCondition(() => stores.getSession(child.id)?.status === "idle");

    // 2. guideSession with steer: true over budget
    const eventsBefore = stores.listOrchestrationEvents(eng.id).filter((e) => e.kind === "guide");
    expect(eventsBefore).toHaveLength(0);

    await sessionManager.guideSession(child.id, "Pivot to /admin", {
      steer: true,
      fromSessionId: parent.id,
    });

    expect(stores.getSession(child.id)?.status).toBe("blocked");
    expect(stores.getSession(child.id)?.lastActivity).toBe("Paused at budget limit");
    expect(stores.listOrchestrationEvents(eng.id).filter((e) => e.kind === "guide")).toHaveLength(0);

    const guideGate = stores.listApprovals("pending").find((a) => a.sessionId === child.id)!;
    expect(guideGate.kind).toBe("budget_limit");
    expect(guideGate.details.pendingPrompt).toBe("Pivot to /admin");
    expect(guideGate.details.steer).toBe(true);

    sessionManager.resolveApproval(guideGate.id, { approved: true });
    await waitForCondition(() =>
      stores
        .listSessionMessages(child.id)
        .some((m) => m.role === "assistant" && m.content === "STEER:Pivot to /admin"),
    );
  });
});
