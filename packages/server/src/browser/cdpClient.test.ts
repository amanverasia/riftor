import { afterEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { CdpClient } from "./cdpClient.ts";

describe("CdpClient", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;

  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  test("correlates request IDs, routes flat session events, and handles errors and close", async () => {
    const serverSockets = new Set<ServerWebSocket<unknown>>();
    let respondNext = true;

    server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("Upgrade required", { status: 400 });
      },
      websocket: {
        open(ws) {
          serverSockets.add(ws);
        },
        close(ws) {
          serverSockets.delete(ws);
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
            sessionId?: string;
          };
          if (!respondNext) return;

          if (msg.method === "Fail.method") {
            ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "boom" } }));
            return;
          }

          ws.send(
            JSON.stringify({
              id: msg.id,
              result: { echoMethod: msg.method, sessionId: msg.sessionId ?? null, params: msg.params ?? {} },
            }),
          );

          if (msg.method === "Emit.events") {
            ws.send(JSON.stringify({ method: "Global.ping", params: { n: 1 } }));
            ws.send(JSON.stringify({ method: "Page.loadEventFired", sessionId: "ses_1", params: { ts: 100 } }));
            ws.send(JSON.stringify({ method: "Page.loadEventFired", sessionId: "ses_2", params: { ts: 200 } }));
          }
        },
      },
    });

    const client = await CdpClient.connect(`ws://127.0.0.1:${server.port}/cdp`, { timeoutMs: 400 });
    expect(client.isOpen()).toBe(true);

    const globalEvents: Array<Record<string, unknown>> = [];
    const ses1Events: Array<Record<string, unknown>> = [];
    const ses2Events: Array<Record<string, unknown>> = [];
    let closedCount = 0;

    client.on("Global.ping", (p) => globalEvents.push(p));
    client.onSession("ses_1", "Page.loadEventFired", (p) => ses1Events.push(p));
    client.onSession("ses_2", "Page.loadEventFired", (p) => ses2Events.push(p));
    client.onClose(() => {
      closedCount += 1;
    });

    const res1 = await client.send("Target.getTargets", { filter: "page" });
    expect(res1.echoMethod).toBe("Target.getTargets");
    expect(res1.sessionId).toBeNull();

    const res2 = await client.send("Emit.events", {}, "ses_1");
    expect(res2.sessionId).toBe("ses_1");
    await new Promise((r) => setTimeout(r, 30));

    expect(globalEvents).toEqual([{ n: 1 }]);
    expect(ses1Events).toEqual([{ ts: 100 }]);
    expect(ses2Events).toEqual([{ ts: 200 }]);

    await expect(client.send("Fail.method")).rejects.toThrow(/boom/);

    client.removeSessionListeners("ses_1");
    await client.send("Emit.events");
    await new Promise((r) => setTimeout(r, 30));
    expect(ses1Events).toHaveLength(1);
    expect(ses2Events).toHaveLength(2);

    // Timeout test
    respondNext = false;
    await expect(client.send("Slow.method", undefined, undefined, 80)).rejects.toThrow(/timeout/i);

    // In-flight rejection on close
    const pending = client.send("Never.replies", undefined, undefined, 5_000);
    client.close();
    await expect(pending).rejects.toThrow(/closed/i);
    expect(client.isOpen()).toBe(false);
    expect(closedCount).toBe(1);
  });
});
