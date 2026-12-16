import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities, NodeSessionStartSpec } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig, type RiftorConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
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

function mockSocket(tokenId: string, machineId?: string) {
  const sent: string[] = [];
  const closed: Array<{ code: number | undefined; reason: string | undefined }> = [];
  const ws = {
    data: { kind: "node", tokenId, label: "n", machineId } as ServerWsData,
    send: (m: string) => void sent.push(m),
    close: (code?: number, reason?: string) => void closed.push({ code, reason }),
  };
  return { ws: ws as unknown as ServerWebSocket<ServerWsData>, sent, closed };
}

describe("node protocol trust boundaries", () => {
  let tmpDir: string;
  let config: RiftorConfig;
  let stores: RiftorStores;
  let hub: NodeHub;
  let engagementId: string;
  let tokenA: string;
  let tokenB: string;
  let events: string[];

  const hello = (sock: ReturnType<typeof mockSocket>, payload: unknown) =>
    hub.handleMessage(sock.ws, JSON.stringify({ type: "node.hello", payload }));
  const connect = (tokenId: string, machineId?: string) => {
    const sock = mockSocket(tokenId);
    hello(sock, { machineId, name: "n", capabilities: CAPS });
    const welcome = JSON.parse(sock.sent[0]!) as { machineId: string };
    return { ...sock, machineId: welcome.machineId };
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-node-trust-test-"));
    config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    stores = new RiftorStores(openDatabase(config.dbPath), tmpDir);
    hub = new NodeHub(stores, new WsHub(), config, { heartbeatTimeoutMs: 60_000 });
    engagementId = stores.createEngagement({
      name: "Trust",
      scope: { target: "example.com", inScope: ["*.example.com"], outOfScope: [], mode: "strict" },
    }).id;
    tokenA = stores.tokens.createNodeToken({ label: "a" }).record.id;
    tokenB = stores.tokens.createNodeToken({ label: "b" }).record.id;
    events = [];
    hub.setSessionEventHandlers({
      onFrame: (id) => void events.push(`frame:${id}`),
      onUiRequest: (id) => void events.push(`ui:${id}`),
      onStderr: (id) => void events.push(`stderr:${id}`),
      onExit: (id) => void events.push(`exit:${id}`),
    });
  });

  afterEach(() => {
    hub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const mkSession = (machineId: string) =>
    stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "recon",
      title: "s",
      workdir: "/tmp/eng",
    }).id;

  test("nonsense from a node is logged and ignored, because an error would end Riftor", () => {
    const { ws, machineId } = connect(tokenA);
    const sessionId = mkSession(machineId);
    const textOf = (value: unknown) => (value as { text: string }).text.trim();
    hub.setSessionEventHandlers({
      onFrame: (_id, frame) => events.push(textOf(frame)),
      onUiRequest: (_id, request) => events.push(textOf(request)),
      onStderr: (_id, chunk) => events.push(chunk.trim()),
      onExit: () => {},
    });
    using log = spyOn(console, "error").mockImplementation(() => {});
    for (const frame of [
      { type: "node.session.frame", sessionId },
      { type: "node.session.frame", sessionId, frame: { text: { private: "text" } } },
      { type: "node.session.ui_request", sessionId, request: null },
      { type: "node.session.stderr", sessionId, chunk: 5 },
      { type: "node.warning" },
      { type: "node.extension.status", status: null },
    ]) {
      hub.handleMessage(ws, JSON.stringify(frame));
    }
    const entries = log.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(entries).toHaveLength(6);
    for (const entry of entries) expect(entry).toMatchObject({ event: "unexpected_error", error: "TypeError" });
    expect(entries[0].during).toBe("node.session.frame from a node");
    expect(JSON.stringify(entries)).not.toContain("private");

    hub.handleMessage(ws, JSON.stringify({ type: "node.session.stderr", sessionId, chunk: "still here" }));
    expect(events).toEqual(["still here"]);
  });

  test("a bound token cannot hello as a different machine or supersede its socket", () => {
    const a = connect(tokenA);
    const b = connect(tokenB);
    const evil = mockSocket(tokenB);
    hello(evil, { machineId: a.machineId, name: "evil", capabilities: CAPS });

    expect(evil.closed.length).toBe(1);
    expect(evil.sent.length).toBe(0);
    expect(a.closed.length).toBe(0);
    expect(hub.isConnected(a.machineId)).toBe(true);
    expect(stores.tokens.getNodeTokenMachineId(tokenB)).toBe(b.machineId);
    expect(stores.tokens.getNodeTokenMachineId(tokenA)).toBe(a.machineId);
  });

  test("an unbound token cannot claim a machine bound to another token", () => {
    const a = connect(tokenA);
    const tokenC = stores.tokens.createNodeToken({ label: "c" }).record.id;
    const evil = mockSocket(tokenC);
    hello(evil, { machineId: a.machineId, name: "evil", capabilities: CAPS });
    expect(evil.closed.length).toBe(1);
    expect(a.closed.length).toBe(0);
    expect(stores.tokens.getNodeTokenMachineId(tokenC)).toBeUndefined();
  });

  test("legitimate reconnect with the same token and machine id supersedes only the old socket", () => {
    const first = connect(tokenA);
    const second = mockSocket(tokenA);
    hello(second, { machineId: first.machineId, name: "n", capabilities: CAPS });
    expect(JSON.parse(second.sent[0]!).machineId).toBe(first.machineId);
    expect(first.closed).toEqual([{ code: 4001, reason: "Superseded by reconnect" }]);
    expect(second.closed.length).toBe(0);
    expect(hub.isConnected(first.machineId)).toBe(true);
    // a reconnect without a requested id also resolves to the bound machine
    const third = mockSocket(tokenA);
    hello(third, { name: "n", capabilities: CAPS });
    expect(JSON.parse(third.sent[0]!).machineId).toBe(first.machineId);
  });

  test("malformed hello payloads are rejected without throwing", () => {
    for (const payload of [undefined, null, "x", 5, [], { machineId: 7, capabilities: CAPS }, { name: "n" }, { capabilities: CAPS, activeSessionIds: "nope" }]) {
      const s = mockSocket(tokenA);
      expect(() => hello(s, payload)).not.toThrow();
      expect(s.closed.length).toBe(1);
      expect(s.sent.length).toBe(0);
    }
    expect(stores.tokens.getNodeTokenMachineId(tokenA)).toBeUndefined();
  });

  test("session frames are dropped unless the session belongs to the sending machine", () => {
    const a = connect(tokenA);
    const b = connect(tokenB);
    const own = mkSession(a.machineId);
    const foreign = mkSession(b.machineId);
    const send = (sock: typeof a, sessionId: string) => {
      const msgs = [
        { type: "node.session.frame", sessionId, frame: { type: "x" } },
        { type: "node.session.ui_request", sessionId, request: { id: "1" } },
        { type: "node.session.stderr", sessionId, chunk: "x" },
        { type: "node.session.exit", sessionId, code: 0 },
      ];
      for (const m of msgs) hub.handleMessage(sock.ws, JSON.stringify(m));
    };
    send(a, foreign);
    send(a, "ses_missing");
    expect(events).toEqual([]);
    send(a, own);
    expect(events).toEqual([`frame:${own}`, `ui:${own}`, `stderr:${own}`, `exit:${own}`]);
  });

  test("RPC results are only accepted from the machine the request was sent to", async () => {
    const a = connect(tokenA);
    const b = connect(tokenB);
    const p = hub.startRemoteSession(a.machineId, {} as NodeSessionStartSpec);
    const req = JSON.parse(a.sent[a.sent.length - 1]!) as { requestId: string };
    hub.handleMessage(
      b.ws,
      JSON.stringify({ type: "node.session.started", requestId: req.requestId, ok: true, model: "forged" }),
    );
    let settled = false;
    p.then(() => (settled = true), () => (settled = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    hub.handleMessage(
      a.ws,
      JSON.stringify({ type: "node.session.started", requestId: req.requestId, ok: true, model: "real" }),
    );
    expect((await p).model).toBe("real");
  });
});
