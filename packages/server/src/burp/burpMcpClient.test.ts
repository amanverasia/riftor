import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BurpMcpClient, burpCallTargets, parseSseMessages } from "./burpMcpClient.ts";

function jsonRpc(id: unknown, result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" },
  });
}

describe("Burp MCP over Streamable HTTP", () => {
  let server: ReturnType<typeof Bun.serve>;
  let url = "";
  let lastInitParams: { clientInfo?: { name?: string; version?: string } } | null = null;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; clientInfo?: { name?: string; version?: string } };
        };
        switch (body.method) {
          case "initialize":
            lastInitParams = body.params ?? null;
            return jsonRpc(body.id, {
              protocolVersion: "2024-11-05",
              capabilities: {},
              serverInfo: { name: "burp", version: "1" },
            });
          case "notifications/initialized":
            return new Response(null, { status: 202 });
          case "tools/list":
            return jsonRpc(body.id, {
              tools: [
                { name: "get_proxy_history", description: "Read proxy history" },
                { name: "send_http1_request", description: "Send a raw request" },
              ],
            });
          case "tools/call":
            return jsonRpc(body.id, {
              content: [{ type: "text", text: `called ${body.params?.name}` }],
              isError: false,
            });
          default:
            return jsonRpc(body.id, {});
        }
      },
    });
    url = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => server.stop(true));

  test("lists tools, calls one, and advertises version 1.11.0", async () => {
    const client = new BurpMcpClient({ url });
    const status = await client.getStatus();
    expect(status.configured).toBe(true);
    expect(status.reachable).toBe(true);
    expect(status.transport).toBe("streamable-http");
    expect(status.toolCount).toBe(2);
    expect(lastInitParams?.clientInfo).toEqual({ name: "riftor", version: "1.11.0" });

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("get_proxy_history");

    const result = (await client.callTool("send_http1_request", { request: "GET / HTTP/1.1" })) as {
      content: Array<{ text: string }>;
    };
    expect(result.content[0]?.text).toBe("called send_http1_request");
    client.close();
  });

  test("an unconfigured client reports not configured instead of throwing", async () => {
    const client = new BurpMcpClient({ url: "" });
    const status = await client.getStatus();
    expect(status.configured).toBe(false);
    expect(status.reachable).toBe(false);
  });

  test("an unreachable server reports the failure", async () => {
    const client = new BurpMcpClient({ url: "http://127.0.0.1:1" });
    const status = await client.getStatus();
    expect(status.reachable).toBe(false);
    expect(status.detail).toBeTruthy();
    client.close();
  });
});

describe("Burp MCP over HTTP+SSE fallback", () => {
  test("falls back to SSE when /mcp returns 404 and exchanges JSON-RPC messages", async () => {
    const encoder = new TextEncoder();
    const sseState: { controller: ReadableStreamDefaultController<Uint8Array> | null } = { controller: null };
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const reqUrl = new URL(req.url);
        if (reqUrl.pathname === "/mcp") {
          return new Response("Not Found", { status: 404 });
        }
        if (reqUrl.pathname === "/sse") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseState.controller = controller;
              controller.enqueue(encoder.encode("event: endpoint\ndata: /message?sessionId=s1\n\n"));
            },
            cancel() {
              sseState.controller = null;
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          });
        }
        if (reqUrl.pathname === "/message" && req.method === "POST") {
          const body = (await req.json()) as { id?: unknown; method?: string; params?: { name?: string } };
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          const result =
            body.method === "initialize"
              ? { protocolVersion: "2024-11-05", capabilities: {} }
              : body.method === "tools/list"
                ? { tools: [{ name: "get_scanner_issues", description: "List scanner issues" }] }
                : { content: [{ type: "text", text: `sse:${body.params?.name}` }] };
          sseState.controller?.enqueue(
            encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`),
          );
          return new Response(null, { status: 202 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const client = new BurpMcpClient({ url: `http://127.0.0.1:${server.port}`, sseTimeoutMs: 2_000 });
    try {
      const status = await client.getStatus();
      expect(status).toEqual({ configured: true, reachable: true, transport: "sse", toolCount: 1 });
      const res = (await client.callTool("get_scanner_issues", {})) as { content: Array<{ text: string }> };
      expect(res.content[0]?.text).toBe("sse:get_scanner_issues");
    } finally {
      client.close();
      try {
        sseState.controller?.close();
      } catch {
        // already closed
      }
      server.stop(true);
    }
  });

  test("ensureSse rejects cleanly on timeout instead of hanging when endpoint event never arrives", async () => {
    const sseState: { controller: ReadableStreamDefaultController<Uint8Array> | null } = { controller: null };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const reqUrl = new URL(req.url);
        if (reqUrl.pathname === "/mcp") {
          return new Response("Not Found", { status: 404 });
        }
        if (reqUrl.pathname === "/sse") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseState.controller = controller;
              controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            },
            cancel() {
              sseState.controller = null;
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const client = new BurpMcpClient({ url: `http://127.0.0.1:${server.port}`, sseTimeoutMs: 150 });
    try {
      const started = Date.now();
      await expect(client.listTools()).rejects.toThrow(/timed out/i);
      expect(Date.now() - started).toBeLessThan(1_500);

      const status = await client.getStatus();
      expect(status.configured).toBe(true);
      expect(status.reachable).toBe(false);
      expect(status.detail).toMatch(/timed out/i);
    } finally {
      client.close();
      try {
        sseState.controller?.close();
      } catch {
        // already closed
      }
      server.stop(true);
    }
  });
});

describe("SSE helpers", () => {
  test("parses concatenated SSE frames (including CRLF) into JSON-RPC messages", () => {
    const text = [
      "event: endpoint",
      "data: /message?sessionId=abc",
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}',
      "",
    ].join("\r\n");
    const msgs = parseSseMessages(text);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.id).toBe(1);
  });
});

describe("scope targets", () => {
  test("finds URLs and bare hosts anywhere in tool arguments", () => {
    const targets = burpCallTargets({
      request: "GET /api HTTP/1.1\r\nHost: app.example.com",
      url: "https://api.example.com/v1/users",
      nested: { list: ["http://169.254.169.254/latest/meta-data/"] },
    });
    expect(targets).toContain("app.example.com");
    expect(targets).toContain("https://api.example.com/v1/users");
    expect(targets).toContain("http://169.254.169.254/latest/meta-data/");
  });

  test("extracts ALL URLs, ALL Host headers, and ALL bare IPv4 literals in a single string", () => {
    const multiUrl = burpCallTargets({
      note: "See https://in.example.com/a and https://evil.example.net/b",
      nestedUrl: "https://in.example.com/proxy?url=http://evil.internal.test/secret",
    });
    expect(multiUrl).toContain("https://in.example.com/a");
    expect(multiUrl).toContain("https://evil.example.net/b");
    expect(multiUrl).toContain("https://in.example.com/proxy?url=");
    expect(multiUrl).toContain("http://evil.internal.test/secret");

    const multiHost = burpCallTargets({
      request: "GET / HTTP/1.1\r\nHost: in.example.com\r\nHost: evil.example.net\r\n\r\n",
    });
    expect(multiHost).toContain("in.example.com");
    expect(multiHost).toContain("evil.example.net");

    const multiIp = burpCallTargets({
      chain: "hop 10.0.0.1 -> 169.254.169.254 -> 127.0.0.1",
    });
    expect(multiIp).toContain("10.0.0.1");
    expect(multiIp).toContain("169.254.169.254");
    expect(multiIp).toContain("127.0.0.1");
  });

  test("extracts loopback targets so routes can enforce scope without exemption", () => {
    const targets = burpCallTargets({
      a: "http://127.0.0.1:4777/api/secrets",
      b: "localhost:4777",
      c: "[::1]:4777",
    });
    expect(targets).toContain("http://127.0.0.1:4777/api/secrets");
    expect(targets).toContain("127.0.0.1");
    expect(targets).toContain("localhost:4777");
    expect(targets).toContain("[::1]:4777");
  });

  test("finds a destination in a raw Host header and in bare IPs (SSRF payloads)", () => {
    expect(burpCallTargets({ request: "GET / HTTP/1.1\r\nHost: 169.254.169.254" })).toContain("169.254.169.254");
    expect(burpCallTargets({ target: "10.0.0.5" })).toContain("10.0.0.5");
  });

  test("returns nothing for arguments with no destination", () => {
    expect(burpCallTargets({ index: 0, limit: 10 })).toEqual([]);
  });
});
