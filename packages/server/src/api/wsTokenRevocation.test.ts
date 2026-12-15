import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { WsHub, type ServerWsData } from "./wsHub.ts";

function mockSocket(data: ServerWsData) {
  const closeEvents: Array<{ code: number; reason: string }> = [];
  const messages: string[] = [];
  const ws = {
    data,
    send: (message: string) => messages.push(message),
    close: (code: number, reason: string) => closeEvents.push({ code, reason }),
  } as unknown as ServerWebSocket<ServerWsData>;
  return { ws, closeEvents, messages };
}

function accessSocket(tokenId: string, expiresAt?: number) {
  return mockSocket({
    kind: "ui",
    tokenKind: "access",
    principal: { isMaster: false, role: "viewer", label: "Test viewer" },
    tokenId,
    expiresAt,
  });
}

describe("WebSocket token enforcement", () => {
  test("the heartbeat closes tokens at their deadline and reaches every other socket", () => {
    const hub = new WsHub();
    const now = Date.now();
    const expired = accessSocket("tok_expired", now);
    const valid = accessSocket("tok_valid", now + 1);
    const permanent = accessSocket("tok_permanent");
    hub.add(expired.ws);
    hub.add(valid.ws);
    hub.add(permanent.ws);

    const observed: unknown[] = [];
    hub.addListener((event) => observed.push(event));

    hub.heartbeat(now);

    expect(expired.closeEvents).toEqual([{ code: 4001, reason: "Access token expired" }]);
    expect(expired.messages).toEqual([]);
    for (const open of [valid, permanent]) {
      expect(open.closeEvents).toEqual([]);
      expect(open.messages).toEqual(['{"type":"heartbeat"}']);
    }
    expect(hub.clientCount).toBe(2);
    // Keepalives are not activity: the timeline and webhooks must never see them.
    expect(observed).toEqual([]);
  });

  test("broadcast closes an expired socket before sending the frame", () => {
    const hub = new WsHub();
    const expired = accessSocket("tok_expired", Date.now() - 1);
    hub.add(expired.ws);

    hub.broadcast({ type: "engagement.deleted", engagementId: "eng_test" });

    expect(expired.messages).toEqual([]);
    expect(expired.closeEvents).toEqual([{ code: 4001, reason: "Access token expired" }]);
    expect(hub.clientCount).toBe(0);
  });
});

describe("/ws access tokens", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-ws-revoke-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1", telemetry: false });
  }, 30_000);

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function connect(token: string) {
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
    const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve, { once: true }));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("message", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
    });
    return { ws, closed };
  }

  test("revoke closes all sockets for the access token and leaves other credentials connected", async () => {
    const revoked = srv.stores.tokens.createAccessToken({ label: "Revoked viewer", role: "viewer" });
    const active = srv.stores.tokens.createAccessToken({ label: "Active viewer", role: "viewer" });
    const master = await connect(srv.config.authToken);
    const unrelated = await connect(active.rawToken);
    const first = await connect(revoked.rawToken);
    const second = await connect(revoked.rawToken);
    try {
      const res = await fetch(`${srv.url}/api/access/tokens/${revoked.record.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${srv.config.authToken}` },
      });
      expect(res.status).toBe(200);
      expect((await first.closed).reason).toBe("Access token revoked");
      expect((await second.closed).code).toBe(4001);
      expect(master.ws.readyState).toBe(WebSocket.OPEN);
      expect(unrelated.ws.readyState).toBe(WebSocket.OPEN);

      const httpRes = await fetch(`${srv.url}/api/state`, {
        headers: { Authorization: `Bearer ${revoked.rawToken}` },
      });
      expect(httpRes.status).toBe(401);
    } finally {
      first.ws.close();
      second.ws.close();
      unrelated.ws.close();
      master.ws.close();
    }
  });

  test("the heartbeat uses the authenticated token's deadline after upgrade", async () => {
    const token = srv.stores.tokens.createAccessToken({ label: "Expiring viewer", role: "viewer", expiresInHours: 1 });
    const { ws, closed } = await connect(token.rawToken);
    const deadline = Date.parse(token.record.expiresAt!);
    try {
      srv.wsHub.heartbeat(deadline - 1);
      expect(srv.wsHub.clientCount).toBe(1);
      srv.wsHub.heartbeat(deadline);
      expect((await closed).reason).toBe("Access token expired");
    } finally {
      ws.close();
    }
  });
});
