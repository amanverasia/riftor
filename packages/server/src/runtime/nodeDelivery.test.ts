import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import { join } from "node:path";
import {
  type ControlToNodeFrame,
  MAX_NODE_FRAME_BYTES,
  type MachineCapabilities,
  type NodeToControlFrame,
} from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { BrowserManager } from "../browser/browserManager.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { ExpectedError } from "../expectedError.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { fullDiskError } from "../test/fullDisk.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";
import { NodeHub } from "./nodeHub.ts";

describe("nothing gets lost if the connection of a node dies without anyone noticing", () => {
  let dir: ReturnType<typeof tempDirectory>;
  let agent: ReturnType<typeof installFakeAgent>;
  let srv: RiftorServerHandle;
  let node: NodeDaemonHandle;
  let relay: net.Server;
  let machineId: string;
  let sessionId: string;
  /** The connections so far, and what still gets through on them. */
  let lines: Array<{ toRiftor: boolean; toNode: boolean }>;

  async function until(condition: () => unknown): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  const pending = () => srv.stores.listApprovals("pending").find((approval) => approval.sessionId === sessionId);
  const status = () => srv.stores.getSession(sessionId)?.status;

  /** From now on, everything in this direction disappears, and nobody is told. New connections work. */
  function lose(...directions: Array<"toRiftor" | "toNode">): void {
    for (const line of lines) for (const direction of directions) line[direction] = false;
  }

  beforeEach(async () => {
    dir = tempDirectory("node-delivery");
    agent = installFakeAgent(dir.path);
    srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
    lines = [];
    relay = net.createServer((fromNode) => {
      const line = { toRiftor: true, toNode: true };
      lines.push(line);
      const toRiftor = net.connect(srv.port, "127.0.0.1");
      fromNode.on("data", (data) => line.toRiftor && toRiftor.write(data));
      toRiftor.on("data", (data) => line.toNode && fromNode.write(data));
      fromNode.on("close", () => line.toRiftor && toRiftor.destroy());
      toRiftor.on("close", () => line.toNode && fromNode.destroy());
      for (const socket of [fromNode, toRiftor]) socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    node = await startRiftorNodeDaemon({
      controlPlaneUrl: `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`,
      token: srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken,
      name: "kali", workdir: join(dir.path, "node"), heartbeatMs: 50,
    });
    machineId = await node.waitConnected();
    const engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    // With the short heartbeat, a slow computer can pause long enough for the node to take the
    // connection for dead while the session starts. It connects again, but the start has failed.
    for (let attempt = 1; ; attempt++) {
      await until(() => srv.nodeHub.isConnected(machineId));
      // Each connection reports the capabilities again, without the fake agent.
      const { capabilities } = srv.stores.getMachine(machineId)!;
      srv.stores.updateMachineProbe(machineId, "online", { ...capabilities, providers: { omp: agent.path } });
      try {
        sessionId = (await srv.sessionManager.createSession({ engagementId, machineId, title: "Recon" })).id;
        break;
      } catch (error) {
        if (attempt === 3 || !(error instanceof ExpectedError && error.statusCode === 503)) throw error;
      }
    }
  });

  afterEach(() => {
    node.stop();
    srv.stop();
    relay.close();
    dir.remove();
  });

  test("neither the agent's question, nor the answer, nor the end of its turn", async () => {
    // The prompt still arrives, but not what the agent says then.
    lose("toRiftor");
    await srv.sessionManager.sendPrompt(sessionId, "Go").catch(() => {});
    await until(pending);

    lose("toNode");
    srv.sessionManager.resolveApproval(pending()!.id, { approved: true });
    expect(status()).toBe("working");
    await until(() => status() === "idle");
    expect(srv.stores.listApprovals("pending")).toEqual([]);
    expect(srv.stores.listApprovals()).toHaveLength(1);
  });

  test("nor why the agent ended", async () => {
    lose("toRiftor", "toNode");
    process.kill(agent.of(sessionId).pid, "SIGKILL");
    await until(() => status() === "error");
    expect(srv.stores.getSession(sessionId)?.statusDetail).toBe("The agent exited with code 137");
  });
});

// With the normal heartbeat. With a short one, a slow computer takes the connection for dead during the transfer.
test("a result that is too large doesn't cost the connection, or the node would send it again forever", async () => {
  const dir = tempDirectory("large-result");
  const srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
  const notices: string[] = [];
  const node = await startRiftorNodeDaemon({
    controlPlaneUrl: srv.url, token: srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken,
    name: "kali", workdir: join(dir.path, "node"), onNotice: (notice) => notices.push(notice),
  });
  try {
    const machineId = await node.waitConnected();
    const image = (bytes: number) => ({ image: "x".repeat(bytes) });
    const screenshot = () => srv.nodeHub.sendBrowserRpc<{ image: string }>(machineId, "screenshot");
    using rpc = spyOn(BrowserManager.prototype, "handleRpc");
    rpc.mockResolvedValueOnce(image(MAX_NODE_FRAME_BYTES));
    await expect(screenshot()).rejects.toThrow("The result is larger than 16 MB");
    rpc.mockResolvedValueOnce(image(MAX_NODE_FRAME_BYTES - 1_000));
    expect((await screenshot()).image).toHaveLength(MAX_NODE_FRAME_BYTES - 1_000);
    expect(notices).toEqual([]);
  } finally {
    node.stop();
    srv.stop();
    dir.remove();
  }
});

describe("numbered frames", () => {
  const capabilities: MachineCapabilities = {
    hostname: "kali", os: "linux", isKali: true, providers: {}, tools: [], wordlists: [], caidoDetected: false,
  };
  let dir: ReturnType<typeof tempDirectory>;
  let stores: RiftorStores;
  let hub: NodeHub;
  let tokenId: string;
  let machineId: string;
  let sessionId: string;
  let handled: string[];
  let failure: Error | undefined;

  /** Riftor starts, on the same database as before. */
  function boot(): void {
    const config = loadConfig({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
    stores = new RiftorStores(openDatabase(config.dbPath), dir.path);
    hub = new NodeHub(stores, new WsHub(), config);
    hub.setSessionEventHandlers({
      onFrame: (_id, frame) => {
        if (failure) throw failure;
        handled.push(String(frame.text));
      },
      onUiRequest: () => {}, onStderr: () => {}, onExit: () => {},
    });
  }

  function connect(runId: string | undefined, extra: object = {}) {
    const received: ControlToNodeFrame[] = [];
    const closed: number[] = [];
    const ws = {
      data: { kind: "node", tokenId, label: "kali" }, close: (code: number) => closed.push(code),
      send: (message: string) => received.push(JSON.parse(message)),
    } as unknown as ServerWebSocket<ServerWsData>;
    const send = (frame: NodeToControlFrame) => hub.handleMessage(ws, JSON.stringify(frame));
    send({ type: "node.hello", payload: { name: "kali", capabilities, ...(runId ? { runId } : {}), ...extra } });
    return {
      received,
      closed,
      send,
      say: (seq: number, text = `${runId} ${seq}`) =>
        send({ type: "node.session.frame", sessionId, seq, frame: { type: "message_end", text } }),
      /** What it was told about its frames, from the welcome on. */
      confirmed: () =>
        received.flatMap((frame) => (frame.type === "ctrl.received" ? [frame.seq] : frame.type === "ctrl.welcome" ? [frame.received] : [])),
      answers: () => received.filter((frame) => frame.type === "ctrl.session.ui_response"),
    };
  }

  beforeEach(() => {
    dir = tempDirectory("numbered-frames");
    handled = [];
    failure = undefined;
    boot();
    tokenId = stores.tokens.createNodeToken({ label: "kali" }).record.id;
    connect("first");
    machineId = stores.listMachines().find(({ kind }) => kind === "remote_daemon")!.id;
    const engagementId = stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    sessionId = stores.createSessionRecord({
      engagementId, machineId, provider: "omp", role: "recon", title: "Recon", workdir: "/tmp",
    }).id;
  });

  afterEach(() => {
    hub.disconnectAll();
    stores.db.close();
    dir.remove();
  });

  test("are handled once, even if the node sends them again after a restart of Riftor", () => {
    const before = connect("first");
    for (const seq of [1, 2]) before.say(seq);
    hub.disconnectAll();
    stores.db.close();
    boot();
    const after = connect("first");
    expect(after.confirmed()).toEqual([2]);
    for (const seq of [2, 3, 3]) after.say(seq);
    expect(handled).toEqual(["first 1", "first 2", "first 3"]);

    // A daemon that was restarted counts from the beginning.
    const restarted = connect("second");
    expect(restarted.confirmed()).toEqual([0]);
    restarted.say(1);
    expect(handled.at(-1)).toBe("second 1");
  });

  test("are sent again if they couldn't be saved, but not if they are nonsense", () => {
    using _log = spyOn(console, "error").mockImplementation(() => {});
    const daemon = connect("first");
    daemon.say(1);
    failure = new TypeError("undefined is not an object");
    daemon.say(2);
    failure = fullDiskError();
    daemon.say(3);
    expect(daemon.closed).toEqual([1011]);
    expect(hub.isConnected(machineId)).toBe(false);
    // Whatever was already on its way must wait for its turn.
    failure = undefined;
    daemon.say(4);

    const again = connect("first");
    expect(again.confirmed()).toEqual([2]);
    for (const seq of [3, 4]) again.say(seq);
    expect(handled).toEqual(["first 1", "first 3", "first 4"]);
  });

  test("are confirmed with every heartbeat, and earlier if there are many", () => {
    const daemon = connect("first");
    daemon.say(1);
    daemon.send({ type: "node.heartbeat" });
    for (let seq = 2; seq <= 60; seq += 1) daemon.say(seq);
    expect(daemon.confirmed()).toEqual([0, 1, 50]);
  });

  test("aren't expected from older nodes, which wouldn't understand a confirmation", () => {
    const older = connect(undefined);
    older.send({ type: "node.session.frame", sessionId, frame: { text: "hello" } });
    older.send({ type: "node.session.frame", sessionId, frame: { text: "hello" } });
    older.send({ type: "node.heartbeat" });
    expect(handled).toEqual(["hello", "hello"]);
    expect(older.confirmed()).toEqual([undefined]);
  });

  test("don't fail for a machine that was removed while its node was connected", () => {
    const daemon = connect("first");
    stores.deleteMachine(machineId);
    expect(() => daemon.say(1)).not.toThrow();
  });

  test("an answer is sent again until the node confirms it, unless its session has ended", () => {
    const active = { activeSessionIds: [sessionId] };
    const first = connect("first", active);
    hub.sendRemoteUiResponse(machineId, sessionId, "confirm-1", { confirmed: true });
    const [answer] = first.answers();
    expect(answer).toMatchObject({ sessionId, rpcRequestId: "confirm-1", confirmed: true });

    const second = connect("first", active);
    expect(second.answers()).toEqual([answer!]);
    second.send({ type: "node.rpc.result", seq: 1, requestId: answer!.requestId!, ok: true });
    expect(connect("first", active).answers()).toEqual([]);

    hub.sendRemoteUiResponse(machineId, sessionId, "confirm-2", { confirmed: true });
    expect(connect("first", { activeSessionIds: [] }).answers()).toEqual([]);
    expect(connect("first", active).answers()).toEqual([]);
  });

  test("a session shows that it's working if it still is after a long outage", () => {
    const blocked = { status: "blocked", errorCategory: "machine_offline", connectionWarning: "machine_offline" } as const;
    for (const [workingSessionIds, status] of [[[sessionId], "working"], [[], "idle"]] as const) {
      stores.updateSessionState(sessionId, blocked);
      connect("first", { activeSessionIds: [sessionId], workingSessionIds });
      expect(stores.getSession(sessionId)).toMatchObject({ status });
      expect(stores.getSession(sessionId)?.connectionWarning).toBeUndefined();
    }
  });
});
