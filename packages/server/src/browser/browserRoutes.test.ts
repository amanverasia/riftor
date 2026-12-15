import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserFramePayload, ServerWsEvent } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { startRiftorNodeDaemon, type NodeDaemonHandle } from "../runtime/nodeDaemon.ts";

function createRouteMockCdpServer() {
  let ctxSeq = 0;
  let targetSeq = 0;
  let sesSeq = 0;
  const pageState = new Map<string, { url: string; title: string }>();
  const fakeJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

  const server = Bun.serve<undefined>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("Upgrade required", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        if (msg.method === "Target.createBrowserContext") {
          ws.send(JSON.stringify({ id: msg.id, result: { browserContextId: `bc_${++ctxSeq}` } }));
          return;
        }
        if (msg.method === "Target.createTarget") {
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: `tgt_${++targetSeq}` } }));
          return;
        }
        if (msg.method === "Target.attachToTarget") {
          const sesId = `cdp_ses_${++sesSeq}`;
          pageState.set(sesId, { url: "about:blank", title: "" });
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: sesId } }));
          return;
        }
        if (msg.method === "Page.navigate") {
          const url = String(msg.params?.url ?? "about:blank");
          const state = { url, title: `Mock Title (${url})` };
          if (msg.sessionId) pageState.set(msg.sessionId, state);
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: "frame_1" } }));
          ws.send(JSON.stringify({ method: "Page.loadEventFired", sessionId: msg.sessionId, params: {} }));
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression ?? "");
          const st = (msg.sessionId && pageState.get(msg.sessionId)) || { url: "https://app.acme.test/", title: "Acme" };
          if (expr.includes("textExcerpt")) {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  result: {
                    value: {
                      url: st.url,
                      title: st.title,
                      textExcerpt: `Rendered body for ${st.url}`,
                      links: [{ text: "Account", href: `${st.url}account` }],
                      forms: [],
                    },
                  },
                },
              }),
            );
            return;
          }
          if (expr.includes("window.localStorage.length")) {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  result: {
                    value: {
                      origin: "https://app.acme.test",
                      items: [{ name: "ls_key", value: "SECRET_LOCALSTORAGE_VAL" }],
                    },
                  },
                },
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: { result: { value: { url: st.url, title: st.title } } },
            }),
          );
          return;
        }
        if (msg.method === "Storage.getCookies") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                cookies: [
                  {
                    name: "auth_sid",
                    value: "SECRET_COOKIE_VAL",
                    domain: "app.acme.test",
                    path: "/",
                    httpOnly: true,
                    secure: true,
                  },
                ],
              },
            }),
          );
          return;
        }
        if (msg.method === "Page.captureScreenshot") {
          ws.send(JSON.stringify({ id: msg.id, result: { data: fakeJpegBytes.toString("base64") } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      },
    },
  });

  return {
    server,
    wsUrl: `ws://127.0.0.1:${server.port}/devtools/browser/mock`,
    fakeJpegBytes,
  };
}

describe("Browser routes, RBAC, approval gate, evidence chain, WS isolation, and remote node RPC", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let mockCdp: ReturnType<typeof createRouteMockCdpServer>;
  let localInstalled = false;
  let engAId = "";
  let engBId = "";
  let sessionId = "";
  let sessionToken = "";
  let viewerToken = "";
  let scopedOperatorA = "";

  beforeAll(async () => {
    mockCdp = createRouteMockCdpServer();
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-browser-routes-"));
    const tokenPath = join(tmpDir, "session-token");
    const mockScriptPath = join(tmpDir, "mock-agent.cjs");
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

    srv = await startRiftorServer({
      dataDir: tmpDir,
      port: 0,
      host: "127.0.0.1",
      browserManagerOptions: {
        frameIntervalMs: 60,
        streamLeaseMs: 2_000,
        discoverRuntime: () =>
          localInstalled
            ? { found: true, source: "managed", executablePath: "/mock/bin/chrome-headless-shell", canInstall: true }
            : { found: false, source: "none", canInstall: true },
        installRuntimeImpl: async () => {
          localInstalled = true;
          return { executablePath: "/mock/bin/chrome-headless-shell", version: "135.0", platform: "mac-arm64" };
        },
        launchProcess: async () => ({
          wsUrl: mockCdp.wsUrl,
          kill: () => {},
          onExit: () => {},
        }),
      },
    });

    const engA = srv.stores.createEngagement({
      name: "Acme Browser Eng",
      scope: {
        target: "*.acme.test",
        inScope: ["*.acme.test"],
        outOfScope: ["payments.acme.test"],
        mode: "strict",
      },
    });
    engAId = engA.id;

    const engB = srv.stores.createEngagement({
      name: "Other Browser Eng",
      scope: {
        target: "*.other.test",
        inScope: ["*.other.test"],
        outOfScope: [],
        mode: "strict",
      },
    });
    engBId = engB.id;

    const ses = await srv.sessionManager.createSession({
      engagementId: engAId,
      title: "Browser Test Session",
      customCommand: { command: process.env.NODE || "node", args: [mockScriptPath] },
    });
    sessionId = ses.id;
    for (let i = 0; i < 100 && !existsSync(tokenPath); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    sessionToken = readFileSync(tokenPath, "utf8");
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Viewer", role: "viewer" }).rawToken;
    scopedOperatorA = srv.stores.tokens.createAccessToken({
      label: "Scoped Op A",
      role: "operator",
      engagementId: engAId,
    }).rawToken;
  }, 20_000);

  afterAll(async () => {
    srv?.stop();
    mockCdp?.server.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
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

  test("lazy browser_install approval creation, deduplication, viewer redaction, and resolution", async () => {
    // Zero startup downloads: starts not_installed
    const opStatus = await (await api("/api/browser/status", srv.config.authToken)).json() as {
      statuses: Array<{ machineId: string; state: string; canInstall: boolean; executablePath?: string }>;
    };
    const localOp = opStatus.statuses.find((s) => s.machineId === "mch_local")!;
    expect(localOp.state).toBe("not_installed");
    expect(localOp.canInstall).toBe(true);

    // Viewer gets stripped executablePath and canInstall: false
    const viewerStatus = await (await api("/api/browser/status", viewerToken)).json() as {
      statuses: Array<{ machineId: string; state: string; canInstall: boolean; executablePath?: string }>;
    };
    const localViewer = viewerStatus.statuses.find((s) => s.machineId === "mch_local")!;
    expect(localViewer.canInstall).toBe(false);
    expect(localViewer.executablePath).toBeUndefined();

    // Agent action creates deduplicated browser_install approval
    const firstAction = await api("/api/agent/browser/action", sessionToken, {
      method: "POST",
      body: JSON.stringify({ action: "navigate", url: "https://app.acme.test/login" }),
    });
    expect(firstAction.status).toBe(200);
    const firstJson = (await firstAction.json()) as {
      ok: boolean;
      runtimeRequired: boolean;
      approval: { id: string; kind: string };
    };
    expect(firstJson.ok).toBe(false);
    expect(firstJson.runtimeRequired).toBe(true);
    expect(firstJson.approval.kind).toBe("browser_install");
    expect(srv.stores.getSession(sessionId)?.status).toBe("blocked");

    const secondAction = await api("/api/agent/browser/action", sessionToken, {
      method: "POST",
      body: JSON.stringify({ action: "navigate", url: "https://app.acme.test/login" }),
    });
    const secondJson = (await secondAction.json()) as { approval: { id: string } };
    expect(secondJson.approval.id).toBe(firstJson.approval.id);
    expect(srv.stores.listApprovals("pending").filter((a) => a.kind === "browser_install")).toHaveLength(1);

    // Viewer cannot install or resolve approval
    expect(
      (
        await api("/api/browser/install", viewerToken, {
          method: "POST",
          body: JSON.stringify({ machineId: "mch_local" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/api/approvals/${firstJson.approval.id}/resolve`, viewerToken, {
          method: "POST",
          body: JSON.stringify({ approved: true }),
        })
      ).status,
    ).toBe(403);

    // Operator approves gate -> runtime installs & session unblocks
    const resolveRes = await api(`/api/approvals/${firstJson.approval.id}/resolve`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ approved: true }),
    });
    expect(resolveRes.status).toBe(200);
    for (let i = 0; i < 40 && !localInstalled; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(localInstalled).toBe(true);
    expect(srv.stores.getSession(sessionId)?.status).toBe("idle");

    const afterStatus = await (await api("/api/browser/status", srv.config.authToken)).json() as {
      statuses: Array<{ machineId: string; state: string; executablePath?: string }>;
    };
    expect(afterStatus.statuses.find((s) => s.machineId === "mch_local")?.state).toBe("available");
  });

  test("enforces RBAC, binary/JSON frames, profiles secret masking, screenshot SHA-256 v2 chain, and WS isolation", async () => {
    expect(localInstalled).toBe(true);

    // Agent action works on /api/agent/browser/action and is blocked on operator endpoints
    expect((await api("/api/browser/status", sessionToken)).status).toBe(403);
    expect((await api(`/api/engagements/${engAId}/browser/contexts`, sessionToken)).status).toBe(403);
    expect(
      (
        await api("/api/agent/browser/action", sessionToken, {
          method: "POST",
          body: JSON.stringify({ action: "navigate", engagementId: engBId, url: "https://app.other.test/" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("/api/agent/browser/action", sessionToken, {
          method: "POST",
          body: JSON.stringify({ action: "navigate", url: "http://127.0.0.1:4777/api/secrets" }),
        })
      ).status,
    ).toBe(403);

    const agentNav = await api("/api/agent/browser/action", sessionToken, {
      method: "POST",
      body: JSON.stringify({ action: "navigate", url: "https://app.acme.test/dashboard" }),
    });
    expect(agentNav.status).toBe(200);
    const agentNavJson = (await agentNav.json()) as {
      ok: boolean;
      context: { contextId: string; kind: string; sessionId: string };
      snapshot: { textExcerpt: string };
    };
    expect(agentNavJson.ok).toBe(true);
    expect(agentNavJson.context.kind).toBe("session");
    expect(agentNavJson.context.sessionId).toBe(sessionId);
    expect(agentNavJson.snapshot.textExcerpt).toContain("https://app.acme.test/dashboard");

    // Agent screenshot -> SHA-256 v2 evidence + file on disk
    const agentShot = await api("/api/agent/browser/action", sessionToken, {
      method: "POST",
      body: JSON.stringify({ action: "screenshot", title: "Agent dashboard screenshot" }),
    });
    expect(agentShot.status).toBe(201 - 1);
    const agentShotJson = (await agentShot.json()) as {
      evidence: { id: string; kind: string; source: string; hashVersion: number; filePath: string };
    };
    expect(agentShotJson.evidence.kind).toBe("screenshot");
    expect(agentShotJson.evidence.source).toBe("agent");
    expect(agentShotJson.evidence.hashVersion).toBe(2);
    expect(existsSync(join(tmpDir, agentShotJson.evidence.filePath))).toBe(true);

    // Operator launches interactive context in Eng A
    const createCtx = await api(`/api/engagements/${engAId}/browser/contexts`, scopedOperatorA, {
      method: "POST",
      body: JSON.stringify({ url: "https://app.acme.test/login", label: "Manual Auth" }),
    });
    expect(createCtx.status).toBe(201);
    const { context: manualCtx } = (await createCtx.json()) as { context: { contextId: string } };

    // Frame endpoint (binary JPEG & ?format=json)
    const binFrameRes = await api(
      `/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/frame`,
      scopedOperatorA,
    );
    expect(binFrameRes.status).toBe(200);
    expect(binFrameRes.headers.get("content-type")).toBe("image/jpeg");
    expect(binFrameRes.headers.get("x-riftor-browser-context")).toBe(manualCtx.contextId);
    const binBytes = new Uint8Array(await binFrameRes.arrayBuffer());
    expect(binBytes.slice(0, 4)).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));

    const jsonFrameRes = await api(
      `/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/frame?format=json`,
      viewerToken,
    );
    expect(jsonFrameRes.status).toBe(200);
    const jsonFrame = (await jsonFrameRes.json()) as { frame: BrowserFramePayload | null };
    expect(jsonFrame.frame?.mimeType).toBe("image/jpeg");

    // Manual screenshot evidence
    const manualShot = await api(
      `/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/screenshot`,
      scopedOperatorA,
      { method: "POST", body: JSON.stringify({ title: "Operator proof" }) },
    );
    expect(manualShot.status).toBe(201);
    const manualShotJson = (await manualShot.json()) as {
      evidence: { id: string; source: string; hashVersion: number; filePath: string };
    };
    expect(manualShotJson.evidence.source).toBe("manual");
    expect(manualShotJson.evidence.hashVersion).toBe(2);
    expect(existsSync(join(tmpDir, manualShotJson.evidence.filePath))).toBe(true);

    const chain = srv.stores.verifyEvidenceChain(engAId);
    expect(chain.valid).toBe(true);
    expect(chain.count).toBe(2);

    // Save profile, verify GET profiles never leaks raw secrets, load profile, delete profile
    const saveProf = await api(
      `/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/save-profile`,
      scopedOperatorA,
      { method: "POST", body: JSON.stringify({ name: "acme-admin" }) },
    );
    expect(saveProf.status).toBe(201);

    const listProfRes = await api(`/api/engagements/${engAId}/browser/profiles`, viewerToken);
    expect(listProfRes.status).toBe(200);
    const rawListText = await listProfRes.text();
    expect(rawListText).not.toContain("SECRET_COOKIE_VAL");
    expect(rawListText).not.toContain("SECRET_LOCALSTORAGE_VAL");
    const listProf = JSON.parse(rawListText) as { profiles: Array<{ name: string; cookieCount: number }> };
    expect(listProf.profiles[0]?.name).toBe("acme-admin");
    expect(listProf.profiles[0]?.cookieCount).toBe(1);

    // Viewer RBAC on all browser mutations
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/contexts`, viewerToken, {
          method: "POST",
          body: JSON.stringify({ label: "Blocked" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/input`, viewerToken, {
          method: "POST",
          body: JSON.stringify({ type: "reload" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/screenshot`, viewerToken, {
          method: "POST",
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}/save-profile`, viewerToken, {
          method: "POST",
          body: JSON.stringify({ name: "nope" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/profiles/acme-admin`, viewerToken, {
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("/api/agent/browser/action", viewerToken, {
          method: "POST",
          body: JSON.stringify({ action: "status" }),
        })
      ).status,
    ).toBe(403);

    // Cross-engagement HTTP & WebSocket isolation
    expect(
      (await api(`/api/engagements/${engBId}/browser/contexts/${manualCtx.contextId}/frame?format=json`, srv.config.authToken))
        .status,
    ).toBe(403);
    expect((await api(`/api/engagements/${engBId}/browser/contexts`, scopedOperatorA)).status).toBe(403);

    const wsBase = srv.url.replace(/^http/, "ws");
    const scopedEvents: ServerWsEvent[] = [];
    const masterEvents: ServerWsEvent[] = [];
    const wsScoped = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(scopedOperatorA)}`);
    const wsMaster = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(srv.config.authToken)}`);

    wsScoped.onmessage = (m) => scopedEvents.push(JSON.parse(String(m.data)) as ServerWsEvent);
    wsMaster.onmessage = (m) => masterEvents.push(JSON.parse(String(m.data)) as ServerWsEvent);
    await new Promise((r) => setTimeout(r, 80));

    const createB = await api(`/api/engagements/${engBId}/browser/contexts`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ url: "https://portal.other.test/", label: "EngB Secret Browser" }),
    });
    expect(createB.status).toBe(201);
    const { context: engBCtx } = (await createB.json()) as { context: { contextId: string } };
    await new Promise((r) => setTimeout(r, 80));

    expect(
      masterEvents.some((e) => e.type === "browser.context.updated" && e.context.contextId === engBCtx.contextId),
    ).toBe(true);
    expect(
      scopedEvents.some(
        (e) =>
          (e.type === "browser.context.updated" && e.context.engagementId === engBId) ||
          (e.type === "browser.context.closed" && e.engagementId === engBId),
      ),
    ).toBe(false);

    wsScoped.close();
    wsMaster.close();

    // Cleanup Eng A profile & contexts
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/profiles/acme-admin`, scopedOperatorA, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(`/api/engagements/${engAId}/browser/contexts/${manualCtx.contextId}`, scopedOperatorA, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(`/api/engagements/${engBId}/browser/contexts/${engBCtx.contextId}`, srv.config.authToken, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
  });

  test("relays remote nodeDaemon browser RPCs, live JPEG frames, and screenshot evidence", async () => {
    const nodeWorkdir = mkdtempSync(join(tmpdir(), "riftor-node-browser-"));
    const nodeTok = srv.stores.tokens.createNodeToken({ label: "kali-browser" });
    let daemon: NodeDaemonHandle | undefined;

    try {
      daemon = await startRiftorNodeDaemon({
        controlPlaneUrl: srv.url,
        token: nodeTok.rawToken,
        name: "kali-browser",
        workdir: nodeWorkdir,
        heartbeatMs: 60_000,
        browserManagerOptions: {
          frameIntervalMs: 50,
          streamLeaseMs: 2_000,
          discoverRuntime: () => ({
            found: true,
            source: "system",
            executablePath: "/usr/bin/chromium",
            canInstall: true,
          }),
          launchProcess: async () => ({
            wsUrl: mockCdp.wsUrl,
            kill: () => {},
            onExit: () => {},
          }),
        },
      });

      const remoteMachineId = await daemon.waitConnected(5_000);
      const statusRes = await api(`/api/browser/status?machineId=${encodeURIComponent(remoteMachineId)}`, srv.config.authToken);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        statuses: Array<{ machineId: string; state: string; source: string }>;
      };
      expect(statusJson.statuses[0]?.machineId).toBe(remoteMachineId);
      expect(statusJson.statuses[0]?.state).toBe("available");
      expect(statusJson.statuses[0]?.source).toBe("system");

      const openRes = await api(`/api/engagements/${engAId}/browser/contexts`, srv.config.authToken, {
        method: "POST",
        body: JSON.stringify({
          machineId: remoteMachineId,
          url: "https://remote.acme.test/app",
          label: "Remote Kali Browser",
        }),
      });
      expect(openRes.status).toBe(201);
      const { context: remoteCtx } = (await openRes.json()) as {
        context: { contextId: string; machineId: string };
      };
      expect(remoteCtx.machineId).toBe(remoteMachineId);

      // Trigger streaming & wait for node.browser.frame relay
      await api(
        `/api/engagements/${engAId}/browser/contexts/${remoteCtx.contextId}/frame?format=json`,
        srv.config.authToken,
      );
      let frameJson: { frame: BrowserFramePayload | null } = { frame: null };
      for (let i = 0; i < 30; i++) {
        const res = await api(
          `/api/engagements/${engAId}/browser/contexts/${remoteCtx.contextId}/frame?format=json`,
          srv.config.authToken,
        );
        frameJson = (await res.json()) as { frame: BrowserFramePayload | null };
        if (frameJson.frame) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(frameJson.frame?.machineId).toBe(remoteMachineId);
      expect(frameJson.frame?.mimeType).toBe("image/jpeg");

      // Capture screenshot evidence from remote node
      const shotRes = await api(
        `/api/engagements/${engAId}/browser/contexts/${remoteCtx.contextId}/screenshot`,
        srv.config.authToken,
        { method: "POST", body: JSON.stringify({ title: "Remote node screenshot" }) },
      );
      expect(shotRes.status).toBe(201);
      const shotJson = (await shotRes.json()) as { evidence: { machineId: string; hashVersion: number } };
      expect(shotJson.evidence.machineId).toBe(remoteMachineId);
      expect(shotJson.evidence.hashVersion).toBe(2);
      expect(srv.stores.verifyEvidenceChain(engAId).valid).toBe(true);

      await api(
        `/api/engagements/${engAId}/browser/contexts/${remoteCtx.contextId}`,
        srv.config.authToken,
        { method: "DELETE" },
      );
    } finally {
      daemon?.stop();
      rmSync(nodeWorkdir, { recursive: true, force: true });
    }
  });
});
