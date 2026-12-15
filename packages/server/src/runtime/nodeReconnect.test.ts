import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities, ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig, type RiftorConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub, type NodeSessionEventHandlers, type NodeSessionReconciliation } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

const TEST_CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: ["nmap"],
  wordlists: [],
  caidoDetected: false,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createMockNodeSocket(tokenId: string, label: string, machineId?: string) {
  const sent: string[] = [];
  const ws = {
    data: { kind: "node", tokenId, label, machineId } as ServerWsData,
    send: (msg: string) => {
      sent.push(msg);
    },
    close: () => {},
  };
  return { ws: ws as unknown as ServerWebSocket<ServerWsData>, sent };
}

function connectNode(
  nodeHub: NodeHub,
  tokenId: string,
  machineId?: string,
  activeSessionIds?: string[],
) {
  const sock = createMockNodeSocket(tokenId, "kali-node", machineId);
  nodeHub.handleMessage(
    sock.ws,
    JSON.stringify({
      type: "node.hello",
      payload: {
        machineId,
        name: "kali-node",
        capabilities: TEST_CAPS,
        ...(activeSessionIds ? { activeSessionIds } : {}),
      },
    }),
  );
  const welcome = JSON.parse(sock.sent[0]!) as { type: string; machineId: string };
  return { ...sock, machineId: welcome.machineId };
}

function noopSessionHandlers(overrides: Partial<NodeSessionEventHandlers> = {}): NodeSessionEventHandlers {
  return {
    onFrame: () => {},
    onUiRequest: () => {},
    onStderr: () => {},
    onExit: () => {},
    ...overrides,
  };
}

describe("Node reconnect resync and liveness watchdog", () => {
  let tmpDir: string;
  let config: RiftorConfig;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub | undefined;
  let sessionManager: SessionManager | undefined;
  let broadcasts: ServerWsEvent[];
  let engagementId: string;
  let tokenId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-node-reconnect-test-"));
    config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    wsHub = new WsHub();
    broadcasts = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };
    engagementId = stores.createEngagement({
      name: "Node Reconnect Test",
      scope: { target: "example.com", inScope: ["*.example.com"], outOfScope: [], mode: "strict" },
    }).id;
    tokenId = stores.tokens.createNodeToken({ label: "kali-node" }).record.id;
  });

  afterEach(() => {
    sessionManager?.shutdown();
    nodeHub?.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("heartbeat timeout marks the machine offline, notifies handlers, and ignores the zombie socket", async () => {
    nodeHub = new NodeHub(stores, wsHub, config, { heartbeatTimeoutMs: 40 });
    const disconnected: string[] = [];
    nodeHub.setSessionEventHandlers(noopSessionHandlers({ onNodeDisconnected: (id) => disconnected.push(id) }));

    const sock = connectNode(nodeHub, tokenId);
    expect(nodeHub.isConnected(sock.machineId)).toBe(true);

    await sleep(120);

    expect(disconnected).toEqual([sock.machineId]);
    expect(nodeHub.isConnected(sock.machineId)).toBe(false);
    expect(stores.getMachine(sock.machineId)?.status).toBe("offline");

    // A late heartbeat from the expired socket must not resurrect the machine.
    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({ type: "node.heartbeat", capabilities: TEST_CAPS }),
    );
    expect(stores.getMachine(sock.machineId)?.status).toBe("offline");
    expect(nodeHub.isConnected(sock.machineId)).toBe(false);
  });

  test("heartbeats re-arm the watchdog and keep the node connected", async () => {
    nodeHub = new NodeHub(stores, wsHub, config, { heartbeatTimeoutMs: 500 });
    const sock = connectNode(nodeHub, tokenId);

    await sleep(250);
    nodeHub.handleMessage(sock.ws, JSON.stringify({ type: "node.heartbeat", capabilities: TEST_CAPS }));
    await sleep(300); // total 550ms > 500ms: would have timed out without the re-arm
    expect(nodeHub.isConnected(sock.machineId)).toBe(true);

    await sleep(550);
    expect(nodeHub.isConnected(sock.machineId)).toBe(false);
  });

  test("heartbeat timeout surfaces machine_offline immediately without skipping the grace window", async () => {
    nodeHub = new NodeHub(stores, wsHub, config, { heartbeatTimeoutMs: 40 });
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub, { nodeDisconnectGraceMs: 1_000 });

    const sock = connectNode(nodeHub, tokenId);
    const session = stores.createSessionRecord({
      engagementId,
      machineId: sock.machineId,
      provider: "omp",
      role: "recon",
      title: "Watchdog Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(session.id, { status: "working" });

    await sleep(100);

    const afterTimeout = stores.getSession(session.id)!;
    expect(afterTimeout.connectionWarning).toBe("machine_offline");
    expect(afterTimeout.errorCategory).toBe("machine_offline");
    expect(afterTimeout.status).toBe("working"); // grace window still running
  });

  test("node.hello reconciles activeSessionIds: alive sessions reattach, missing sessions are marked lost", () => {
    nodeHub = new NodeHub(stores, wsHub, config);
    const sock = connectNode(nodeHub, tokenId);

    const alive = stores.createSessionRecord({
      engagementId,
      machineId: sock.machineId,
      provider: "omp",
      role: "recon",
      title: "Alive Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(alive.id, {
      status: "working",
      connectionWarning: "machine_offline",
      errorCategory: "machine_offline",
      statusDetail: "Remote node disconnected — waiting for reconnect...",
    });

    const lost = stores.createSessionRecord({
      engagementId,
      machineId: sock.machineId,
      provider: "omp",
      role: "tester",
      title: "Lost Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(lost.id, { status: "working" });

    const settled = stores.createSessionRecord({
      engagementId,
      machineId: sock.machineId,
      provider: "omp",
      role: "analyst",
      title: "Settled Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(settled.id, { status: "settled" });

    const reconciliations: NodeSessionReconciliation[] = [];
    nodeHub.setSessionEventHandlers(noopSessionHandlers({ onSessionsReconciled: (r) => reconciliations.push(r) }));
    broadcasts.length = 0;

    connectNode(nodeHub, tokenId, sock.machineId, [alive.id]);

    const aliveAfter = stores.getSession(alive.id)!;
    expect(aliveAfter.connectionWarning).toBeUndefined();
    expect(aliveAfter.errorCategory).toBeUndefined();
    expect(aliveAfter.statusDetail).toBeUndefined();

    const lostAfter = stores.getSession(lost.id)!;
    expect(lostAfter.status).toBe("error");
    expect(lostAfter.errorCategory).toBe("machine_offline");
    expect(lostAfter.statusDetail).toContain("no longer running on kali-node");

    expect(stores.getSession(settled.id)?.status).toBe("settled");
    expect(reconciliations).toEqual([
      {
        machineId: sock.machineId,
        reattachedSessionIds: [alive.id],
        lostSessionIds: [lost.id],
      },
    ]);
    expect(
      broadcasts.some((e) => e.type === "session.updated" && e.session.id === lost.id),
    ).toBe(true);
  });

  test("node.hello without activeSessionIds leaves existing sessions untouched", () => {
    nodeHub = new NodeHub(stores, wsHub, config);
    const sock = connectNode(nodeHub, tokenId);
    const session = stores.createSessionRecord({
      engagementId,
      machineId: sock.machineId,
      provider: "omp",
      role: "recon",
      title: "Legacy Hello Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(session.id, { status: "working" });

    connectNode(nodeHub, tokenId, sock.machineId);

    expect(stores.getSession(session.id)?.status).toBe("working");
    expect(stores.getSession(session.id)?.errorCategory).toBeUndefined();
  });

  test("extension hash mismatch marks the machine degraded until a verified status arrives", () => {
    nodeHub = new NodeHub(stores, wsHub, config);
    const statuses: Array<{ ok: boolean; expectedHash?: string }> = [];
    nodeHub.setSessionEventHandlers(
      noopSessionHandlers({ onExtensionStatus: (_id, status) => statuses.push(status) }),
    );
    const sock = connectNode(nodeHub, tokenId);

    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.extension.status",
        status: { ok: false, expectedHash: "expected", actualHash: "actual", written: false, detail: "mismatch" },
      }),
    );
    expect(stores.getMachine(sock.machineId)?.status).toBe("degraded");

    // Heartbeats must not silently flip a degraded node back to online.
    nodeHub.handleMessage(sock.ws, JSON.stringify({ type: "node.heartbeat", capabilities: TEST_CAPS }));
    expect(stores.getMachine(sock.machineId)?.status).toBe("degraded");
    expect(broadcasts.some((e) => e.type === "machine.updated" && e.machine.status === "degraded")).toBe(true);

    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({ type: "node.extension.status", status: { ok: true, written: true } }),
    );
    expect(stores.getMachine(sock.machineId)?.status).toBe("online");
    expect(statuses.map((s) => s.ok)).toEqual([false, true]);
  });
});
