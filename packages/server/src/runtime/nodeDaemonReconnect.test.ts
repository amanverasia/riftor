import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoundedNodeFrameQueue,
  startRiftorNodeDaemon,
  type NodeDaemonHandle,
} from "./nodeDaemon.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("FakeWebSocket is not open");
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  frames(): any[] {
    return this.sent.map((raw) => JSON.parse(raw));
  }

  static last(): FakeWebSocket {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  }
}

const realWebSocket = globalThis.WebSocket;

describe("Node daemon reconnect hardening", () => {
  let daemon: NodeDaemonHandle | undefined;
  let workdir: string;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    workdir = mkdtempSync(join(tmpdir(), "riftor-node-daemon-reconnect-"));
  });

  afterEach(() => {
    setSystemTime();
    daemon?.stop();
    daemon = undefined;
    (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
    rmSync(workdir, { recursive: true, force: true });
  });

  async function startDaemon(maxQueuedFrames?: number, heartbeatMs = 60_000): Promise<FakeWebSocket> {
    daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: "http://127.0.0.1:9",
      token: "rfn_synthetic_test_token",
      name: "reconnect-node",
      workdir,
      heartbeatMs,
      ...(maxQueuedFrames !== undefined ? { maxQueuedFrames } : {}),
    });
    return FakeWebSocket.last();
  }

  test("verifies the extension hash before writing and reports both mismatch and success", async () => {
    const sock = await startDaemon();
    sock.open();
    expect(sock.frames()[0]?.type).toBe("node.hello");

    const extPath = join(workdir, "riftor-extension.mjs");
    writeFileSync(extPath, "existing-bundle");

    const source = "export const marker = 'new-bundle';";
    const actualHash = createHash("sha256").update(source, "utf8").digest("hex");
    const expectedHash = createHash("sha256").update("tampered-bundle", "utf8").digest("hex");

    sock.receive({
      type: "ctrl.welcome",
      machineId: "mch_ext",
      machineName: "reconnect-node",
      extensionBundleSource: source,
      extensionHash: expectedHash,
    });
    await sleep(0);

    expect(readFileSync(extPath, "utf8")).toBe("existing-bundle");
    const mismatch = sock.frames().find((frame) => frame.type === "node.extension.status");
    expect(mismatch.status).toMatchObject({
      ok: false,
      expectedHash,
      actualHash,
      written: false,
    });
    expect(String(mismatch.status.detail)).toContain("hash mismatch");

    sock.receive({
      type: "ctrl.welcome",
      machineId: "mch_ext",
      machineName: "reconnect-node",
      extensionBundleSource: source,
      extensionHash: actualHash,
    });
    await sleep(0);

    expect(readFileSync(extPath, "utf8")).toBe(source);
    const statuses = sock.frames().filter((frame) => frame.type === "node.extension.status");
    expect(statuses[statuses.length - 1].status).toMatchObject({ ok: true, written: true });
  });

  test("replays queued control frames on reconnect and keeps the buffer bounded", async () => {
    const sock = await startDaemon(3);
    sock.open();
    sock.receive({ type: "ctrl.welcome", machineId: "mch_queue", machineName: "reconnect-node" });
    await sleep(0);
    const sentBeforeDrop = sock.sent.length;

    // Simulate a socket that died without its close event firing yet: control
    // messages still arrive, but nothing can be written to the wire.
    sock.readyState = FakeWebSocket.CLOSED;
    for (let i = 0; i < 5; i += 1) {
      sock.receive({
        type: "ctrl.session.prompt",
        requestId: `req_${i}`,
        sessionId: "ses_missing",
        message: "hello",
        steer: false,
      });
    }

    sock.open();
    await sleep(0);
    expect(sock.frames().slice(sentBeforeDrop).map(({ type }) => type)).toEqual(["node.hello"]);
    sock.receive({ type: "ctrl.welcome", machineId: "mch_queue", machineName: "reconnect-node" });
    await sleep(0);

    const replayed = sock.frames().slice(sentBeforeDrop);
    const results = replayed.filter((frame) => frame.type === "node.rpc.result");
    expect(results.map((frame) => frame.requestId)).toEqual(["req_2", "req_3", "req_4"]);
    const warning = replayed.find((frame) => frame.type === "node.warning");
    expect(warning?.warning?.code).toBe("frame_replay_overflow");
  });

  /** Makes the daemon report something, because no such session is running. */
  const ask = (sock: FakeWebSocket, requestId: string) =>
    sock.receive({ type: "ctrl.session.prompt", requestId, sessionId: "ses_missing", message: "hello", steer: false });
  const results = (sock: FakeWebSocket) =>
    sock.frames().filter((frame) => frame.type === "node.rpc.result").map((frame) => frame.requestId);

  async function reconnect(): Promise<FakeWebSocket> {
    const old = FakeWebSocket.last();
    old.close(1006);
    while (FakeWebSocket.last() === old) await sleep(10);
    FakeWebSocket.last().open();
    return FakeWebSocket.last();
  }

  test("repeats what the control plane hasn't received, before anything new", async () => {
    const welcome = { type: "ctrl.welcome", machineId: "mch_1", machineName: "reconnect-node" };
    const first = await startDaemon();
    first.open();
    first.receive({ ...welcome, received: 0 });
    for (const id of ["a", "b", "c"]) ask(first, id);
    const seqOf = (id: string) => first.frames().find((frame) => frame.requestId === id).seq;
    first.receive({ type: "ctrl.received", seq: seqOf("a") });

    const second = await reconnect();
    expect(second.frames()).toMatchObject([{ type: "node.hello", payload: { runId: first.frames()[0].payload.runId } }]);
    ask(second, "d");
    expect(results(second)).toEqual([]);
    // "b" had arrived as well, only the confirmation hadn't.
    second.receive({ ...welcome, received: seqOf("b") });
    expect(results(second)).toEqual(["c", "d"]);
  });

  test("repeats nothing for an older control plane, which can't say what it has received", async () => {
    const welcome = { type: "ctrl.welcome", machineId: "mch_1", machineName: "reconnect-node" };
    const first = await startDaemon();
    first.open();
    first.receive(welcome);
    ask(first, "a");
    const second = await reconnect();
    second.receive(welcome);
    ask(second, "b");
    expect(results(second)).toEqual(["b"]);
  });

  test.each([
    ["gives up a connection if its heartbeats aren't answered", { received: 0 }, FakeWebSocket.CLOSED],
    ["doesn't expect answers from an older control plane", {}, FakeWebSocket.OPEN],
  ])("%s", async (_what, welcome, readyState) => {
    const sock = await startDaemon(undefined, 5);
    const heartbeats = () => sock.frames().filter(({ type }) => type === "node.heartbeat").length;
    const nextHeartbeat = async () => {
      const before = heartbeats();
      while (heartbeats() === before && sock.readyState === FakeWebSocket.OPEN) await sleep(1);
    };
    setSystemTime(1_000_000);
    sock.open();
    sock.receive({ type: "ctrl.welcome", machineId: "mch_1", machineName: "reconnect-node", ...welcome });
    setSystemTime(1_000_015);
    await nextHeartbeat();
    expect(sock.readyState).toBe(FakeWebSocket.OPEN);
    setSystemTime(1_000_016);
    await nextHeartbeat();
    expect(sock.readyState).toBe(readyState);
  });

  test("emits approval_delivery_failed warning instead of throwing when ui_response targets a missing session", async () => {
    const sock = await startDaemon();
    sock.open();
    sock.receive({ type: "ctrl.welcome", machineId: "mch_ui", machineName: "reconnect-node" });
    await sleep(0);

    let unhandled: unknown;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      sock.receive({
        type: "ctrl.session.ui_response",
        sessionId: "ses_missing",
        rpcRequestId: "ui_missing_1",
        confirmed: true,
      });
      await sleep(15);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled).toBeUndefined();
    const warning = sock.frames().find(
      (frame) => frame.type === "node.warning" && frame.warning?.code === "approval_delivery_failed",
    );
    expect(warning?.warning).toMatchObject({
      code: "approval_delivery_failed",
      sessionId: "ses_missing",
    });
    expect(String(warning?.warning?.message)).toContain("ses_missing");
  });
});

describe("BoundedNodeFrameQueue", () => {
  test("caps the buffer and reports evicted frames", () => {
    const queue = new BoundedNodeFrameQueue(2);
    queue.push({ type: "node.rpc.result", requestId: "1", ok: true });
    queue.push({ type: "node.rpc.result", requestId: "2", ok: true });
    queue.push({ type: "node.rpc.result", requestId: "3", ok: true });

    expect(queue.unconfirmed()).toMatchObject([{ requestId: "2", seq: 2 }, { requestId: "3", seq: 3 }]);
    expect(queue.takeDropped()).toEqual({ bySession: {}, machine: 1 });
    expect(queue.takeDropped()).toEqual({ bySession: {}, machine: 0 });
  });

  test("keeps frames until they are confirmed, and goes on counting afterwards", () => {
    const queue = new BoundedNodeFrameQueue();
    for (const type of ["agent_start", "message_end", "agent_end"]) {
      queue.push({ type: "node.session.frame", sessionId: "ses_1", frame: { type } });
    }
    queue.confirm(2);
    expect(queue.unconfirmed()).toMatchObject([{ seq: 3, frame: { type: "agent_end" } }]);
    queue.confirm(3);
    expect(queue.unconfirmed()).toEqual([]);
    expect(queue.push({ type: "node.rpc.result", requestId: "4", ok: true })?.seq).toBe(4);
  });

  test("evicts lower-priority state before critical control frames", () => {
    const queue = new BoundedNodeFrameQueue(1);
    queue.push({
      type: "node.browser.status",
      status: {
        state: "available",
        source: "system",
        canInstall: true,
        warmProcessRunning: false,
        activeContextCount: 0,
      },
    });
    queue.push({
      type: "node.session.ui_request",
      sessionId: "ses_1",
      request: { method: "confirm" },
    });

    expect(queue.unconfirmed().map(({ type }) => type)).toEqual(["node.session.ui_request"]);
    expect(queue.takeDropped().machine).toBe(1);
  });

  test("gives up transcripts before the end of a turn, or the session would seem to work forever", () => {
    const queue = new BoundedNodeFrameQueue(2);
    const push = (sessionId: string, type: string) => queue.push({ type: "node.session.frame", sessionId, frame: { type } });
    push("ses_1", "message_end");
    push("ses_1", "agent_end");
    for (let i = 0; i < 5; i += 1) push("ses_2", "message_end");
    expect(queue.unconfirmed()).toMatchObject([
      { sessionId: "ses_1", frame: { type: "agent_end" } },
      { sessionId: "ses_2", seq: 7 },
    ]);
    expect(queue.takeDropped().bySession).toEqual({ ses_1: 1, ses_2: 4 });
  });

  test("doesn't number frames that aren't worth repeating", () => {
    const queue = new BoundedNodeFrameQueue(10);
    expect(queue.push({ type: "node.session.frame", sessionId: "ses_1", frame: { type: "message_update" } })).toBeNull();
    expect(queue.push({ type: "node.heartbeat" })).toBeNull();
    expect(queue.unconfirmed()).toEqual([]);
    expect(queue.takeDropped()).toEqual({ bySession: {}, machine: 0 });
  });
});
