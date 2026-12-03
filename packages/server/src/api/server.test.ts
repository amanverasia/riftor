import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

const MOCK_SESSION_AGENT = `
const readline = require("readline");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { model: { provider: "mock", id: "tester" } } }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "req_1", method: "confirm", title: "Out-of-Scope Target", message: "Allow?" }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Approval: " + msg.confirmed }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;

describe("Riftor Control Plane Server (REST + WS + MCP + Approvals)", () => {
  let tmpDir: string;
  let mockScriptPath: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-srv-test-"));
    mockScriptPath = join(tmpDir, "mock-agent.cjs");
    writeFileSync(mockScriptPath, MOCK_SESSION_AGENT, "utf8");
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, init: RequestInit = {}, auth = true) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        ...(auth ? { Authorization: `Bearer ${srv.config.authToken}` } : {}),
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  test("enforces bearer auth and serves public health", async () => {
    const health = await api("/api/health", {}, false);
    expect(health.status).toBe(200);
    const unauth = await api("/api/state", {}, false);
    expect(unauth.status).toBe(401);
  });

  test("performs full engagement, scope, asset, finding, evidence, report, and machine API flow", async () => {
    const createRes = await api("/api/engagements", {
      method: "POST",
      body: JSON.stringify({
        name: "Demo Target",
        scope: {
          target: "demo.example.com",
          inScope: ["*.demo.example.com"],
          outOfScope: ["billing.demo.example.com"],
          mode: "strict",
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const { engagement } = (await createRes.json()) as { engagement: { id: string } };

    const checkRes = await api(`/api/engagements/${engagement.id}/scope/check`, {
      method: "POST",
      body: JSON.stringify({ host: "billing.demo.example.com" }),
    });
    const checkJson = (await checkRes.json()) as { verdict: string };
    expect(checkJson.verdict).toBe("out_of_scope");

    const fRes = await api(`/api/engagements/${engagement.id}/findings`, {
      method: "POST",
      body: JSON.stringify({ title: "Open S3 Bucket", severity: "high", endpoint: "https://assets.demo.example.com" }),
    });
    expect(fRes.status).toBe(201);
    const { finding } = (await fRes.json()) as { finding: { id: string } };

    const evRes = await api(`/api/engagements/${engagement.id}/evidence`, {
      method: "POST",
      body: JSON.stringify({
        findingId: finding.id,
        kind: "http_exchange",
        title: "Bucket listing",
        rawResponse: "<ListBucketResult/>",
      }),
    });
    expect(evRes.status).toBe(201);

    const evList = (await (await api(`/api/engagements/${engagement.id}/evidence`)).json()) as {
      chainValid: boolean;
      evidence: unknown[];
    };
    expect(evList.chainValid).toBe(true);
    expect(evList.evidence).toHaveLength(1);

    const sarifRes = (await (await api(`/api/engagements/${engagement.id}/report?format=sarif`)).json()) as {
      content: string;
    };
    expect(JSON.parse(sarifRes.content).version).toBe("2.1.0");
  });

  test("handles MCP JSON-RPC tools/list and tools/call", async () => {
    const engRes = await api("/api/engagements", {
      method: "POST",
      body: JSON.stringify({ name: "MCP Eng", scope: { target: "mcp.test", inScope: ["mcp.test"], outOfScope: [], mode: "strict" } }),
    });
    const { engagement } = (await engRes.json()) as { engagement: { id: string } };

    const listRes = await api("/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.some((t) => t.name === "riftor_scope_check")).toBe(true);

    const callRes = await api("/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "riftor_scope_check",
          arguments: { engagementId: engagement.id, host: "api.mcp.test" },
        },
      }),
    });
    const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(callJson.result.content[0]?.text).toContain("in_scope");
  });

  test("streams WebSocket snapshot and resolves interactive agent approvals", async () => {
    const engRes = await api("/api/engagements", {
      method: "POST",
      body: JSON.stringify({ name: "Approval Eng", scope: { target: "app.local", inScope: ["app.local"], outOfScope: [], mode: "strict" } }),
    });
    const { engagement } = (await engRes.json()) as { engagement: { id: string } };

    const wsUrl = `${srv.url.replace("http://", "ws://")}/ws?token=${srv.config.authToken}`;
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });
    ws.onmessage = (ev) => {
      events.push(JSON.parse(String(ev.data)) as { type: string });
    };

    const session = await srv.sessionManager.createSession({
      engagementId: engagement.id,
      title: "Mock Approval Session",
      customCommand: { command: process.execPath, args: [mockScriptPath] },
      initialPrompt: "run test",
    });

    // Wait for approval.created event
    for (let i = 0; i < 30; i++) {
      if (events.some((e) => e.type === "approval.created")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const pending = srv.stores.listApprovals("pending").filter((a) => a.sessionId === session.id);
    expect(pending).toHaveLength(1);

    const resolveRes = await api(`/api/approvals/${pending[0]!.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ approved: true, note: "authorized in test" }),
    });
    expect(resolveRes.status).toBe(200);

    for (let i = 0; i < 30; i++) {
      if (srv.stores.listSessionMessages(session.id).some((m) => m.content.includes("Approval: true"))) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const msgs = srv.stores.listSessionMessages(session.id);
    expect(msgs.some((m) => m.content.includes("Approval: true"))).toBe(true);
    ws.close();
  });
});
