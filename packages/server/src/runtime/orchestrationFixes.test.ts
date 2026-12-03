import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMeaninglessAssistantFiller, type ServerWsEvent } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

describe("Orchestrator, Filler Suppression & Reparent Fixes", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let broadcasts: ServerWsEvent[];
  let engagementId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-orch-fixes-test-"));
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    wsHub = new WsHub();
    broadcasts = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);

    const eng = stores.createEngagement({
      name: "Orchestration Fixes Test",
      scope: { target: "example.com", inScope: ["*.example.com"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("isMeaninglessAssistantFiller flags empty and punctuation-only stubs accurately", () => {
    for (const stub of ["", "   ", "\n\t", ".", "...", "…", "-", "·", "—", "•"]) {
      expect(isMeaninglessAssistantFiller(stub)).toBe(true);
    }
    for (const meaningful of ["OK", "Done.", "403", "Found IDOR on /api/users"]) {
      expect(isMeaninglessAssistantFiller(meaningful)).toBe(false);
    }
  });

  test("reparentSession emits kind 'reparent' instead of 'delegate'", () => {
    const parent = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "planner",
      title: "Planner Root",
      workdir: "/tmp/eng",
    });
    const child = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "operator",
      title: "Stopped Operator",
      workdir: "/tmp/eng",
    });
    broadcasts.length = 0;

    const updated = sessionManager.reparentSession(child.id, parent.id);
    expect(updated.parentSessionId).toBe(parent.id);

    const events = stores.listOrchestrationEvents(engagementId);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("reparent");
    expect(events[0]?.label).toBe("Assigned to orchestrator");
    expect(events[0]?.fromSessionId).toBe(parent.id);
    expect(events[0]?.toSessionId).toBe(child.id);

    const orchEventBroadcast = broadcasts.find((e) => e.type === "orchestration.event");
    expect(orchEventBroadcast).toBeDefined();
    if (orchEventBroadcast?.type === "orchestration.event") {
      expect(orchEventBroadcast.event.kind).toBe("reparent");
    }
  });

  test("skips filler '.' messages in message_end and prefers real assistant output in agent_end", () => {
    const parent = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "orchestrator",
      title: "Campaign Director",
      workdir: "/tmp/eng",
    });
    const worker = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Endpoint Tester",
      workdir: "/tmp/eng",
      parentSessionId: parent.id,
    });

    const mgr = sessionManager as unknown as {
      handlePiFrame: (sessionId: string, frame: Record<string, unknown>) => void;
    };

    mgr.handlePiFrame(worker.id, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "." }],
      },
    });
    expect(stores.listSessionMessages(worker.id)).toHaveLength(0);

    mgr.handlePiFrame(worker.id, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Found 2 endpoints" }],
      },
    });
    // Simulate a legacy '.' assistant message stored after the real message
    stores.appendSessionMessage({
      sessionId: worker.id,
      role: "assistant",
      kind: "text",
      content: ".",
    });

    mgr.handlePiFrame(worker.id, { type: "agent_end" });

    const updatedWorker = stores.getSession(worker.id)!;
    expect(updatedWorker.summary).toBe("Found 2 endpoints");

    const parentMsgs = stores.listSessionMessages(parent.id);
    expect(parentMsgs.some((m) => m.content.includes("Found 2 endpoints"))).toBe(true);
    expect(parentMsgs.some((m) => m.content.includes("Output summary:\n."))).toBe(false);
  });
});
