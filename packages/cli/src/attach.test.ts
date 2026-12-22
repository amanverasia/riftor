import { describe, expect, test } from "bun:test";
import type { SessionMessage } from "@riftor/contracts";
import { AttachStream, type AttachSocket, parseAttachEvent } from "./attach.ts";

class FakeSocket implements AttachSocket {
  onmessage: AttachSocket["onmessage"] = null;
  onclose: AttachSocket["onclose"] = null;
  onerror: AttachSocket["onerror"] = null;
  closed = false;
  close(): void {
    this.closed = true;
  }
  send(event: unknown): void {
    this.onmessage?.({ data: typeof event === "string" ? event : JSON.stringify(event) });
  }
}

function message(id: string, content: string, sessionId = "ses_1"): SessionMessage {
  return {
    id,
    sessionId,
    seq: Number(id.replace(/\D/g, "")) || 0,
    role: "assistant",
    kind: "text",
    content,
    createdAt: "2026-12-22T00:00:00.000Z",
  };
}

function approval(id: string, sessionId = "ses_1", status = "pending") {
  return {
    id,
    engagementId: "eng_1",
    sessionId,
    machineId: "mac_1",
    kind: "scope",
    title: `Approval ${id}`,
    message: "May I?",
    details: {},
    status,
    createdAt: "2026-12-22T00:00:00.000Z",
  };
}

function harness(fetchTranscript: () => Promise<SessionMessage[]>) {
  const sockets: FakeSocket[] = [];
  const lines: string[] = [];
  const writes: string[] = [];
  const scheduled: { fn: () => void; delayMs: number }[] = [];
  const stream = new AttachStream({
    sessionId: "ses_1",
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    fetchTranscript,
    write: (text) => writes.push(text),
    log: (line) => lines.push(line),
    schedule: (fn, delayMs) => {
      const entry = { fn, delayMs };
      scheduled.push(entry);
      return () => {
        const index = scheduled.indexOf(entry);
        if (index >= 0) scheduled.splice(index, 1);
      };
    },
  });
  return { stream, sockets, lines, writes, scheduled };
}

describe("parseAttachEvent", () => {
  test("tolerates malformed frames and shape changes", () => {
    expect(parseAttachEvent("not json {")).toBeNull();
    expect(parseAttachEvent("<html>proxy error</html>")).toBeNull();
    expect(parseAttachEvent(JSON.stringify(null))).toBeNull();
    expect(parseAttachEvent(JSON.stringify({ type: "session.message" }))).toBeNull();
    expect(
      parseAttachEvent(JSON.stringify({ type: "session.message", message: { id: 1 } })),
    ).toBeNull();
    expect(
      parseAttachEvent(JSON.stringify({ type: "approval.created", approval: null })),
    ).toBeNull();
    expect(parseAttachEvent(JSON.stringify({ type: "session.delta", sessionId: "s" }))).toBeNull();
    expect(parseAttachEvent(JSON.stringify({ type: "heartbeat" }))).toBeNull();
    expect(parseAttachEvent(JSON.stringify({ type: "future.event", x: 1 }))).toBeNull();
  });

  test("keeps well-formed events and filters bad snapshot approvals", () => {
    const delta = parseAttachEvent(
      JSON.stringify({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "hi" }),
    );
    expect(delta?.type).toBe("session.delta");
    const snapshot = parseAttachEvent(
      JSON.stringify({
        type: "snapshot",
        engagements: [],
        machines: [],
        sessions: [],
        approvals: [approval("apr_1"), { id: 2 }, null],
      }),
    );
    expect(snapshot?.type).toBe("snapshot");
    if (snapshot?.type === "snapshot") {
      expect(snapshot.approvals.map((a) => a.id)).toEqual(["apr_1"]);
    }
  });
});

describe("AttachStream", () => {
  test("buffers events during the transcript fetch and replays them de-duplicated", async () => {
    let resolveTranscript!: (messages: SessionMessage[]) => void;
    const { stream, sockets, lines, writes } = harness(
      () => new Promise((resolve) => (resolveTranscript = resolve)),
    );
    const started = stream.start();
    const socket = sockets[0]!;
    // Snapshot first (as the server sends), then live events in the gap.
    socket.send({
      type: "snapshot",
      engagements: [],
      machines: [],
      sessions: [],
      approvals: [
        approval("apr_1"),
        approval("apr_other", "ses_2"),
        approval("apr_done", "ses_1", "approved"),
      ],
    });
    socket.send({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "streaming" });
    socket.send({ type: "session.message", message: message("msg_2", "already in transcript") });
    socket.send({ type: "session.message", message: message("msg_3", "emitted in the gap") });
    socket.send({ type: "approval.created", approval: approval("apr_1") });
    socket.send({ type: "approval.created", approval: approval("apr_2") });
    socket.send({ type: "approval.resolved", approval: approval("apr_2", "ses_1", "approved") });
    socket.send("garbage frame");
    expect(lines).toEqual([]);

    resolveTranscript([message("msg_1", "first"), message("msg_2", "already in transcript")]);
    await started;

    expect(lines).toEqual([
      "[assistant/text] first",
      "[assistant/text] already in transcript",
      "\n[APPROVAL NEEDED apr_1] Approval apr_1: May I?",
      "",
      "[assistant/text] emitted in the gap",
    ]);
    expect(writes).toEqual(["streaming"]);
    stream.stop();
  });

  test("live events after attach are shown once and malformed frames do not crash", async () => {
    const { stream, sockets, lines } = harness(async () => [message("msg_1", "first")]);
    await stream.start();
    const socket = sockets[0]!;
    socket.send("not json");
    socket.send({ type: "session.message", message: { broken: true } });
    socket.send({ type: "session.message", message: message("msg_2", "live") });
    socket.send({ type: "session.message", message: message("msg_2", "live") });
    socket.send({ type: "approval.created", approval: approval("apr_1") });
    expect(lines).toEqual([
      "[assistant/text] first",
      "",
      "[assistant/text] live",
      "\n[APPROVAL NEEDED apr_1] Approval apr_1: May I?",
    ]);
    stream.stop();
  });

  test("reports a disconnect, reconnects, and resyncs without duplicates", async () => {
    let transcript = [message("msg_1", "first")];
    const { stream, sockets, lines, scheduled } = harness(async () => transcript);
    await stream.start();
    sockets[0]!.onclose?.({ code: 1006 });
    expect(lines.at(-1)).toContain("[disconnected (code 1006) — reconnecting in 1s]");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.delayMs).toBe(1000);

    transcript = [message("msg_1", "first"), message("msg_2", "while away")];
    scheduled[0]!.fn();
    // Let the reconnect's fetch and replay settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sockets).toHaveLength(2);
    expect(lines).toContain("[assistant/text] while away");
    expect(lines.filter((line) => line === "[assistant/text] first")).toHaveLength(1);

    sockets[1]!.send({ type: "session.message", message: message("msg_3", "live again") });
    expect(lines).toContain("[assistant/text] live again");
    stream.stop();
    expect(sockets[1]!.closed).toBe(true);
  });

  test("does not reconnect after a 4001 token close", async () => {
    const { stream, sockets, lines, scheduled } = harness(async () => []);
    await stream.start();
    sockets[0]!.onclose?.({ code: 4001 });
    expect(lines.at(-1)).toContain("access token expired or revoked");
    expect(scheduled).toHaveLength(0);
    stream.stop();
  });

  test("a failed first transcript fetch is fatal and closes the socket", async () => {
    const { stream, sockets, scheduled } = harness(async () => {
      throw new Error("control plane down");
    });
    await expect(stream.start()).rejects.toThrow("control plane down");
    expect(sockets[0]!.closed).toBe(true);
    expect(scheduled).toHaveLength(0);
  });
});
