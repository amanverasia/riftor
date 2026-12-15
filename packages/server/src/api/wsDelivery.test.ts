import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const TEXT_FRAME = 0x81;
const COMPRESSED_TEXT_FRAME = 0xc1;

describe("live connections on slow links (#158)", () => {
  const dir = tempDirectory("ws-delivery");
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
    for (let i = 0; i < 30; i++) {
      srv.stores.createEngagement({ name: `Engagement ${i}`, scope: { target: "ws.test", inScope: [], outOfScope: [], mode: "strict" } });
    }
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  /** A WebSocket client that sees frames as they are on the wire, and reads only when told to. */
  async function openSocket() {
    const socket = connect(srv.port, "127.0.0.1");
    socket.on("error", () => {});
    let received: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => { received = Buffer.concat([received, Buffer.from(chunk)]); });
    socket.write(
      [
        `GET /ws?token=${srv.config.authToken} HTTP/1.1`, "Host: localhost", "Upgrade: websocket", "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Extensions: permessage-deflate", "", "",
      ].join("\r\n"),
    );
    /** The next bytes after the handshake or the last call. */
    async function read(): Promise<Buffer> {
      const deadline = Date.now() + 5000;
      for (;;) {
        const start = received.indexOf("\r\n\r\n");
        const frames = start < 0 ? received : received.subarray(start + 4);
        if (frames.length > 0 && (start >= 0 || !received.toString("latin1").startsWith("HTTP/1.1"))) {
          received = Buffer.alloc(0);
          return frames;
        }
        if (Date.now() > deadline) throw new Error("no frame arrived");
        await Bun.sleep(5);
      }
    }
    return { socket, read };
  }

  test("large frames are compressed and small ones are sent as they are", async () => {
    const { socket, read } = await openSocket();
    try {
      const snapshot = await read();
      expect(snapshot[0]).toBe(COMPRESSED_TEXT_FRAME);
      expect(snapshot.length).toBeLessThan(JSON.stringify(srv.stores.listEngagements()).length / 3);

      srv.wsHub.broadcast({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "token" });
      expect((await read())[0]).toBe(TEXT_FRAME);
      srv.wsHub.broadcast({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "token ".repeat(1000) });
      const large = await read();
      expect(large[0]).toBe(COMPRESSED_TEXT_FRAME);
      expect(large.length).toBeLessThan(200);
    } finally {
      socket.destroy();
    }
  });

  test("a client that stops reading is disconnected, not left with missing events", async () => {
    const { socket, read } = await openSocket();
    try {
      await read();
      const clients = srv.wsHub.clientCount;
      socket.pause();
      for (let i = 0; i < 1000 && srv.wsHub.clientCount === clients; i++) {
        const noise = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString("base64");
        srv.wsHub.broadcast({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: noise });
        await Bun.sleep(0);
      }
      expect(srv.wsHub.clientCount).toBe(clients - 1);
    } finally {
      socket.destroy();
    }
  });
});
