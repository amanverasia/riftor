import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities } from "@riftor/contracts";
import { ActivityRecorder } from "../activity/activityRecorder.ts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer } from "../index.ts";
import { WebhookNotifier } from "../network/webhookNotifier.ts";
import { AcpClient } from "./acpClient.ts";
import { NodeHub } from "./nodeHub.ts";
import { PiRpcClient } from "./piRpcClient.ts";
import { SessionManager } from "./sessionManager.ts";
import { runProcessWithTimeout } from "./sshTransport.ts";

const LOCAL_CAPS: MachineCapabilities = {
  hostname: "local-test",
  os: "linux/x64",
  isKali: false,
  providers: { omp: "omp", pi: "pi" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

const QUEUED_ACP_MOCK = `
  const fs = require("node:fs");
  const readline = require("node:readline");
  const releaseFile = process.argv[2];
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      return;
    }
    if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_queued_acp" } });
      return;
    }
    if (msg.method === "session/prompt") {
      const text = (msg.params.prompt || []).map((p) => p.text || "").join("");
      const respond = () => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess_queued_acp",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: " + text } },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      };
      if (text === "TURN1") {
        const poll = setInterval(() => {
          if (fs.existsSync(releaseFile)) {
            clearInterval(poll);
            respond();
          }
        }, 15);
      } else {
        respond();
      }
    }
  });
`;

const MOCK_PI_SCRIPT = `
  const readline = require("readline");
  process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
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
        data: { model: { provider: "mock", id: "mock-1" }, isStreaming: false },
      }) + "\\n");
    }
  });
`;

describe("Runtime hardening (#155, #156, #157)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-runtime-hardening-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("#155: runProcessWithTimeout kills hung child quickly and startRiftorServer exposes localProbePromise", async () => {
    const t0 = performance.now();
    const res = await runProcessWithTimeout(["sleep", "30"], { timeoutMs: 120 });
    const elapsedMs = performance.now() - t0;

    expect(res.timedOut).toBe(true);
    expect(res.code).toBeNull();
    expect(elapsedMs).toBeLessThan(1_500);

    const srv = await startRiftorServer({
      dataDir: tmpDir,
      host: "127.0.0.1",
      port: 0,
      authToken: "runtime-hardening-155",
      telemetry: false,
    });
    try {
      const health = await fetch(`${srv.url}/api/health`);
      expect(health.status).toBe(200);
      expect(srv.stores.listMachines().some((m) => m.kind === "local")).toBe(true);
      await srv.localProbePromise;
      const local = srv.stores.listMachines().find((m) => m.kind === "local");
      expect(local?.lastProbedAt).toBeTruthy();
    } finally {
      srv.stop();
    }
  }, 15_000);

  test("#156: drainAcpQueue enforces engagement budget without duplicating user message, and denies clear remaining queue", async () => {
    const cfg = loadConfig({ dataDir: tmpDir, authToken: "tok" });
    const db = openDatabase(cfg.dbPath);
    const stores = new RiftorStores(db, cfg.dataDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    const wsHub = new WsHub();
    const nodeHub = new NodeHub(stores, wsHub, cfg);
    const sessionManager = new SessionManager(stores, wsHub, cfg, nodeHub);

    try {
      const eng = stores.createEngagement({
        name: "ACP Queue Budget",
        budgetUsd: 1.0,
        scope: { target: "acp-budget.test", inScope: ["acp-budget.test"], outOfScope: [], mode: "strict" },
      });
      const scriptPath = join(tmpDir, "acp-queue-mock.cjs");
      const releaseFile = join(tmpDir, "release.flag");
      writeFileSync(scriptPath, QUEUED_ACP_MOCK, "utf8");

      const ses = await sessionManager.createSession({
        engagementId: eng.id,
        provider: "acp",
        customCommand: { command: process.execPath, args: [scriptPath, releaseFile] },
      });

      // Turn 1 starts while under budget; TURN2 and TURN3 queue behind it.
      await sessionManager.sendPrompt(ses.id, "TURN1");
      await sessionManager.sendPrompt(ses.id, "TURN2");
      await sessionManager.sendPrompt(ses.id, "TURN3");

      // Spend exceeds engagement budget before TURN1 completes.
      stores.updateSessionState(ses.id, { costUsd: 1.25 });
      writeFileSync(releaseFile, "go", "utf8");

      // Wait for TURN1 completion and drainAcpQueue hitting the budget gate for TURN2.
      for (let i = 0; i < 60; i++) {
        if (stores.listApprovals("pending").some((a) => a.sessionId === ses.id && a.kind === "budget_limit")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const pendingTurn2 = stores.listApprovals("pending").filter((a) => a.sessionId === ses.id && a.kind === "budget_limit");
      expect(pendingTurn2).toHaveLength(1);
      expect(stores.getSession(ses.id)?.status).toBe("blocked");
      expect(stores.listSessionMessages(ses.id).filter((m) => m.role === "user" && m.content === "TURN2")).toHaveLength(1);
      // TURN2 has not run yet.
      expect(stores.listSessionMessages(ses.id).some((m) => m.content === "Done: TURN2")).toBe(false);

      // Approving runs TURN2 once without duplicating the user message, then TURN3 hits budget gate.
      sessionManager.resolveApproval(pendingTurn2[0]!.id, { approved: true, resolvedBy: "Tester" });

      for (let i = 0; i < 60; i++) {
        const done2 = stores.listSessionMessages(ses.id).some((m) => m.content === "Done: TURN2");
        const pending3 = stores.listApprovals("pending").some((a) => a.sessionId === ses.id && a.kind === "budget_limit");
        if (done2 && pending3) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(stores.listSessionMessages(ses.id).filter((m) => m.role === "user" && m.content === "TURN2")).toHaveLength(1);
      expect(stores.listSessionMessages(ses.id).some((m) => m.content === "Done: TURN2")).toBe(true);

      const pendingTurn3 = stores.listApprovals("pending").filter((a) => a.sessionId === ses.id && a.kind === "budget_limit");
      expect(pendingTurn3).toHaveLength(1);

      // Denying clears any remaining queued prompts.
      sessionManager.resolveApproval(pendingTurn3[0]!.id, { approved: false, resolvedBy: "Tester" });
      expect(stores.getSession(ses.id)?.status).toBe("idle");
      expect(stores.listSessionMessages(ses.id).some((m) => m.content === "Done: TURN3")).toBe(false);
    } finally {
      sessionManager.shutdown();
      db.close();
    }
  }, 15_000);

  test("#156: tool-only Pi turn agent_end does not replay prior turn assistant text as [SUBAGENT REPORT]", async () => {
    const cfg = loadConfig({ dataDir: tmpDir, authToken: "tok" });
    const db = openDatabase(cfg.dbPath);
    const stores = new RiftorStores(db, cfg.dataDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    const wsHub = new WsHub();
    const nodeHub = new NodeHub(stores, wsHub, cfg);
    const sessionManager = new SessionManager(stores, wsHub, cfg, nodeHub);

    try {
      const eng = stores.createEngagement({
        name: "Turn Watermark",
        scope: { target: "watermark.test", inScope: ["watermark.test"], outOfScope: [], mode: "strict" },
      });
      const scriptPath = join(tmpDir, "pi-mock.cjs");
      writeFileSync(scriptPath, MOCK_PI_SCRIPT, "utf8");

      const parent = await sessionManager.createSession({
        engagementId: eng.id,
        role: "orchestrator",
        title: "Parent",
        customCommand: { command: process.execPath, args: [scriptPath] },
      });
      const child = await sessionManager.createSession({
        engagementId: eng.id,
        role: "tester",
        title: "Child",
        parentSessionId: parent.id,
        customCommand: { command: process.execPath, args: [scriptPath] },
      });

      const handlePi = (sessionManager as unknown as {
        handlePiFrame: (sessionId: string, frame: Record<string, unknown>) => void;
      }).handlePiFrame.bind(sessionManager);

      // Turn 1: produces assistant text and reports up to parent.
      handlePi(child.id, { type: "agent_start" });
      handlePi(child.id, {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Turn 1 findings report" }] },
      });
      handlePi(child.id, { type: "agent_end" });

      await new Promise((r) => setTimeout(r, 40));
      const reportEventsTurn1 = stores.listOrchestrationEvents(eng.id).filter((e) => e.kind === "report_up");
      expect(reportEventsTurn1).toHaveLength(1);
      expect(reportEventsTurn1[0]!.detail).toContain("Turn 1 findings report");

      // Turn 2: tool-only turn with no assistant message in this turn.
      handlePi(child.id, { type: "agent_start" });
      handlePi(child.id, { type: "tool_execution_start", toolName: "bash", toolCallId: "tc_1", args: { cmd: "id" } });
      handlePi(child.id, { type: "tool_execution_end", toolName: "bash", toolCallId: "tc_1", result: "uid=0", isError: false });
      handlePi(child.id, { type: "agent_end" });

      await new Promise((r) => setTimeout(r, 40));
      const reportEventsTurn2 = stores.listOrchestrationEvents(eng.id).filter((e) => e.kind === "report_up");
      expect(reportEventsTurn2).toHaveLength(1);
      const parentUserMsgs = stores.listSessionMessages(parent.id).filter((m) => m.role === "user");
      expect(parentUserMsgs).toHaveLength(1);
    } finally {
      sessionManager.shutdown();
      db.close();
    }
  });

  test("#157: PiRpcClient and AcpClient drop oversized >4MiB stdout lines and keep parsing subsequent frames", async () => {
    const oversizedScript = `
      process.stdout.write("A".repeat(4 * 1024 * 1024 + 128) + "\\n");
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
      setTimeout(() => {}, 200);
    `;
    const scriptPath = join(tmpDir, "oversized-stdout.cjs");
    writeFileSync(scriptPath, oversizedScript, "utf8");

    const piStderr: string[] = [];
    const piFrames: Array<Record<string, unknown>> = [];
    const piClient = new PiRpcClient({
      command: process.execPath,
      args: [scriptPath],
      handlers: {
        onStderr: (c) => piStderr.push(c),
        onFrame: (f) => piFrames.push(f),
      },
    });
    piClient.start();
    try {
      for (let i = 0; i < 40 && piFrames.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(piStderr.some((s) => s.includes("[stdout truncated]"))).toBe(true);
      expect(piFrames.some((f) => f.type === "ready")).toBe(true);
    } finally {
      piClient.stop();
    }

    const acpStderr: string[] = [];
    const acpClient = new AcpClient({
      command: process.execPath,
      args: [scriptPath],
      handlers: {
        onStderr: (c) => acpStderr.push(c),
      },
    });
    acpClient.start();
    try {
      for (let i = 0; i < 40 && acpStderr.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(acpStderr.some((s) => s.includes("[acp stdout truncated]"))).toBe(true);
    } finally {
      acpClient.stop();
    }
  }, 15_000);

  test("#157: SessionManager coalesces burst stderr chunks and flushes on teardown", async () => {
    const cfg = loadConfig({ dataDir: tmpDir, authToken: "tok" });
    const db = openDatabase(cfg.dbPath);
    const stores = new RiftorStores(db, cfg.dataDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    const wsHub = new WsHub();
    const nodeHub = new NodeHub(stores, wsHub, cfg);
    const sessionManager = new SessionManager(stores, wsHub, cfg, nodeHub);

    try {
      const eng = stores.createEngagement({
        name: "Stderr Coalesce",
        scope: { target: "stderr.test", inScope: ["stderr.test"], outOfScope: [], mode: "strict" },
      });
      const scriptPath = join(tmpDir, "pi-stderr.cjs");
      writeFileSync(scriptPath, MOCK_PI_SCRIPT, "utf8");
      const ses = await sessionManager.createSession({
        engagementId: eng.id,
        customCommand: { command: process.execPath, args: [scriptPath] },
      });

      const enqueue = (sessionManager as unknown as {
        enqueueStderrDiagnostic: (sessionId: string, chunk: string) => void;
      }).enqueueStderrDiagnostic.bind(sessionManager);

      for (let i = 1; i <= 10; i++) {
        enqueue(ses.id, `stderr line ${i}`);
      }
      // Stopping flushes buffered stderr synchronously into a single system message.
      sessionManager.stopSession(ses.id);

      const sysMsgs = stores.listSessionMessages(ses.id).filter((m) => m.role === "system" && m.kind === "notice");
      expect(sysMsgs).toHaveLength(1);
      expect(sysMsgs[0]!.content).toContain("stderr line 1");
      expect(sysMsgs[0]!.content).toContain("stderr line 10");
    } finally {
      sessionManager.shutdown();
      db.close();
    }
  });

  test("#157: WsHub, ActivityRecorder, and WebhookNotifier bound caches and prune on engagement.deleted", () => {
    const cfg = loadConfig({ dataDir: tmpDir, authToken: "tok" });
    const db = openDatabase(cfg.dbPath);
    const stores = new RiftorStores(db, cfg.dataDir);
    try {
      const eng = stores.createEngagement({
        name: "Prune Test",
        scope: { target: "prune.test", inScope: ["prune.test"], outOfScope: [], mode: "strict" },
      });

      const wsHub = new WsHub();
      wsHub.setSessionEngagementResolver((sid) => (sid.startsWith("ses_eng_") ? eng.id : `eng_other_${sid}`));
      for (let i = 0; i < 2_050; i++) {
        wsHub.broadcast({ type: "session.delta", sessionId: `ses_${i}`, kind: "text", delta: "x" });
      }
      wsHub.broadcast({ type: "session.delta", sessionId: "ses_eng_1", kind: "text", delta: "x" });
      const wsCache = (wsHub as unknown as { sessionEngagementCache: Map<string, string> }).sessionEngagementCache;
      expect(wsCache.size).toBeLessThanOrEqual(2_000);
      expect(wsCache.has("ses_eng_1")).toBe(true);
      wsHub.broadcast({ type: "engagement.deleted", engagementId: eng.id });
      expect(wsCache.has("ses_eng_1")).toBe(false);

      const recorder = new ActivityRecorder(stores, () => {});
      const recFindings = (recorder as unknown as { findings: Map<string, unknown> }).findings;
      recorder.observe({
        type: "finding.upserted",
        finding: {
          id: "fnd_prune_1",
          engagementId: eng.id,
          number: 1,
          title: "Prune finding",
          severity: "high",
          confidence: "high",
          status: "open",
          description: "",
          steps: [],
          impact: "",
          references: [],
          tags: [],
          assetIds: [],
          evidenceIds: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      expect(recFindings.has("fnd_prune_1")).toBe(true);
      recorder.observe({ type: "engagement.deleted", engagementId: eng.id });
      expect(recFindings.has("fnd_prune_1")).toBe(false);

      const notifier = new WebhookNotifier(() => ({ cooldownSec: 60 }), stores);
      const seen = (notifier as unknown as { seenFindings: Set<string> }).seenFindings;
      const alerted = (notifier as unknown as { budgetAlerted: Set<string> }).budgetAlerted;
      for (let i = 0; i < 10_050; i++) {
        notifier.observe({
          type: "finding.upserted",
          finding: {
            id: `fnd_bulk_${i}`,
            engagementId: eng.id,
            number: i + 1,
            title: "Bulk",
            severity: "low",
            confidence: "low",
            status: "open",
            description: "",
            steps: [],
            impact: "",
            references: [],
            tags: [],
            assetIds: [],
            evidenceIds: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      expect(seen.size).toBeLessThanOrEqual(10_000);
      alerted.add(`${eng.id}:1`);
      notifier.observe({ type: "engagement.deleted", engagementId: eng.id });
      expect(alerted.has(`${eng.id}:1`)).toBe(false);
    } finally {
      db.close();
    }
  });
});
