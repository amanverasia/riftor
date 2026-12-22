import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig, type RiftorConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { NodeHub } from "./nodeHub.ts";

const CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

function mockSocket(tokenId: string, expiresAt?: number) {
  const sent: string[] = [];
  const closed: Array<{ code: number | undefined; reason: string | undefined }> = [];
  const ws = {
    data: { kind: "node", tokenId, label: "n", expiresAt } as ServerWsData,
    send: (m: string) => void sent.push(m),
    close: (code?: number, reason?: string) => void closed.push({ code, reason }),
  };
  return { ws: ws as unknown as ServerWebSocket<ServerWsData>, sent, closed };
}

describe("node token revocation and expiry", () => {
  let tmpDir: string;
  let config: RiftorConfig;
  let stores: RiftorStores;
  let hub: NodeHub;

  const hello = (sock: ReturnType<typeof mockSocket>) =>
    hub.handleMessage(sock.ws, JSON.stringify({ type: "node.hello", payload: { name: "n", capabilities: CAPS } }));

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-node-revoke-test-"));
    config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    stores = new RiftorStores(openDatabase(config.dbPath), tmpDir);
    hub = new NodeHub(stores, new WsHub(), config, { heartbeatTimeoutMs: 60_000 });
  });

  afterEach(() => {
    hub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("revoking before hello stops the socket joining", () => {
    const token = stores.tokens.createNodeToken({ label: "stolen" }).record;
    const sock = mockSocket(token.id);
    hub.handleOpen(sock.ws);

    // The admin revokes while the socket sits connected without a hello.
    stores.tokens.revokeNodeToken(token.id);
    hello(sock);

    expect(sock.closed).toEqual([{ code: 4003, reason: "Node token revoked" }]);
    expect(sock.sent).toEqual([]);
    expect(stores.tokens.getNodeTokenMachineId(token.id)).toBeUndefined();
    expect(hub.connectedCount).toBe(0);
  });

  test("disconnectByTokenId closes a pre-hello socket and leaves other tokens alone", () => {
    const revoked = stores.tokens.createNodeToken({ label: "revoked" }).record;
    const active = stores.tokens.createNodeToken({ label: "active" }).record;
    const preHello = mockSocket(revoked.id);
    const other = mockSocket(active.id);
    hub.handleOpen(preHello.ws);
    hub.handleOpen(other.ws);

    stores.tokens.revokeNodeToken(revoked.id);
    hub.disconnectByTokenId(revoked.id);

    expect(preHello.closed).toEqual([{ code: 4003, reason: "Node token revoked" }]);
    expect(other.closed).toEqual([]);
    // The other token can still join normally.
    hello(other);
    expect(JSON.parse(other.sent[0]!).type).toBe("ctrl.welcome");
    expect(hub.connectedCount).toBe(1);
  });

  test("revoking a joined node disconnects it and marks the machine offline", () => {
    const token = stores.tokens.createNodeToken({ label: "joined" }).record;
    const sock = mockSocket(token.id);
    hub.handleOpen(sock.ws);
    hello(sock);
    const machineId = JSON.parse(sock.sent[0]!).machineId as string;
    expect(hub.isConnected(machineId)).toBe(true);

    stores.tokens.revokeNodeToken(token.id);
    hub.disconnectByTokenId(token.id);

    expect(sock.closed).toEqual([{ code: 4003, reason: "Node token revoked" }]);
    expect(hub.isConnected(machineId)).toBe(false);
    expect(stores.getMachine(machineId)?.status).toBe("offline");
  });

  test("a connected node is closed when its token expires", async () => {
    const created = stores.tokens.createNodeToken({ label: "short-lived", expiresInHours: 60 / 3_600_000 });
    const expiresAt = Date.parse(created.record.expiresAt!);
    const sock = mockSocket(created.record.id, expiresAt);
    hub.handleOpen(sock.ws);
    hello(sock);
    const machineId = JSON.parse(sock.sent[0]!).machineId as string;
    expect(hub.isConnected(machineId)).toBe(true);

    await Bun.sleep(Math.max(0, expiresAt - Date.now()) + 100);

    expect(sock.closed).toEqual([{ code: 4003, reason: "Node token expired" }]);
    expect(hub.isConnected(machineId)).toBe(false);
    expect(stores.getMachine(machineId)?.status).toBe("offline");
  });

  test("expiring before hello stops the socket joining", () => {
    const token = stores.tokens.createNodeToken({ label: "expired", expiresInHours: 1 }).record;
    const sock = mockSocket(token.id, Date.now() + 60_000);
    hub.handleOpen(sock.ws);
    stores.db
      .query("UPDATE node_tokens SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), token.id);

    hello(sock);

    expect(sock.closed).toEqual([{ code: 4003, reason: "Node token expired" }]);
    expect(sock.sent).toEqual([]);
    expect(hub.connectedCount).toBe(0);
  });

  test("frames from a joined node past its deadline are not acted on", () => {
    const token = stores.tokens.createNodeToken({ label: "frame", expiresInHours: 1 }).record;
    const sock = mockSocket(token.id, Date.now() + 60_000);
    hub.handleOpen(sock.ws);
    hello(sock);
    const machineId = JSON.parse(sock.sent[0]!).machineId as string;
    // Deadline passes without the timer having run (e.g. a stalled loop).
    (sock.ws.data as { expiresAt?: number }).expiresAt = Date.now() - 1;

    hub.handleMessage(sock.ws, JSON.stringify({ type: "node.heartbeat", capabilities: CAPS }));

    expect(sock.closed).toEqual([{ code: 4003, reason: "Node token expired" }]);
    expect(hub.isConnected(machineId)).toBe(false);
  });
});

describe("/ws/node token enforcement", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-ws-node-revoke-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1", telemetry: false });
  }, 30_000);

  afterEach(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("revoking a token closes its pre-hello socket over the wire", async () => {
    const created = srv.stores.tokens.createNodeToken({ label: "wire" });
    const ws = new WebSocket(
      `${srv.url.replace("http", "ws")}/ws/node?token=${encodeURIComponent(created.rawToken)}`,
    );
    const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve, { once: true }));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
    });
    try {
      // Withhold node.hello, then revoke through the API like an admin would.
      const res = await fetch(`${srv.url}/api/nodes/tokens/${created.record.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${srv.config.authToken}` },
      });
      expect(res.status).toBe(200);
      const event = await closed;
      expect(event.code).toBe(4003);
      expect(event.reason).toBe("Node token revoked");
      expect(srv.nodeHub.connectedCount).toBe(0);
    } finally {
      ws.close();
    }
  });
});
