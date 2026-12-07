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

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: unknown; method?: string; params?: { name?: string } };
        switch (body.method) {
          case "initialize":
            return jsonRpc(body.id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "burp", version: "1" } });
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

  test("lists tools and calls one", async () => {
    const client = new BurpMcpClient({ url });
    const status = await client.getStatus();
    expect(status.reachable).toBe(true);
    expect(status.toolCount).toBe(2);

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("get_proxy_history");

    const result = (await client.callTool("send_http1_request", { request: "GET / HTTP/1.1" })) as {
      content: Array<{ text: string }>;
    };
    expect(result.content[0]?.text).toBe("called send_http1_request");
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
  });
});

describe("SSE helpers", () => {
  test("parses concatenated SSE frames into JSON-RPC messages", () => {
    const text = [
      "event: endpoint",
      "data: /message?sessionId=abc",
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}',
      "",
    ].join("\n");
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
    expect(targets).toContain("https://api.example.com/v1/users");
    expect(targets).toContain("http://169.254.169.254/latest/meta-data/");
  });

  test("finds a destination in a raw Host header and in bare IPs (SSRF payloads)", () => {
    expect(burpCallTargets({ request: "GET / HTTP/1.1\r\nHost: 169.254.169.254" })).toContain("169.254.169.254");
    expect(burpCallTargets({ target: "10.0.0.5" })).toContain("10.0.0.5");
  });

  test("returns nothing for arguments with no destination", () => {
    expect(burpCallTargets({ index: 0, limit: 10 })).toEqual([]);
  });
});
