import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities, ServerWsEvent } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

const LOCAL_CAPS: MachineCapabilities = {
  hostname: "local-test",
  os: "darwin",
  isKali: false,
  providers: { omp: "omp" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

interface SessionManagerInternals {
  handlePiFrame: (sessionId: string, frame: Record<string, unknown>) => void;
  handleUiRequest: (
    sessionId: string,
    req: { type: "extension_ui_request"; id: string; method: string; title?: string; message?: string },
  ) => void;
  handleAcpNotification: (
    sessionId: string,
    rt: { stopped?: boolean; acpTurnText?: string },
    method: string,
    params: Record<string, unknown>,
  ) => void;
  runtimes: Map<string, unknown>;
  sessionTokens: Map<string, unknown>;
}

describe("Late runtime frame handling & failed launch cleanup", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let internals: SessionManagerInternals;
  let broadcasts: ServerWsEvent[];
  let engagementId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-late-frames-test-"));
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    wsHub = new WsHub();
    broadcasts = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);
    internals = sessionManager as unknown as SessionManagerInternals;

    const eng = stores.createEngagement({
      name: "Late Frames Test",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSession(title = "Session") {
    return stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title,
      workdir: join(tmpDir, "work"),
    });
  }

  test("ignores late frames and UI requests for stopped, settled and archived sessions", () => {
    for (const status of ["stopped", "settled", "archived"] as const) {
      const ses = makeSession(`Terminal ${status}`);
      stores.updateSessionState(ses.id, {
        status,
        statusDetail: `preserve-${status}`,
        ...(status === "settled" ? { settledAt: new Date().toISOString() } : {}),
        ...(status === "archived" ? { archivedAt: new Date().toISOString() } : {}),
      });
      broadcasts.length = 0;

      internals.handlePiFrame(ses.id, { type: "agent_start" });
      internals.handlePiFrame(ses.id, { type: "agent_end" });
      internals.handlePiFrame(ses.id, {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "late output" }] },
      });
      internals.handleUiRequest(ses.id, {
        type: "extension_ui_request",
        id: `ui_late_${status}`,
        method: "confirm",
        title: "Late approval?",
        message: "Should be ignored",
      });

      const after = stores.getSession(ses.id)!;
      expect(after.status).toBe(status);
      expect(after.statusDetail).toBe(`preserve-${status}`);
      expect(stores.listSessionMessages(ses.id)).toHaveLength(0);
      expect(stores.listApprovals().filter((a) => a.sessionId === ses.id)).toHaveLength(0);
      expect(broadcasts.filter((e) => e.type === "session.updated")).toHaveLength(0);
    }
  });

  test("does not resurrect a session whose runtime exited, even before a terminal status is stored", () => {
    const ses = makeSession("Crashed runtime");
    stores.updateSessionState(ses.id, { status: "error", statusDetail: "Exited with code 1" });

    // Simulate a runtime that was torn down after a process exit.
    (internals as unknown as { retiredRuntimeSessions: Set<string> }).retiredRuntimeSessions.add(ses.id);

    internals.handlePiFrame(ses.id, { type: "agent_start" });
    internals.handlePiFrame(ses.id, { type: "agent_end" });

    const after = stores.getSession(ses.id)!;
    expect(after.status).toBe("error");
    expect(after.statusDetail).toBe("Exited with code 1");
  });

  test("failed launch tears down the runtime, RPC client and session token so Resume is not a no-op", async () => {
    await expect(
      sessionManager.createSession({
        engagementId,
        machineId: "mch_local",
        provider: "omp",
        role: "tester",
        title: "Failed launch",
        workdir: join(tmpDir, "work"),
        customCommand: { command: process.execPath, args: ["-e", "process.exit(1)"] },
      }),
    ).rejects.toThrow();

    const sessions = stores.listSessions(engagementId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.status).toBe("error");
    expect(sessions[0]!.statusDetail).toBeTruthy();

    // Nothing may leak: no stale runtime entry (Resume checks runtimes.has) and
    // no session token that would keep authenticating a dead agent.
    expect(internals.runtimes.size).toBe(0);
    expect(internals.sessionTokens.size).toBe(0);

    // Late frames from the failed launch are ignored as well.
    internals.handlePiFrame(sessions[0]!.id, { type: "agent_start" });
    expect(stores.getSession(sessions[0]!.id)!.status).toBe("error");
  });

  test("ignores late ACP session/update notifications after a session is stopped or retired", () => {
    for (const status of ["stopped", "settled", "archived"] as const) {
      const ses = makeSession(`ACP terminal ${status}`);
      stores.updateSessionState(ses.id, {
        status,
        statusDetail: `preserve-${status}`,
        ...(status === "settled" ? { settledAt: new Date().toISOString() } : {}),
        ...(status === "archived" ? { archivedAt: new Date().toISOString() } : {}),
      });
      const fakeRt = { stopped: true, acpTurnText: "" };
      broadcasts.length = 0;

      internals.handleAcpNotification(ses.id, fakeRt, "session/update", {
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late chunk" } },
      });
      internals.handleAcpNotification(ses.id, fakeRt, "session/update", {
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "late thought" } },
      });
      internals.handleAcpNotification(ses.id, fakeRt, "session/update", {
        update: { sessionUpdate: "tool_call", toolCallId: "tc_late", title: "bash", rawInput: { command: "id" } },
      });
      internals.handleAcpNotification(ses.id, fakeRt, "session/update", {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_late",
          title: "bash",
          status: "completed",
          content: { type: "text", text: "uid=0" },
        },
      });

      expect(fakeRt.acpTurnText).toBe("");
      expect(stores.listSessionMessages(ses.id)).toHaveLength(0);
      expect(broadcasts.filter((e) => e.type === "session.delta" || e.type === "session.message")).toHaveLength(0);
    }

    // Even before terminal status is stored, a stopped/retired ACP runtime drops notifications.
    const active = makeSession("ACP stopping");
    const staleRt = { stopped: false, acpTurnText: "" };
    internals.runtimes.set(active.id, { kind: "acp", sessionToken: "other" });
    broadcasts.length = 0;
    internals.handleAcpNotification(active.id, staleRt, "session/update", {
      update: { sessionUpdate: "tool_call", toolCallId: "tc_stale", title: "bash", rawInput: {} },
    });
    expect(stores.listSessionMessages(active.id)).toHaveLength(0);
    expect(broadcasts.filter((e) => e.type === "session.message")).toHaveLength(0);
  });
});
