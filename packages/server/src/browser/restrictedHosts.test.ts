import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostAddressResolver, Scope } from "@riftor/contracts";
import { BrowserManager, BrowserScopeError } from "./browserManager.ts";
import { evaluateBrowserRequestScope, evaluateBrowserRequestScopeAsync } from "./scopeGuard.ts";

const flexScope: Scope = {
  target: "*.acme.test",
  inScope: ["*.acme.test"],
  outOfScope: ["payments.acme.test"],
  mode: "flexible",
};

const rebindingResolver: HostAddressResolver = async (hostname) =>
  hostname === "sneaky.acme.test" ? ["127.0.0.1"] : ["93.184.215.14"];

describe("browser guard restricted hosts (#132)", () => {
  test("blocks literal CGNAT/Tailscale and metadata hosts as subresources, not only Documents", () => {
    for (const url of [
      "http://100.64.0.1:4777/",
      "http://100.100.100.200/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[fec0::1]/",
    ]) {
      expect(evaluateBrowserRequestScope(flexScope, url, "XHR").allowed, url).toBe(false);
      expect(evaluateBrowserRequestScope(flexScope, url, "Image").allowed, url).toBe(false);
      expect(evaluateBrowserRequestScope(flexScope, url, "Document").allowed, url).toBe(false);
    }
  });

  test("blocks an in-scope hostname that resolves to loopback for every resource type", async () => {
    for (const resourceType of ["Document", "XHR", "Image", "Script", "Font"]) {
      const decision = await evaluateBrowserRequestScopeAsync(flexScope, "https://sneaky.acme.test/", resourceType, {
        resolver: rebindingResolver,
      });
      expect(decision.allowed, resourceType).toBe(false);
      expect(decision.reason).toContain("127.0.0.1");
    }
  });

  test("allows the same hostname when its resolved loopback range is explicitly in-scope", async () => {
    const scope: Scope = { ...flexScope, inScope: ["*.acme.test", "127.0.0.0/8"] };
    const decision = await evaluateBrowserRequestScopeAsync(scope, "https://sneaky.acme.test/", "Document", {
      resolver: rebindingResolver,
    });
    expect(decision.allowed).toBe(true);
  });

  test("blocks when a resolved address matches an out-of-scope CIDR despite an in-scope hostname", async () => {
    const scope: Scope = {
      target: "*.acme.test",
      inScope: ["*.acme.test", "10.0.0.0/8"],
      outOfScope: ["10.9.0.0/16"],
      mode: "flexible",
    };
    const decision = await evaluateBrowserRequestScopeAsync(scope, "https://app.acme.test/", "XHR", {
      resolver: async () => ["10.9.9.9"],
    });
    expect(decision.allowed).toBe(false);
  });

  test("allows public resolutions and unresolved hosts (fail-open resolved dimension only)", async () => {
    const publicDecision = await evaluateBrowserRequestScopeAsync(flexScope, "https://app.acme.test/", "Document", {
      resolver: rebindingResolver,
    });
    expect(publicDecision.allowed).toBe(true);

    const unresolved = await evaluateBrowserRequestScopeAsync(flexScope, "https://app.acme.test/", "Document", {
      resolver: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(unresolved.allowed).toBe(true);
  });
});

// Slim CDP mock: enough for openContext + Fetch interception assertions.
function createSlimMockCdp() {
  const pausedDecisions: Array<{ method: string; requestId: string }> = [];
  let activeWs: { send: (data: string) => void } | null = null;
  const server = Bun.serve<undefined>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("Upgrade required", { status: 400 });
    },
    websocket: {
      open(ws) {
        activeWs = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.id === undefined) return;
        if (msg.method === "Fetch.continueRequest" || msg.method === "Fetch.failRequest") {
          pausedDecisions.push({ method: msg.method, requestId: String(msg.params?.requestId ?? "") });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Target.createBrowserContext") {
          ws.send(JSON.stringify({ id: msg.id, result: { browserContextId: "bc_1" } }));
          return;
        }
        if (msg.method === "Target.createTarget") {
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: "tgt_1" } }));
          return;
        }
        if (msg.method === "Target.attachToTarget") {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: "ses_1" } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      },
    },
  });
  return {
    server,
    wsUrl: `ws://127.0.0.1:${server.port}/devtools/browser/mock`,
    pausedDecisions,
    sendPaused(url: string, resourceType: string, requestId: string) {
      activeWs!.send(
        JSON.stringify({
          method: "Fetch.requestPaused",
          sessionId: "ses_1",
          params: { requestId, request: { url, method: "GET" }, resourceType },
        }),
      );
    },
  };
}

describe("BrowserManager restricted-host wiring (#132)", () => {
  let tmpDir: string | undefined;
  let mock: ReturnType<typeof createSlimMockCdp> | undefined;
  let mgr: BrowserManager | undefined;

  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
    mock?.server.stop(true);
    mock = undefined;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  test("openContext and navigate reject rebinding URLs before touching CDP", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-rh-open-"));
    mgr = new BrowserManager({
      machineId: "mch_local",
      runtimeDir: join(tmpDir, "runtime"),
      discoverRuntime: () => ({ found: false, source: "none", canInstall: true }),
      resolveHostAddresses: rebindingResolver,
    });

    await expect(
      mgr.openContext({
        engagementId: "eng_1",
        scope: flexScope,
        kind: "session",
        sessionId: "ses_a",
        label: "Rebind",
        initialUrl: "https://sneaky.acme.test/",
      }),
    ).rejects.toThrow(BrowserScopeError);
  });

  test("Fetch interception fails rebinding subresources and continues public ones", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-rh-fetch-"));
    mock = createSlimMockCdp();
    const wsUrl = mock.wsUrl;
    mgr = new BrowserManager({
      machineId: "mch_local",
      runtimeDir: join(tmpDir, "runtime"),
      discoverRuntime: () => ({
        found: true,
        source: "managed",
        executablePath: "/mock/chrome-headless-shell",
        canInstall: true,
      }),
      launchProcess: async () => ({
        wsUrl,
        kill: () => {},
        onExit: () => {},
      }),
      resolveHostAddresses: rebindingResolver,
    });

    const ctx = await mgr.openContext({
      engagementId: "eng_1",
      scope: flexScope,
      kind: "session",
      sessionId: "ses_a",
      label: "Fetch Guard",
    });

    mock.sendPaused("https://sneaky.acme.test/pixel.png", "Image", "req_rebind");
    mock.sendPaused("https://app.acme.test/api", "XHR", "req_public");
    mock.sendPaused("http://100.64.0.1:4777/", "XHR", "req_cgnat");

    await expect(mgr.navigate(ctx.contextId, "https://sneaky.acme.test/")).rejects.toThrow(BrowserScopeError);

    for (let i = 0; i < 50 && mock.pausedDecisions.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(mock.pausedDecisions).toEqual([
      { method: "Fetch.failRequest", requestId: "req_rebind" },
      { method: "Fetch.continueRequest", requestId: "req_public" },
      { method: "Fetch.failRequest", requestId: "req_cgnat" },
    ]);
  });
});
