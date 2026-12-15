import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities, ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

const TEST_CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: ["nmap", "httpx"],
  wordlists: [],
  caidoDetected: false,
};

function createMockNodeSocket(tokenId: string, label: string, machineId?: string) {
  const sent: string[] = [];
  const ws = {
    data: { kind: "node", tokenId, label, machineId } as ServerWsData,
    send: (msg: string) => {
      sent.push(msg);
    },
    close: () => {},
  };
  return {
    ws: ws as unknown as ServerWebSocket<ServerWsData>,
    sent,
  };
}

function connectNode(nodeHub: NodeHub, tokenId: string, machineId?: string) {
  const sock = createMockNodeSocket(tokenId, "kali-node", machineId);
  nodeHub.handleMessage(
    sock.ws,
    JSON.stringify({
      type: "node.hello",
      payload: {
        machineId,
        name: "kali-node",
        capabilities: TEST_CAPS,
      },
    }),
  );
  const welcome = JSON.parse(sock.sent[0]!) as { type: string; machineId: string };
  return { ...sock, machineId: welcome.machineId };
}

describe("Resilient Remote Node Disconnect & Failure Tracking", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let broadcasts: ServerWsEvent[];
  let engagementId: string;
  let tokenId: string;
  let machineId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-disconnect-test-"));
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
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub, {
      nodeDisconnectGraceMs: 40,
    });

    const eng = stores.createEngagement({
      name: "Disconnect Resilience Test",
      scope: { target: "example.com", inScope: ["*.example.com"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;
    tokenId = stores.tokens.createNodeToken({ label: "kali-node" }).record.id;
    machineId = connectNode(nodeHub, tokenId).machineId;
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("sets immediate machine_offline warning while keeping working status, and ignores terminal sessions", async () => {
    const working = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "recon",
      title: "Working Recon",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(working.id, { status: "working" });

    const settled = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "tester",
      title: "Settled Tester",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(settled.id, { status: "settled", settledAt: new Date().toISOString() });

    const sock = createMockNodeSocket(tokenId, "kali-node", machineId);
    // Re-register active ws for machineId before closing
    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.hello",
        payload: { machineId, name: "kali-node", capabilities: TEST_CAPS },
      }),
    );
    broadcasts.length = 0;

    nodeHub.handleClose(sock.ws);

    const afterDisconnect = stores.getSession(working.id)!;
    expect(afterDisconnect.status).toBe("working");
    expect(afterDisconnect.connectionWarning).toBe("machine_offline");
    expect(afterDisconnect.errorCategory).toBe("machine_offline");
    expect(afterDisconnect.statusDetail).toContain("waiting for reconnect");

    const settledAfter = stores.getSession(settled.id)!;
    expect(settledAfter.status).toBe("settled");
    expect(settledAfter.connectionWarning).toBeUndefined();

    expect(
      broadcasts.some(
        (e) =>
          e.type === "session.updated" &&
          e.session.id === working.id &&
          e.session.connectionWarning === "machine_offline",
      ),
    ).toBe(true);
  });

  test("reconnect before grace window clears warning without escalating", async () => {
    const sock = connectNode(nodeHub, tokenId, machineId);
    const ses = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "recon",
      title: "Brief Drop Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(ses.id, { status: "working" });

    nodeHub.handleClose(sock.ws);
    expect(stores.getSession(ses.id)?.connectionWarning).toBe("machine_offline");
    expect(stores.getSession(ses.id)?.status).toBe("working");

    await new Promise((r) => setTimeout(r, 10));
    connectNode(nodeHub, tokenId, machineId);

    const recovered = stores.getSession(ses.id)!;
    expect(recovered.status).toBe("working");
    expect(recovered.connectionWarning).toBeUndefined();
    expect(recovered.errorCategory).toBeUndefined();
    expect(recovered.statusDetail).toBeUndefined();

    // Ensure grace window expiry after reconnect does not escalate
    await new Promise((r) => setTimeout(r, 60));
    const afterGrace = stores.getSession(ses.id)!;
    expect(afterGrace.status).toBe("working");
    expect(afterGrace.connectionWarning).toBeUndefined();
  });

  test("staying offline past grace window escalates to blocked with machine_offline", async () => {
    const sock = connectNode(nodeHub, tokenId, machineId);
    const ses = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "tester",
      title: "Extended Outage Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(ses.id, { status: "working" });

    nodeHub.handleClose(sock.ws);
    expect(stores.getSession(ses.id)?.status).toBe("working");

    await new Promise((r) => setTimeout(r, 80));

    const escalated = stores.getSession(ses.id)!;
    expect(escalated.status).toBe("blocked");
    expect(escalated.connectionWarning).toBe("machine_offline");
    expect(escalated.errorCategory).toBe("machine_offline");
    expect(escalated.statusDetail).toContain("offline past reconnect window");
  });

  test("late reconnect after escalation clears warning and restores idle status", async () => {
    const sock = connectNode(nodeHub, tokenId, machineId);
    const ses = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "recon",
      title: "Late Reconnect Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(ses.id, { status: "working" });

    nodeHub.handleClose(sock.ws);
    await new Promise((r) => setTimeout(r, 80));
    expect(stores.getSession(ses.id)?.status).toBe("blocked");

    connectNode(nodeHub, tokenId, machineId);

    const restored = stores.getSession(ses.id)!;
    expect(restored.status).toBe("idle");
    expect(restored.connectionWarning).toBeUndefined();
    expect(restored.errorCategory).toBeUndefined();
    expect(restored.statusDetail).toBeUndefined();
  });

  test("shutdown() cancels pending disconnect grace timers cleanly", async () => {
    const sock = connectNode(nodeHub, tokenId, machineId);
    const ses = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "operator",
      title: "Shutdown Timer Cleanup",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(ses.id, { status: "working" });

    nodeHub.handleClose(sock.ws);
    expect(stores.getSession(ses.id)?.connectionWarning).toBe("machine_offline");

    sessionManager.shutdown();
    await new Promise((r) => setTimeout(r, 80));

    const afterWait = stores.getSession(ses.id)!;
    expect(afterWait.status).toBe("working");
    expect(afterWait.statusDetail).toContain("waiting for reconnect");
  });

  test("preserves active approval_blocked state across disconnect, grace expiry, and reconnect", async () => {
    const sock = connectNode(nodeHub, tokenId, machineId);
    const ses = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "tester",
      title: "Approval Gate Session",
      workdir: "/tmp/eng",
    });
    stores.createApproval({
      engagementId,
      sessionId: ses.id,
      machineId,
      kind: "out_of_scope",
      title: "Approve probe to billing.example.com",
      message: "Host outside strict scope",
    });
    stores.updateSessionState(ses.id, {
      status: "blocked",
      errorCategory: "approval_blocked",
      statusDetail: "Approve probe to billing.example.com",
    });

    nodeHub.handleClose(sock.ws);
    const duringDrop = stores.getSession(ses.id)!;
    expect(duringDrop.status).toBe("blocked");
    expect(duringDrop.errorCategory).toBe("approval_blocked");
    expect(duringDrop.connectionWarning).toBe("machine_offline");
    expect(duringDrop.statusDetail).toBe("Approve probe to billing.example.com");

    await new Promise((r) => setTimeout(r, 80));
    const afterGrace = stores.getSession(ses.id)!;
    expect(afterGrace.status).toBe("blocked");
    expect(afterGrace.errorCategory).toBe("approval_blocked");
    expect(afterGrace.statusDetail).toBe("Approve probe to billing.example.com");

    connectNode(nodeHub, tokenId, machineId);
    const afterReconnect = stores.getSession(ses.id)!;
    expect(afterReconnect.status).toBe("blocked");
    expect(afterReconnect.errorCategory).toBe("approval_blocked");
    expect(afterReconnect.connectionWarning).toBeUndefined();
    expect(afterReconnect.statusDetail).toBe("Approve probe to billing.example.com");
  });

  test("reconcileStaleOnStartup resets connection_warning and classifies createSession failure", async () => {
    const sock = connectNode(nodeHub, tokenId, machineId);
    const working = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "recon",
      title: "Startup Reconcile Working",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(working.id, {
      status: "working",
      connectionWarning: "machine_offline",
      errorCategory: "machine_offline",
    });

    const idle = stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "analyst",
      title: "Startup Reconcile Idle",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(idle.id, {
      status: "idle",
      connectionWarning: "machine_offline",
    });

    const localWorking = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "recon",
      title: "Startup Reconcile Local",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(localWorking.id, { status: "working", connectionWarning: "machine_offline" });

    const waiting = stores.reconcileStaleOnStartup();

    // #138: local agents died with the server, so their sessions stop; remote
    // sessions may still run on the node, so they stay live (with the offline
    // warning) until the node reconnects and reattaches or retires them.
    expect(stores.getSession(localWorking.id)?.status).toBe("stopped");
    expect(stores.getSession(localWorking.id)?.connectionWarning).toBeUndefined();
    expect(stores.getSession(working.id)?.status).toBe("working");
    expect(stores.getSession(working.id)?.connectionWarning).toBe("machine_offline");
    expect(stores.getSession(idle.id)?.status).toBe("idle");
    expect(waiting).toEqual([machineId]);

    // Verify offline remote_daemon createSession sets errorCategory: "machine_offline"
    nodeHub.handleClose(sock.ws);
    await expect(
      sessionManager.createSession({
        engagementId,
        machineId,
        provider: "omp",
        role: "recon",
        title: "Offline Launch",
      }),
    ).rejects.toThrow();

    const failed = stores.listSessions(engagementId).find((s) => s.title === "Offline Launch")!;
    expect(failed.status).toBe("error");
    expect(failed.errorCategory).toBe("machine_offline");
  });
});
