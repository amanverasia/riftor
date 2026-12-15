import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorNodeDaemon, startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { parseTailscaleStatusOutput } from "../network/tailscale.ts";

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

const MOCK_OMP_SHIM = `#!${process.execPath}
const readline = require("readline");
let curProvider = "openai-codex";
let curModel = "gpt-5.4";
let curThinking = "medium";

process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { provider: curProvider, id: curModel }, thinkingLevel: curThinking },
    }) + "\\n");
  } else if (msg.type === "get_available_models") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { provider: "openai-codex", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
          { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false },
        ],
      },
    }) + "\\n");
  } else if (msg.type === "set_model") {
    curProvider = msg.provider;
    curModel = msg.modelId;
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "set_model", success: true, data: {} }) + "\\n");
  } else if (msg.type === "set_thinking_level") {
    curThinking = msg.level;
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "set_thinking_level", success: true, data: {} }) + "\\n");
  } else if (msg.type === "get_session_stats") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_session_stats", success: true, data: { cost: { total: 0 } } }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    const text = String(msg.message || "");
    if (text.includes("FORCE_401_ERROR")) {
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          stopReason: "error",
          errorStatus: 401,
          errorMessage: "401 Invalid credential (type=authentication_error)",
        },
      }) + "\\n");
    } else {
      const hasContinue = process.argv.includes("--continue");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "OK continued=" + hasContinue }],
        },
      }) + "\\n");
    }
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;

describe("Riftor P0 Fixes & Tailscale Multi-User Access", () => {
  let tmpDir: string;
  let mockOmpPath: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-p0-test-"));
    mockOmpPath = join(tmpDir, "mock-omp.cjs");
    writeFileSync(mockOmpPath, MOCK_OMP_SHIM, "utf8");
    chmodSync(mockOmpPath, 0o755);

    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, bindMode: "tailscale" });
    const local = srv.stores.getMachine("mch_local")!;
    srv.stores.upsertLocalMachine({
      ...local.capabilities,
      providers: { ...local.capabilities.providers, omp: mockOmpPath },
    });
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function apiWithToken(path: string, token: string, init: RequestInit = {}) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  test("surfaces provider errors, normalizes wildcard target, and halts scan pipeline chaining", async () => {
    const engRes = await apiWithToken("/api/engagements", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        name: "Pipeline Halt Eng",
        scope: { target: "*.vuln.example.com", inScope: ["*.vuln.example.com"], outOfScope: [], mode: "strict" },
      }),
    });
    expect(engRes.status).toBe(201);
    const { engagement } = (await engRes.json()) as { engagement: { id: string } };

    const scanRes = await apiWithToken(`/api/engagements/${engagement.id}/scans`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        target: "*.vuln.example.com",
        scanType: "baseline",
        machineId: "mch_local",
        provider: "omp",
        customInstructions: "FORCE_401_ERROR",
      }),
    });
    expect(scanRes.status).toBe(201);
    const { goalId, reconSession } = (await scanRes.json()) as {
      goalId: string;
      reconSession: { id: string; title: string };
    };
    expect(reconSession.title).toBe("Recon: vuln.example.com");

    // Wait for recon session to finish with error
    let curStatus = "";
    for (let i = 0; i < 40; i++) {
      const ses = srv.stores.getSession(reconSession.id);
      curStatus = ses?.status ?? "";
      if (curStatus === "error") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(curStatus).toBe("error");

    const msgs = srv.stores.listSessionMessages(reconSession.id);
    expect(msgs.some((m) => m.kind === "error" && m.content.includes("401 Invalid credential"))).toBe(true);

    // Wait briefly to confirm downstream tester session is NOT spawned
    await new Promise((r) => setTimeout(r, 150));
    const sessions = srv.stores.listSessions(engagement.id);
    expect(sessions).toHaveLength(1);

    const nodes = srv.stores.listExploration(engagement.id);
    const goal = nodes.find((n) => n.id === goalId);
    expect(goal?.status).toBe("blocked");
  });

  test("persists sessionDir, discovers models, switches model/thinking live, and supports stop + resume", async () => {
    const modelsRes = await apiWithToken(
      "/api/machines/mch_local/models?provider=omp&refresh=true",
      srv.config.authToken,
    );
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { models: Array<{ provider: string; id: string }> };
    expect(modelsJson.models).toHaveLength(2);
    expect(modelsJson.models[0]?.id).toBe("gpt-5.4");

    const engRes = await apiWithToken("/api/engagements", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        name: "Resume Test Eng",
        scope: { target: "resume.test", inScope: ["resume.test"], outOfScope: [], mode: "strict" },
      }),
    });
    const { engagement } = (await engRes.json()) as { engagement: { id: string } };

    const sesRes = await apiWithToken("/api/sessions", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        engagementId: engagement.id,
        machineId: "mch_local",
        provider: "omp",
        role: "operator",
        title: "Resumable Session",
      }),
    });
    expect(sesRes.status).toBe(201);
    const { session } = (await sesRes.json()) as { session: { id: string; sessionDir?: string } };
    expect(session.sessionDir).toBeDefined();
    expect(existsSync(session.sessionDir!)).toBe(true);

    const modelSwitch = await apiWithToken(`/api/sessions/${session.id}/model`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ provider: "deepseek", modelId: "deepseek-chat" }),
    });
    expect(modelSwitch.status).toBe(200);
    const swJson = (await modelSwitch.json()) as { session: { model: string } };
    expect(swJson.session.model).toBe("deepseek/deepseek-chat");

    const thinkSwitch = await apiWithToken(`/api/sessions/${session.id}/thinking`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ level: "high" }),
    });
    expect(thinkSwitch.status).toBe(200);
    const thJson = (await thinkSwitch.json()) as { session: { thinkingLevel: string } };
    expect(thJson.session.thinkingLevel).toBe("high");

    const stopRes = await apiWithToken(`/api/sessions/${session.id}/stop`, srv.config.authToken, {
      method: "POST",
    });
    expect(stopRes.status).toBe(200);
    expect(srv.stores.getSession(session.id)?.status).toBe("stopped");

    const resumeRes = await apiWithToken(`/api/sessions/${session.id}/resume`, srv.config.authToken, {
      method: "POST",
    });
    expect(resumeRes.status).toBe(200);

    const promptRes = await apiWithToken(`/api/sessions/${session.id}/prompt`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ message: "hello after resume" }),
    });
    expect(promptRes.status).toBe(200);

    let resumedReply = false;
    for (let i = 0; i < 40; i++) {
      if (srv.stores.listSessionMessages(session.id).some((m) => m.content.includes("OK continued=true"))) {
        resumedReply = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(resumedReply).toBe(true);
  });

  test("enforces multi-user scoped RBAC tokens, engagement isolation, /mcp blocking, and revocation", async () => {
    const meRes = await apiWithToken("/api/auth/me", srv.config.authToken);
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { principal: { isMaster: boolean; role: string } };
    expect(meJson.principal.isMaster).toBe(true);
    expect(meJson.principal.role).toBe("admin");

    const engARes = await apiWithToken("/api/engagements", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ name: "Eng A", scope: { target: "a.test", inScope: ["a.test"], outOfScope: [], mode: "strict" } }),
    });
    const engA = ((await engARes.json()) as { engagement: { id: string } }).engagement;

    const engBRes = await apiWithToken("/api/engagements", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ name: "Eng B", scope: { target: "b.test", inScope: ["b.test"], outOfScope: [], mode: "strict" } }),
    });
    const engB = ((await engBRes.json()) as { engagement: { id: string } }).engagement;

    const viewerCreate = await apiWithToken("/api/access/tokens", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ label: "alice-viewer", role: "viewer" }),
    });
    expect(viewerCreate.status).toBe(201);
    const { record: viewerRec, rawToken: viewerTok } = (await viewerCreate.json()) as {
      record: { id: string; role: string };
      rawToken: string;
    };

    expect((await apiWithToken("/api/state", viewerTok)).status).toBe(200);
    expect(
      (
        await apiWithToken("/api/engagements", viewerTok, {
          method: "POST",
          body: JSON.stringify({ name: "Blocked", scope: { target: "x.test", inScope: ["x.test"], outOfScope: [], mode: "strict" } }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiWithToken("/api/access/tokens", viewerTok, {
          method: "POST",
          body: JSON.stringify({ label: "escalate", role: "admin" }),
        })
      ).status,
    ).toBe(403);

    const opCreate = await apiWithToken("/api/access/tokens", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ label: "bob-op-engA", role: "operator", engagementId: engA.id }),
    });
    expect(opCreate.status).toBe(201);
    const { rawToken: opTok } = (await opCreate.json()) as { rawToken: string };

    const opStateRes = await apiWithToken("/api/state", opTok);
    expect(opStateRes.status).toBe(200);
    const opState = (await opStateRes.json()) as { engagements: Array<{ id: string }> };
    expect(opState.engagements.map((e) => e.id)).toEqual([engA.id]);

    expect((await apiWithToken(`/api/engagements/${engA.id}/assets`, opTok)).status).toBe(200);
    expect((await apiWithToken(`/api/engagements/${engB.id}/assets`, opTok)).status).toBe(403);
    expect(
      (
        await apiWithToken("/mcp", opTok, {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).status,
    ).toBe(403);

    const revokeRes = await apiWithToken(`/api/access/tokens/${viewerRec.id}`, srv.config.authToken, {
      method: "DELETE",
    });
    expect(revokeRes.status).toBe(200);
    expect((await apiWithToken("/api/auth/me", viewerTok)).status).toBe(401);
  });

  test("parses tailscale status --json with leading warning banners", () => {
    const sample = [
      'Warning: client version "1.104.6" != tailscaled server version "1.104.5"',
      JSON.stringify({
        BackendState: "Running",
        Self: {
          HostName: "control-laptop",
          DNSName: "control-laptop.your-tailnet.ts.net.",
          TailscaleIPs: ["100.64.0.10", "fd7a:115c:a1e0::1"],
          OS: "macOS",
          Capabilities: ["https://tailscale.com/cap/https"],
        },
        Peer: {
          p1: {
            ID: "n1",
            HostName: "kali",
            DNSName: "office-kali.your-tailnet.ts.net.",
            OS: "linux",
            TailscaleIPs: ["100.64.0.11"],
            Online: true,
            Tags: ["tag:redteam"],
          },
          p2: {
            ID: "n2",
            HostName: "archived-box",
            DNSName: "archived-box.your-tailnet.ts.net.",
            OS: "linux",
            TailscaleIPs: ["100.64.0.12"],
            Online: false,
            Tags: [],
          },
        },
      }),
    ].join("\n");

    const parsed = parseTailscaleStatusOutput(
      sample,
      4777,
      "tailscale",
      "https://control-laptop.your-tailnet.ts.net",
    );
    expect(parsed.running).toBe(true);
    expect(parsed.self?.dnsName).toBe("control-laptop.your-tailnet.ts.net");
    expect(parsed.self?.httpsCapable).toBe(true);
    expect(parsed.peers).toHaveLength(2);
    expect(parsed.peers[0]?.hostName).toBe("kali");
    expect(parsed.peers[0]?.online).toBe(true);
    expect(parsed.reachableUrls).toEqual({
      local: "http://127.0.0.1:4777",
      tailscaleIp: "http://100.64.0.10:4777",
      tailscaleDns: "http://control-laptop.your-tailnet.ts.net:4777",
      serve: "https://control-laptop.your-tailnet.ts.net",
    });
  });

  test("deletes engagements, supports allowHostForEngagement approvals, and serves /api/agent/* endpoints", async () => {
    const engRes = await apiWithToken("/api/engagements", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        name: "Temp Delete Eng",
        scope: { target: "del.test", inScope: ["del.test"], outOfScope: [], mode: "strict" },
      }),
    });
    const { engagement } = (await engRes.json()) as { engagement: { id: string } };

    const sesRes = await apiWithToken("/api/sessions", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ engagementId: engagement.id, machineId: "mch_local", provider: "omp", role: "operator" }),
    });
    const { session } = (await sesRes.json()) as { session: { id: string } };

    // Manually record a session-scoped approval with an unlisted host and resolve with allowHostForEngagement
    const apr = srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: session.id,
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "Unlisted Bash Target",
      message: "Unlisted host: helper.partner.org — verify authorization",
      details: { host: "helper.partner.org" },
    });
    const allowRes = await apiWithToken(`/api/approvals/${apr.id}/resolve`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ approved: true, allowHostForEngagement: true }),
    });
    expect(allowRes.status).toBe(200);
    expect(srv.stores.getEngagement(engagement.id)?.scope.inScope).toContain("helper.partner.org");

    // Verify /api/agent/machines and /api/agent/sessions work and respect engagement scoping
    const machRes = await apiWithToken("/api/agent/machines", srv.config.authToken);
    expect(machRes.status).toBe(200);
    const machJson = (await machRes.json()) as { machines: Array<{ id: string }> };
    expect(machJson.machines.some((m) => m.id === "mch_local")).toBe(true);

    const agentSesRes = await apiWithToken(
      `/api/agent/sessions/${session.id}/messages?limit=10`,
      srv.config.authToken,
    );
    expect(agentSesRes.status).toBe(200);

    // Engagement-scoped token cannot delete an engagement
    const scopedTokRes = await apiWithToken("/api/access/tokens", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ label: "scoped-op", role: "operator", engagementId: engagement.id }),
    });
    const { rawToken: scopedTok } = (await scopedTokRes.json()) as { rawToken: string };
    expect(
      (await apiWithToken(`/api/engagements/${engagement.id}`, scopedTok, { method: "DELETE" })).status,
    ).toBe(403);

    // Master/admin deletes engagement cleanly
    const delRes = await apiWithToken(`/api/engagements/${engagement.id}`, srv.config.authToken, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    expect(srv.stores.getEngagement(engagement.id)).toBeNull();
    expect(
      (await apiWithToken(`/api/engagements/${engagement.id}/snapshot`, srv.config.authToken)).status,
    ).toBe(404);
  });

  test("connects remote RiftorNodeDaemon over /ws/node, streams remote sessions, and revokes cleanly", async () => {
    const nodeWorkdir = join(tmpDir, "node-daemon-home");
    const tokRes = await apiWithToken("/api/nodes/tokens", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ label: "test-kali-node", expiresInHours: 12 }),
    });
    expect(tokRes.status).toBe(201);
    const { record, rawToken } = (await tokRes.json()) as {
      record: { id: string };
      rawToken: string;
    };
    expect(rawToken.startsWith("rfn_")).toBe(true);

    const daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: srv.url,
      token: rawToken,
      name: "test-kali-node",
      workdir: nodeWorkdir,
      heartbeatMs: 5_000,
    });

    try {
      const nodeMachineId = await daemon.waitConnected(10_000);
      expect(nodeMachineId.startsWith("mch_")).toBe(true);
      expect(existsSync(join(nodeWorkdir, "riftor-extension.mjs"))).toBe(true);

      const remoteMachine = srv.stores.getMachine(nodeMachineId)!;
      expect(remoteMachine.kind).toBe("remote_daemon");
      expect(remoteMachine.status).toBe("online");

      // Override remote machine omp binary path to our mock shim for deterministic RPC
      srv.stores.updateMachineProbe(nodeMachineId, "online", {
        ...remoteMachine.capabilities,
        providers: { ...remoteMachine.capabilities.providers, omp: mockOmpPath },
      });

      const engRes = await apiWithToken("/api/engagements", srv.config.authToken, {
        method: "POST",
        body: JSON.stringify({
          name: "Node Relay Eng",
          scope: { target: "node.test", inScope: ["node.test"], outOfScope: [], mode: "strict" },
        }),
      });
      const { engagement } = (await engRes.json()) as { engagement: { id: string } };

      const modelsRes = await apiWithToken(
        `/api/machines/${nodeMachineId}/models?provider=omp&refresh=1`,
        srv.config.authToken,
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { models: Array<{ id: string }> };
      expect(modelsJson.models.some((m) => m.id === "gpt-5.4")).toBe(true);

      const sesRes = await apiWithToken("/api/sessions", srv.config.authToken, {
        method: "POST",
        body: JSON.stringify({
          engagementId: engagement.id,
          machineId: nodeMachineId,
          provider: "omp",
          role: "recon",
          title: "Remote Node Session",
        }),
      });
      expect(sesRes.status).toBe(201);
      const { session } = (await sesRes.json()) as { session: { id: string } };

      const modSwitch = await apiWithToken(`/api/sessions/${session.id}/model`, srv.config.authToken, {
        method: "POST",
        body: JSON.stringify({ provider: "deepseek", modelId: "deepseek-chat" }),
      });
      expect(modSwitch.status).toBe(200);

      const promptRes = await apiWithToken(`/api/sessions/${session.id}/prompt`, srv.config.authToken, {
        method: "POST",
        body: JSON.stringify({ message: "hello via relay" }),
      });
      expect(promptRes.status).toBe(200);

      let gotReply = false;
      for (let i = 0; i < 40; i++) {
        if (srv.stores.listSessionMessages(session.id).some((m) => m.content.includes("OK continued="))) {
          gotReply = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(gotReply).toBe(true);

      // Revoking join token disconnects remote node and sets status offline
      const revRes = await apiWithToken(`/api/nodes/tokens/${record.id}`, srv.config.authToken, {
        method: "DELETE",
      });
      expect(revRes.status).toBe(200);

      let wentOffline = false;
      for (let i = 0; i < 40; i++) {
        if (srv.stores.getMachine(nodeMachineId)?.status === "offline") {
          wentOffline = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(wentOffline).toBe(true);
    } finally {
      daemon.stop();
    }
  });

  test("orchestrates multi-orchestrator teams, auto-reports subagent outputs up, and supports guide/settle/archive/reparent", async () => {
    const engRes = await apiWithToken("/api/engagements", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        name: "Multi-Orch Campaign",
        scope: { target: "campaign.test", inScope: ["*.campaign.test"], outOfScope: [], mode: "strict" },
      }),
    });
    expect(engRes.status).toBe(201);
    const { engagement } = (await engRes.json()) as { engagement: { id: string } };

    // 1. Spawn two orchestrators: Red Teamer & Report Maker
    const rtRes = await apiWithToken(`/api/engagements/${engagement.id}/orchestrators`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        role: "red_teamer",
        goal: "Map campaign.test attack surface and verify auth flaws",
        machineId: "mch_local",
        provider: "omp",
      }),
    });
    expect(rtRes.status).toBe(201);
    const { session: redTeamer } = (await rtRes.json()) as {
      session: { id: string; role: string; status: string };
    };
    expect(redTeamer.role).toBe("red_teamer");

    const rmRes = await apiWithToken(`/api/engagements/${engagement.id}/orchestrators`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        role: "report_maker",
        goal: "Compile findings & PoCs into deliverable report",
        machineId: "mch_local",
        provider: "omp",
      }),
    });
    expect(rmRes.status).toBe(201);
    const { session: reportMaker } = (await rmRes.json()) as {
      session: { id: string; role: string; status: string };
    };
    expect(reportMaker.role).toBe("report_maker");

    // Wait for both orchestrators to complete their initial turn and become idle
    for (let i = 0; i < 40; i++) {
      const s1 = srv.stores.getSession(redTeamer.id);
      const s2 = srv.stores.getSession(reportMaker.id);
      if (s1?.status === "idle" && s2?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // 2. Delegate a recon subagent under Red Teamer
    const delRes = await apiWithToken("/api/agent/delegate", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        engagementId: engagement.id,
        parentSessionId: redTeamer.id,
        role: "recon",
        machineId: "mch_local",
        provider: "omp",
        title: "Subdomain Recon Worker",
        task: "Enumerate *.campaign.test",
      }),
    });
    expect(delRes.status).toBe(201);
    const { session: reconWorker } = (await delRes.json()) as {
      session: { id: string; parentSessionId?: string; role: string };
    };
    expect(reconWorker.parentSessionId).toBe(redTeamer.id);
    expect(reconWorker.role).toBe("recon");

    // 3. Wait for child to finish turn -> auto-reports [SUBAGENT REPORT] up to Red Teamer
    let gotAutoReport = false;
    for (let i = 0; i < 60; i++) {
      const parentMsgs = srv.stores.listSessionMessages(redTeamer.id);
      const snap = srv.stores.getSnapshot(engagement.id)!;
      const hasReportEvent = snap.orchestrationEvents.some(
        (ev) => ev.kind === "report_up" && ev.fromSessionId === reconWorker.id && ev.toSessionId === redTeamer.id,
      );
      if (parentMsgs.some((m) => m.content.includes("[SUBAGENT REPORT]")) && hasReportEvent) {
        gotAutoReport = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(gotAutoReport).toBe(true);

    // Wait for Red Teamer's reactive turn to settle back to idle cleanly
    for (let i = 0; i < 40; i++) {
      if (srv.stores.getSession(redTeamer.id)?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const reconAfterTurn = srv.stores.getSession(reconWorker.id)!;
    expect(reconAfterTurn.summary).toContain("OK continued=");

    // 4. Inspect output + trigger read_output + guide subagent
    const readRes = await apiWithToken(`/api/agent/sessions/${reconWorker.id}/messages?limit=20`, srv.config.authToken);
    expect(readRes.status).toBe(200);
    srv.sessionManager.recordOutputRead(redTeamer.id, reconWorker.id);

    const guideRes = await apiWithToken(`/api/agent/sessions/${reconWorker.id}/prompt`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ message: "Probe /api/v2/admin on campaign.test" }),
    });
    expect(guideRes.status).toBe(200);
    for (let i = 0; i < 40; i++) {
      if (srv.stores.getSession(reconWorker.id)?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // 5. Settle reconWorker with summary
    const settleRes = await apiWithToken(`/api/agent/sessions/${reconWorker.id}/settle`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ summary: "Recon complete, 3 endpoints mapped" }),
    });
    expect(settleRes.status).toBe(200);
    const { session: settledRecon } = (await settleRes.json()) as {
      session: { status: string; settledAt?: string; summary?: string };
    };
    expect(settledRecon.status).toBe("settled");
    expect(settledRecon.settledAt).toBeTruthy();
    expect(settledRecon.summary).toBe("Recon complete, 3 endpoints mapped");

    // 6. Spawn a standalone session, reparent under Report Maker, reject cycle, then archive it
    const standaloneRes = await apiWithToken("/api/sessions", srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({
        engagementId: engagement.id,
        machineId: "mch_local",
        provider: "omp",
        role: "analyst",
        title: "Evidence Triage Analyst",
      }),
    });
    expect(standaloneRes.status).toBe(201);
    const { session: analyst } = (await standaloneRes.json()) as { session: { id: string } };

    const reparentOk = await apiWithToken(`/api/sessions/${analyst.id}/reparent`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ parentSessionId: reportMaker.id }),
    });
    expect(reparentOk.status).toBe(200);
    expect(srv.stores.getSession(analyst.id)?.parentSessionId).toBe(reportMaker.id);

    const cycleReject = await apiWithToken(`/api/sessions/${reportMaker.id}/reparent`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ parentSessionId: analyst.id }),
    });
    expect(cycleReject.status).toBe(400);
    expect(await cycleReject.json()).toEqual({ error: "Cannot create reporting cycle" });

    const archiveRes = await apiWithToken(`/api/agent/sessions/${analyst.id}/archive`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ reason: "No usable issues found" }),
    });
    expect(archiveRes.status).toBe(200);
    const { session: archivedAnalyst } = (await archiveRes.json()) as {
      session: { status: string; archivedAt?: string };
    };
    expect(archivedAnalyst.status).toBe("archived");
    expect(archivedAnalyst.archivedAt).toBeTruthy();

    // 7. Verify snapshot carries full orchestrationEvents lineage
    const snapRes = await apiWithToken(`/api/engagements/${engagement.id}/snapshot`, srv.config.authToken);
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as {
      orchestrationEvents: Array<{ kind: string; fromSessionId: string; toSessionId?: string }>;
    };
    const kinds = new Set(snapJson.orchestrationEvents.map((e) => e.kind));
    expect(kinds.has("delegate")).toBe(true);
    expect(kinds.has("report_up")).toBe(true);
    expect(kinds.has("read_output")).toBe(true);
    expect(kinds.has("guide")).toBe(true);
    expect(kinds.has("settled")).toBe(true);
    expect(kinds.has("archived")).toBe(true);
  });
});
