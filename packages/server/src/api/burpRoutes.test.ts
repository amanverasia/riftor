import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_METHODOLOGY_ITEMS } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

const FAKE_BURP_TOKEN = "fake_burp_mcp_token_for_test";

describe("Burp MCP routes, RBAC, secrets masking, and methodology backfill", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let mockBurpServer: ReturnType<typeof Bun.serve>;
  let mockBurpUrl = "";
  let recordedCalls: Array<{ name: string; arguments: Record<string, unknown>; authHeader: string | null }> = [];
  let engAId = "";
  let engBId = "";
  let sessionToken = "";
  let viewerToken = "";
  let scopedOperatorToken = "";
  let savedBurpUrlEnv: string | undefined;
  let savedBurpTokenEnv: string | undefined;

  beforeAll(async () => {
    savedBurpUrlEnv = process.env.BURP_MCP_URL;
    savedBurpTokenEnv = process.env.BURP_MCP_TOKEN;
    delete process.env.BURP_MCP_URL;
    delete process.env.BURP_MCP_TOKEN;

    mockBurpServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const authHeader = req.headers.get("authorization");
        const body = (await req.json()) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock-burp", version: "1" } },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "get_proxy_history", description: "Read proxy history" },
                { name: "send_http1_request", description: "Send raw HTTP/1.1 request" },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          recordedCalls.push({
            name: body.params?.name ?? "",
            arguments: body.params?.arguments ?? {},
            authHeader,
          });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `ok:${body.params?.name}` }],
              isError: false,
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    mockBurpUrl = `http://127.0.0.1:${mockBurpServer.port}`;

    tmpDir = mkdtempSync(join(tmpdir(), "riftor-burp-routes-test-"));
    const tokenPath = join(tmpDir, "session-token");
    const mockScriptPath = join(tmpDir, "mock-session-agent.cjs");
    writeFileSync(
      mockScriptPath,
      `
        const fs = require("node:fs");
        const readline = require("node:readline");
        fs.writeFileSync(${JSON.stringify(tokenPath)}, process.env.RIFTOR_SESSION_TOKEN, { mode: 0o600 });
        process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.type === "get_state") {
            process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
          }
        });
      `,
      { mode: 0o600 },
    );

    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1", hostAddressResolver: async () => ["93.184.215.14"] });

    const engA = srv.stores.createEngagement({
      name: "Acme Scope",
      scope: {
        target: "*.acme.test",
        inScope: ["*.acme.test"],
        outOfScope: ["payments.acme.test"],
        mode: "strict",
      },
    });
    engAId = engA.id;

    const engB = srv.stores.createEngagement({
      name: "Other Scope",
      scope: {
        target: "*.other.test",
        inScope: ["*.other.test"],
        outOfScope: [],
        mode: "strict",
      },
    });
    engBId = engB.id;

    await srv.sessionManager.createSession({
      engagementId: engAId,
      title: "Burp route test session",
      customCommand: { command: process.env.NODE || "node", args: [mockScriptPath] },
    });
    for (let attempt = 0; attempt < 100 && !existsSync(tokenPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sessionToken = readFileSync(tokenPath, "utf8");
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Viewer", role: "viewer" }).rawToken;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({
      label: "Scoped Operator A",
      role: "operator",
      engagementId: engAId,
    }).rawToken;

    const putRes = await api("/api/secrets", srv.config.authToken, {
      method: "PUT",
      body: JSON.stringify({ burpMcpUrl: mockBurpUrl, burpMcpToken: FAKE_BURP_TOKEN }),
    });
    expect(putRes.status).toBe(200);
  }, 20_000);

  afterAll(() => {
    srv?.stop();
    mockBurpServer?.stop(true);
    if (savedBurpUrlEnv === undefined) delete process.env.BURP_MCP_URL;
    else process.env.BURP_MCP_URL = savedBurpUrlEnv;
    if (savedBurpTokenEnv === undefined) delete process.env.BURP_MCP_TOKEN;
    else process.env.BURP_MCP_TOKEN = savedBurpTokenEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    recordedCalls = [];
  });

  async function api(path: string, token: string, init: RequestInit = {}) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  test("agent session token works on /api/agent/burp/* for in-scope targets and stays blocked on /api/burp/*", async () => {
    const blockedStatus = await api("/api/burp/status", sessionToken);
    expect(blockedStatus.status).toBe(403);
    const blockedCall = await api("/api/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({ name: "get_proxy_history", arguments: {} }),
    });
    expect(blockedCall.status).toBe(403);

    const statusRes = await api("/api/agent/burp/status", sessionToken);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { configured: boolean; reachable: boolean; toolCount: number };
    expect(statusJson.configured).toBe(true);
    expect(statusJson.reachable).toBe(true);
    expect(statusJson.toolCount).toBe(2);

    const toolsRes = await api("/api/agent/burp/tools", sessionToken);
    expect(toolsRes.status).toBe(200);
    const toolsJson = (await toolsRes.json()) as { tools: Array<{ name: string }> };
    expect(toolsJson.tools.map((t) => t.name)).toContain("send_http1_request");

    const callRes = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: {
          url: "https://api.acme.test/v1/orders",
          request: "GET /v1/orders HTTP/1.1\r\nHost: api.acme.test\r\n\r\n",
        },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.name).toBe("send_http1_request");
    expect(recordedCalls[0]?.authHeader).toBe(`Bearer ${FAKE_BURP_TOKEN}`);
  });

  test("rejects multi-URL smuggling, metadata IPs, duplicate Host headers, and loopback targets with 403", async () => {
    const multiUrlRes = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: {
          notes: "https://api.acme.test/ok https://evil.outside.test/leak",
        },
      }),
    });
    expect(multiUrlRes.status).toBe(403);
    expect(recordedCalls).toHaveLength(0);

    const metadataRes = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: {
          request:
            "GET https://api.acme.test/proxy?next=http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: api.acme.test",
        },
      }),
    });
    expect(metadataRes.status).toBe(403);
    expect(recordedCalls).toHaveLength(0);

    const dupHostRes = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: {
          request: "GET / HTTP/1.1\r\nHost: api.acme.test\r\nHost: payments.acme.test\r\n\r\n",
        },
      }),
    });
    expect(dupHostRes.status).toBe(403);
    expect(recordedCalls).toHaveLength(0);

    const loopbackIpRes = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: { url: "http://127.0.0.1:4777/api/secrets" },
      }),
    });
    expect(loopbackIpRes.status).toBe(403);
    expect(recordedCalls).toHaveLength(0);

    const loopbackHostRes = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: { url: "http://localhost:4777/api/secrets" },
      }),
    });
    expect(loopbackHostRes.status).toBe(403);
    expect(recordedCalls).toHaveLength(0);
  });

  test("enforces viewer read-only RBAC and strict engagement pinning", async () => {
    const viewerStatus = await api("/api/burp/status", viewerToken);
    expect(viewerStatus.status).toBe(200);

    const viewerCall = await api("/api/burp/call", viewerToken, {
      method: "POST",
      body: JSON.stringify({ name: "get_proxy_history", engagementId: engAId, arguments: {} }),
    });
    expect(viewerCall.status).toBe(403);

    const viewerAgentCall = await api("/api/agent/burp/call", viewerToken, {
      method: "POST",
      body: JSON.stringify({ name: "get_proxy_history", engagementId: engAId, arguments: {} }),
    });
    expect(viewerAgentCall.status).toBe(403);

    const sessionOverride = await api("/api/agent/burp/call", sessionToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        engagementId: engBId,
        arguments: { url: "https://app.other.test/secret" },
      }),
    });
    expect(sessionOverride.status).toBe(403);

    const opOverride = await api("/api/burp/call", scopedOperatorToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        engagementId: engBId,
        arguments: { url: "https://app.other.test/secret" },
      }),
    });
    expect(opOverride.status).toBe(403);

    const opAgentOverride = await api("/api/agent/burp/call", scopedOperatorToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        engagementId: engBId,
        arguments: { url: "https://app.other.test/secret" },
      }),
    });
    expect(opAgentOverride.status).toBe(403);

    // Omitting engagementId still enforces the pinned engagement's scope (Eng A).
    const opImplicitWrongScope = await api("/api/burp/call", scopedOperatorToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: { url: "https://app.other.test/secret" },
      }),
    });
    expect(opImplicitWrongScope.status).toBe(403);
    expect(recordedCalls).toHaveLength(0);

    const opImplicitRightScope = await api("/api/burp/call", scopedOperatorToken, {
      method: "POST",
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: { url: "https://api.acme.test/ok" },
      }),
    });
    expect(opImplicitRightScope.status).toBe(200);
    expect(recordedCalls).toHaveLength(1);
  });

  test("masks burpMcpToken in GET /api/secrets, restricts /api/secrets to admin, and supports clearing config live", async () => {
    try {
      expect((await api("/api/secrets", viewerToken)).status).toBe(403);
      expect((await api("/api/secrets", scopedOperatorToken)).status).toBe(403);
      expect((await api("/api/secrets", sessionToken)).status).toBe(403);

      const getRes = await api("/api/secrets", srv.config.authToken);
      expect(getRes.status).toBe(200);
      const rawText = await getRes.text();
      expect(rawText).not.toContain(FAKE_BURP_TOKEN);
      const secretsMeta = JSON.parse(rawText) as {
        burpMcpUrl?: string;
        burpMcpTokenConfigured?: boolean;
        burpMcpToken?: string;
      };
      expect(secretsMeta.burpMcpUrl).toBe(mockBurpUrl);
      expect(secretsMeta.burpMcpTokenConfigured).toBe(true);
      expect(secretsMeta.burpMcpToken).toBeUndefined();

      const clearRes = await api("/api/secrets", srv.config.authToken, {
        method: "PUT",
        body: JSON.stringify({ burpMcpUrl: "", burpMcpToken: "" }),
      });
      expect(clearRes.status).toBe(200);

      const afterClear = (await (await api("/api/secrets", srv.config.authToken)).json()) as {
        burpMcpUrl?: string;
        burpMcpTokenConfigured?: boolean;
      };
      expect(afterClear.burpMcpUrl).toBeUndefined();
      expect(afterClear.burpMcpTokenConfigured).toBe(false);

      const liveStatus = (await (await api("/api/burp/status", srv.config.authToken)).json()) as {
        configured: boolean;
        reachable: boolean;
      };
      expect(liveStatus.configured).toBe(false);
      expect(liveStatus.reachable).toBe(false);
    } finally {
      await api("/api/secrets", srv.config.authToken, {
        method: "PUT",
        body: JSON.stringify({ burpMcpUrl: mockBurpUrl, burpMcpToken: FAKE_BURP_TOKEN }),
      });
    }
  });

  test("syncMethodologyDefaults backfills new items on server startup while preserving existing checked state and notes", async () => {
    const backfillDir = mkdtempSync(join(tmpdir(), "riftor-meth-backfill-"));
    let firstSrv: RiftorServerHandle | undefined;
    let restartedSrv: RiftorServerHandle | undefined;
    try {
      firstSrv = await startRiftorServer({ dataDir: backfillDir, port: 0, host: "127.0.0.1" });
      const eng = firstSrv.stores.createEngagement({
        name: "Legacy Engagement",
        scope: { target: "legacy.test", inScope: ["legacy.test"], outOfScope: [], mode: "strict" },
      });

      const allItems = firstSrv.stores.listMethodology(eng.id);
      const kept = allItems.slice(0, 3);
      const keptIds = new Set(kept.map((item) => item.id));
      for (const item of allItems) {
        if (!keptIds.has(item.id)) {
          firstSrv.stores.db.query("DELETE FROM methodology_items WHERE id = ?").run(item.id);
        }
      }
      firstSrv.stores.toggleMethodology(eng.id, kept[0]!.id, true, "verified manually");
      firstSrv.stores.toggleMethodology(eng.id, kept[1]!.id, false, "in progress");
      expect(firstSrv.stores.listMethodology(eng.id)).toHaveLength(3);

      firstSrv.stop();
      firstSrv = undefined;

      restartedSrv = await startRiftorServer({ dataDir: backfillDir, port: 0, host: "127.0.0.1" });
      const backfilled = restartedSrv.stores.listMethodology(eng.id);
      expect(backfilled).toHaveLength(DEFAULT_METHODOLOGY_ITEMS.length);

      const firstItem = backfilled.find((item) => item.name === kept[0]!.name);
      expect(firstItem?.checked).toBe(true);
      expect(firstItem?.notes).toBe("verified manually");

      const secondItem = backfilled.find((item) => item.name === kept[1]!.name);
      expect(secondItem?.checked).toBe(false);
      expect(secondItem?.notes).toBe("in progress");

      expect(restartedSrv.stores.syncMethodologyDefaults(eng.id)).toBe(0);
    } finally {
      restartedSrv?.stop();
      firstSrv?.stop();
      rmSync(backfillDir, { recursive: true, force: true });
    }
  }, 15_000);
});
