import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import {
  nodeWsHeaders,
  nodeWsUrl,
  startRiftorNodeDaemon,
  type NodeDaemonHandle,
} from "./nodeDaemon.ts";

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    readonly url: string,
    readonly init: unknown,
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("FakeWebSocket is not open");
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  }

  static last(): FakeWebSocket {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  }
}

const realWebSocket = globalThis.WebSocket;
const SYNTHETIC_NODE_TOKEN = "rfn_synthetic_transport_token";

describe("node daemon token transport", () => {
  let daemon: NodeDaemonHandle | undefined;
  let workdir: string;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    workdir = mkdtempSync(join(tmpdir(), "riftor-node-token-transport-"));
  });

  afterEach(() => {
    daemon?.stop();
    daemon = undefined;
    (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
    rmSync(workdir, { recursive: true, force: true });
  });

  test("socket URL carries no token; the token is sent in the Authorization header", async () => {
    daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: "http://127.0.0.1:9",
      token: SYNTHETIC_NODE_TOKEN,
      name: "transport-node",
      workdir,
      heartbeatMs: 60_000,
    });
    const sock = FakeWebSocket.last();
    expect(sock.url).toBe("ws://127.0.0.1:9/ws/node");
    expect(sock.url).not.toContain(SYNTHETIC_NODE_TOKEN);
    expect(sock.url).not.toContain("token=");
    expect(sock.init).toEqual({
      headers: { Authorization: `Bearer ${SYNTHETIC_NODE_TOKEN}` },
    });
    // Daemon startup probes the local machine, which can be slow locally.
  }, 60_000);

  test("url/header helpers build the token-free socket address", () => {
    expect(nodeWsUrl("ws://127.0.0.1:4777")).toBe("ws://127.0.0.1:4777/ws/node");
    expect(nodeWsUrl("wss://node.example.ts.net/")).toBe("wss://node.example.ts.net/ws/node");
    expect(nodeWsHeaders(SYNTHETIC_NODE_TOKEN)).toEqual({
      Authorization: `Bearer ${SYNTHETIC_NODE_TOKEN}`,
    });
  });
});

describe("node daemon connects to a live control plane with header auth", () => {
  let srv: RiftorServerHandle;
  let tmpDir: string;
  let daemon: NodeDaemonHandle | undefined;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-node-header-auth-"));
    srv = await startRiftorServer({
      dataDir: tmpDir,
      port: 0,
      host: "127.0.0.1",
      authToken: "synthetic-master-token-for-tests",
      telemetry: false,
    });
  }, 60_000);

  afterEach(() => {
    daemon?.stop();
    daemon = undefined;
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("daemon authenticates over /ws/node without ?token= in the URL", async () => {
    const res = await fetch(`${srv.url}/api/nodes/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.config.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "header-auth-node", expiresInHours: 1 }),
    });
    expect(res.status).toBe(201);
    const { rawToken } = (await res.json()) as { rawToken: string };

    daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: srv.url,
      token: rawToken,
      name: "header-auth-node",
      workdir: join(tmpDir, "node-home"),
      heartbeatMs: 5_000,
    });
    const machineId = await daemon.waitConnected(10_000);
    expect(machineId.startsWith("mch_")).toBe(true);
    expect(srv.stores.getMachine(machineId)?.status).toBe("online");
  }, 60_000);
});
