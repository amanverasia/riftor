import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import type { HostAddressResolver, Scope } from "@riftor/contracts";
import { startPinningProxy, type PinningProxy, type PinningProxyDecision, type PinningProxyOptions } from "./pinningProxy.ts";

// Fake public addresses come from the documentation ranges (TEST-NET-2/3).
// They are never dialed for real: the injected dialer reroutes every
// connection to the local upstream server and records the address requested.

interface Upstream {
  port: number;
  connections: number;
  received: string[];
  sockets: Set<net.Socket>;
  close: () => Promise<void>;
}

/** Local upstream: answers HTTP requests with a fixed body, echoes anything else. */
async function startUpstream(): Promise<Upstream> {
  const state: Upstream = {
    port: 0,
    connections: 0,
    received: [],
    sockets: new Set(),
    close: async () => {},
  };
  const server = net.createServer((socket) => {
    state.connections += 1;
    state.sockets.add(socket);
    socket.on("close", () => state.sockets.delete(socket));
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      if (buf.startsWith("GET ") || buf.startsWith("POST ")) {
        if (buf.includes("\r\n\r\n")) {
          state.received.push(buf);
          const body = "hello from upstream";
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
        }
        return;
      }
      // Raw TCP echo for CONNECT tunnels.
      socket.write(chunk);
      buf = "";
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  state.port = typeof addr === "object" && addr ? addr.port : 0;
  state.close = () =>
    new Promise<void>((resolve) => {
      for (const s of state.sockets) s.destroy();
      server.close(() => resolve());
    });
  return state;
}

/** Send raw bytes to the proxy; resolve with everything received until close. */
function rawExchange(port: number, payload: string | string[], opts?: { timeoutMs?: number }): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let out = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(out);
    }, opts?.timeoutMs ?? 3000);
    socket.on("connect", async () => {
      const parts = Array.isArray(payload) ? payload : [payload];
      for (const part of parts) {
        socket.write(part);
        await new Promise((r) => setTimeout(r, 15));
      }
    });
    socket.on("data", (chunk) => {
      out += chunk.toString("latin1");
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

/** Open a CONNECT tunnel; resolve with the connected socket once the 200 arrives. */
function openTunnel(port: number, authority: string): Promise<{ socket: net.Socket; head: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let buf = "";
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end >= 0) {
        socket.removeListener("data", onData);
        resolve({ socket, head: buf.slice(0, end) });
      }
    };
    socket.on("data", onData);
    socket.on("close", () => resolve({ socket, head: buf }));
  });
}

function readOnce(socket: net.Socket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(""), timeoutMs);
    socket.once("data", (chunk) => {
      clearTimeout(timer);
      resolve(chunk.toString("latin1"));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("pinningProxy", () => {
  let upstream: Upstream;
  let proxy: PinningProxy | undefined;
  let dialed: Array<{ host: string; port: number }>;
  let decisions: PinningProxyDecision[];

  beforeEach(async () => {
    upstream = await startUpstream();
    dialed = [];
    decisions = [];
  });

  afterEach(async () => {
    proxy?.close();
    proxy = undefined;
    await upstream.close();
  });

  /** Proxy whose dialer records the vetted address and reroutes to the local upstream. */
  async function startProxy(scope: Scope, resolver: HostAddressResolver, extra?: Partial<PinningProxyOptions>) {
    proxy = await startPinningProxy({
      getScope: () => scope,
      resolver,
      resolveTimeoutMs: 200,
      onDecision: (d) => decisions.push(d),
      dial: ({ host, port }) => {
        dialed.push({ host, port });
        return net.connect({ host: "127.0.0.1", port: upstream.port });
      },
      ...extra,
    });
    return proxy;
  }

  test("listens on loopback with an http:// proxy URL", async () => {
    const p = await startProxy({ target: "x", inScope: ["*"], outOfScope: [], mode: "flexible" }, async () => []);
    expect(p.url).toBe(`http://127.0.0.1:${p.port}`);
    expect(p.port).toBeGreaterThan(0);
  });

  test("DNS rebinding to loopback is refused for CONNECT and absolute-form GET even when the hostname is in-scope", async () => {
    const scope: Scope = { target: "evil.example", inScope: ["evil.example"], outOfScope: [], mode: "strict" };
    // Use the real dialer: a successful dial would genuinely reach 127.0.0.1.
    proxy = await startPinningProxy({
      getScope: () => scope,
      resolver: async () => ["127.0.0.1"],
      onDecision: (d) => decisions.push(d),
    });

    const connectRes = await rawExchange(proxy.port, `CONNECT evil.example:${upstream.port} HTTP/1.1\r\nHost: evil.example\r\n\r\n`);
    expect(connectRes).toStartWith("HTTP/1.1 403");
    expect(connectRes).not.toContain("127.0.0.1"); // internal addresses stay out of the body

    const getRes = await rawExchange(
      proxy.port,
      `GET http://evil.example:${upstream.port}/secret HTTP/1.1\r\nHost: evil.example\r\n\r\n`,
    );
    expect(getRes).toStartWith("HTTP/1.1 403");
    expect(getRes).toContain("X-Content-Type-Options: nosniff");

    expect(upstream.connections).toBe(0);
    expect(decisions.every((d) => !d.allowed && d.status === 403)).toBe(true);
    expect(decisions[0]?.reason).toContain("127.0.0.1");
  });

  test("metadata rebinding and mixed public+private answers are refused", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    const answers: Record<string, string[]> = {
      "meta.acme.test": ["169.254.169.254"],
      "mixed.acme.test": ["203.0.113.5", "10.0.0.8"],
      "v6.acme.test": ["198.51.100.9", "::ffff:127.0.0.1"],
    };
    await startProxy(scope, async (h) => answers[h] ?? []);

    for (const host of Object.keys(answers)) {
      const res = await rawExchange(proxy!.port, `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      expect(res).toStartWith("HTTP/1.1 403");
      const tunnel = await rawExchange(proxy!.port, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      expect(tunnel).toStartWith("HTTP/1.1 403");
    }
    expect(dialed).toEqual([]);
    expect(upstream.connections).toBe(0);
  });

  test("explicitly in-scope loopback IP is reachable via GET and CONNECT, dialing the vetted address", async () => {
    const scope: Scope = { target: "app.test", inScope: ["app.test", "127.0.0.1"], outOfScope: [], mode: "strict" };
    // Real dialer: the vetted address 127.0.0.1 is the actual upstream.
    proxy = await startPinningProxy({
      getScope: () => scope,
      resolver: async (h) => (h === "app.test" ? ["127.0.0.1"] : []),
      onDecision: (d) => decisions.push(d),
    });

    const getRes = await rawExchange(
      proxy.port,
      `GET http://app.test:${upstream.port}/path?q=1 HTTP/1.1\r\nHost: app.test:${upstream.port}\r\n` +
        "Proxy-Connection: keep-alive\r\nProxy-Authorization: Basic ZmFrZTpmYWtl\r\nConnection: keep-alive\r\nX-Test: 1\r\n\r\n",
    );
    expect(getRes).toStartWith("HTTP/1.1 200 OK");
    expect(getRes).toContain("hello from upstream");
    const forwarded = upstream.received[0] ?? "";
    expect(forwarded).toStartWith("GET /path?q=1 HTTP/1.1\r\n");
    expect(forwarded).toContain(`Host: app.test:${upstream.port}`);
    expect(forwarded).toContain("X-Test: 1");
    expect(forwarded).toContain("Connection: close");
    expect(forwarded.toLowerCase()).not.toContain("proxy-connection");
    expect(forwarded.toLowerCase()).not.toContain("proxy-authorization");
    expect(forwarded.toLowerCase()).not.toContain("keep-alive");

    const { socket, head } = await openTunnel(proxy.port, `app.test:${upstream.port}`);
    expect(head).toBe("HTTP/1.1 200 Connection Established");
    const echoed = readOnce(socket);
    socket.write("ping-through-tunnel");
    expect(await echoed).toBe("ping-through-tunnel");
    socket.destroy();

    expect(decisions.filter((d) => d.allowed).map((d) => d.address)).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  test("public resolution is dialed by IP, never by hostname", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    await startProxy(scope, async () => ["203.0.113.10"]);
    const res = await rawExchange(proxy!.port, "GET http://www.acme.test/ HTTP/1.1\r\nHost: www.acme.test\r\n\r\n");
    expect(res).toContain("hello from upstream");
    expect(dialed).toEqual([{ host: "203.0.113.10", port: 80 }]);
  });

  test("resolves exactly once per request and dials the vetted answer even if DNS changes afterwards", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    let calls = 0;
    // First answer public (vetted); any later lookup would rebind to loopback.
    await startProxy(scope, async () => (++calls === 1 ? ["198.51.100.20"] : ["127.0.0.1"]));

    const { socket, head } = await openTunnel(proxy!.port, "app.acme.test:443");
    expect(head).toBe("HTTP/1.1 200 Connection Established");
    socket.destroy();
    expect(calls).toBe(1);
    expect(dialed).toEqual([{ host: "198.51.100.20", port: 443 }]);

    // The next request re-vets and now sees the rebinding answer.
    const second = await rawExchange(proxy!.port, "CONNECT app.acme.test:443 HTTP/1.1\r\n\r\n");
    expect(second).toStartWith("HTTP/1.1 403");
    expect(calls).toBe(2);
    expect(dialed).toHaveLength(1);
  });

  test("resolution failure, exception, or timeout fails closed with 502", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    const resolvers: HostAddressResolver[] = [
      async () => [],
      async () => {
        throw new Error("SERVFAIL");
      },
      () => new Promise<string[]>(() => {}), // never settles -> timeout
    ];
    for (const resolver of resolvers) {
      await startProxy(scope, resolver, { resolveTimeoutMs: 100 });
      const get = await rawExchange(proxy!.port, "GET http://app.acme.test/ HTTP/1.1\r\nHost: app.acme.test\r\n\r\n");
      expect(get).toStartWith("HTTP/1.1 502");
      const tunnel = await rawExchange(proxy!.port, "CONNECT app.acme.test:443 HTTP/1.1\r\n\r\n");
      expect(tunnel).toStartWith("HTTP/1.1 502");
      proxy!.close();
    }
    expect(dialed).toEqual([]);
    expect(upstream.connections).toBe(0);
  });

  test("out-of-scope hosts and unlisted restricted literals are refused", async () => {
    const scope: Scope = {
      target: "*.acme.test",
      inScope: ["*.acme.test"],
      outOfScope: ["payments.acme.test"],
      mode: "flexible",
    };
    await startProxy(scope, async () => ["203.0.113.30"]);
    for (const req of [
      "CONNECT payments.acme.test:443 HTTP/1.1\r\n\r\n",
      "GET http://payments.acme.test/ HTTP/1.1\r\nHost: payments.acme.test\r\n\r\n",
      "CONNECT 127.0.0.1:4777 HTTP/1.1\r\n\r\n",
      "CONNECT [::1]:4777 HTTP/1.1\r\n\r\n",
      "GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n",
      "GET http://localhost:4777/ HTTP/1.1\r\nHost: localhost\r\n\r\n",
    ]) {
      expect(await rawExchange(proxy!.port, req)).toStartWith("HTTP/1.1 403");
    }
    expect(dialed).toEqual([]);
  });

  test("scope getter is consulted per request so scope updates apply immediately", async () => {
    let scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    proxy = await startPinningProxy({
      getScope: () => scope,
      resolver: async () => ["203.0.113.40"],
      dial: ({ host, port }) => {
        dialed.push({ host, port });
        return net.connect({ host: "127.0.0.1", port: upstream.port });
      },
    });
    const { socket, head } = await openTunnel(proxy.port, "app.acme.test:443");
    expect(head).toBe("HTTP/1.1 200 Connection Established");
    socket.destroy();
    scope = { ...scope, outOfScope: ["app.acme.test"] };
    expect(await rawExchange(proxy.port, "CONNECT app.acme.test:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 403");
  });

  test("handles a request head split across writes and forwards trailing body bytes", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    await startProxy(scope, async () => ["203.0.113.50"]);
    const res = await rawExchange(proxy!.port, [
      "POST http://app.acme.test/submit HTTP/1.1\r\nHo",
      "st: app.acme.test\r\nContent-Length: 5\r\n",
      "\r\nabcde",
    ]);
    expect(res).toContain("hello from upstream");
    expect(upstream.received[0]).toStartWith("POST /submit HTTP/1.1\r\n");

    const { socket, head } = await openTunnel(proxy!.port, "app.acme.test:443");
    expect(head).toBe("HTTP/1.1 200 Connection Established");
    socket.destroy();

    // CONNECT head with early tunnel bytes in the same chunk.
    const early = await new Promise<string>((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port: proxy!.port });
      let out = "";
      s.on("connect", () => s.write("CONNECT app.acme.test:443 HTTP/1.1\r\n\r\nEARLY-BYTES"));
      s.on("data", (c) => {
        out += c.toString("latin1");
        if (out.includes("EARLY-BYTES")) {
          s.destroy();
          resolve(out);
        }
      });
      s.on("error", () => resolve(out));
      setTimeout(() => {
        s.destroy();
        resolve(out);
      }, 2000);
    });
    expect(early).toContain("HTTP/1.1 200 Connection Established\r\n\r\nEARLY-BYTES");
  });

  test("rejects oversized heads with 431 and malformed or TLS-origin requests with 400", async () => {
    const scope: Scope = { target: "*", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    await startProxy(scope, async () => ["203.0.113.60"], { maxHeaderBytes: 1024 });

    const big = `GET http://app.acme.test/ HTTP/1.1\r\nX-Pad: ${"a".repeat(4096)}\r\n\r\n`;
    expect(await rawExchange(proxy!.port, big)).toStartWith("HTTP/1.1 431");
    const noTerminator = `GET http://app.acme.test/ HTTP/1.1\r\nX-Pad: ${"a".repeat(4096)}`;
    expect(await rawExchange(proxy!.port, noTerminator)).toStartWith("HTTP/1.1 431");

    for (const bad of [
      "GET /relative HTTP/1.1\r\nHost: app.acme.test\r\n\r\n",
      "GET https://app.acme.test/ HTTP/1.1\r\n\r\n",
      "GET file:///etc/passwd HTTP/1.1\r\n\r\n",
      "CONNECT app.acme.test HTTP/1.1\r\n\r\n",
      "CONNECT app.acme.test:99999 HTTP/1.1\r\n\r\n",
      "garbage\r\n\r\n",
    ]) {
      expect(await rawExchange(proxy!.port, bad)).toStartWith("HTTP/1.1 400");
    }
    expect(dialed).toEqual([]);
  });

  test("close() tears down live tunnels and stops accepting connections", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    await startProxy(scope, async () => ["203.0.113.70"]);
    const { socket, head } = await openTunnel(proxy!.port, "app.acme.test:443");
    expect(head).toBe("HTTP/1.1 200 Connection Established");
    const closedPromise = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    await sleep(20);
    expect(upstream.sockets.size).toBe(1);

    const port = proxy!.port;
    proxy!.close();
    proxy!.close(); // idempotent
    await closedPromise;
    await sleep(20);
    expect(upstream.sockets.size).toBe(0);

    const refused = await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port });
      s.on("connect", () => {
        s.destroy();
        resolve(false);
      });
      s.on("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  test("request body bytes sent while vetting is pending are forwarded intact", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await startProxy(scope, async () => {
      await gate;
      return ["203.0.113.90"];
    });

    const bodyReceived = new Promise<string>((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port: proxy!.port });
      s.on("error", () => {});
      s.on("connect", async () => {
        s.write("CONNECT app.acme.test:443 HTTP/1.1\r\n\r\n");
        await sleep(30);
        s.write("BODY-SENT-DURING-VETTING");
        await sleep(30);
        release!();
      });
      let out = "";
      s.on("data", (c) => {
        out += c.toString("latin1");
        if (out.includes("BODY-SENT-DURING-VETTING")) {
          s.destroy();
          resolve(out);
        }
      });
      setTimeout(() => {
        s.destroy();
        resolve(out);
      }, 2000);
    });
    expect(await bodyReceived).toBe("HTTP/1.1 200 Connection Established\r\n\r\nBODY-SENT-DURING-VETTING");
  });

  test("close() during an in-flight dial settles promptly without leaking the upstream", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    let dialedSocket: net.Socket | undefined;
    await startProxy(scope, async () => ["203.0.113.95"], {
      connectTimeoutMs: 60_000,
      // A socket that never connects (simulates a blackholed address).
      dial: ({ host, port }) => {
        dialed.push({ host, port });
        dialedSocket = new net.Socket();
        return dialedSocket;
      },
    });
    const client = net.connect({ host: "127.0.0.1", port: proxy!.port });
    client.on("error", () => {});
    const clientClosed = new Promise<void>((resolve) => client.on("close", () => resolve()));
    client.on("connect", () => client.write("CONNECT app.acme.test:443 HTTP/1.1\r\n\r\n"));
    for (let i = 0; i < 50 && !dialedSocket; i++) await sleep(10);
    expect(dialed).toHaveLength(1);
    proxy!.close();
    await clientClosed;
    expect(dialedSocket!.destroyed).toBe(true);
  });

  test("upstream connection failure returns 502 without crashing", async () => {
    const scope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    await startProxy(scope, async () => ["203.0.113.80", "203.0.113.81"], {
      // Port 1 on loopback refuses connections.
      dial: ({ host, port }) => {
        dialed.push({ host, port });
        return net.connect({ host: "127.0.0.1", port: 1 });
      },
    });
    const res = await rawExchange(proxy!.port, "CONNECT app.acme.test:443 HTTP/1.1\r\n\r\n");
    expect(res).toStartWith("HTTP/1.1 502");
    // Every vetted address is tried, nothing else.
    expect(dialed.map((d) => d.host)).toEqual(["203.0.113.80", "203.0.113.81"]);
  });
});
