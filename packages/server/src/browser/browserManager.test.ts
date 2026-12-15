import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserFramePayload, BrowserInstallProgress, Scope } from "@riftor/contracts";
import {
  BrowserManager,
  BrowserNotInstalledError,
  BrowserScopeError,
  buildBrowserLaunchArgs,
  buildScrubbedBrowserEnv,
} from "./browserManager.ts";
import { discoverBrowserRuntime, installManagedChromium } from "./runtimeProvisioner.ts";
import {
  evaluateBrowserRequestScope,
  isPrivateOrRestrictedHost,
  scrubBrowserHeaders,
  scrubUrlCredentials,
} from "./scopeGuard.ts";

const TEST_SCOPE: Scope = {
  target: "*.acme.test",
  inScope: ["*.acme.test"],
  outOfScope: ["payments.acme.test"],
  mode: "strict",
};

describe("scopeGuard", () => {
  test("allows about:blank/data/blob and rejects non-http(s)/ws(s) schemes", () => {
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "about:blank", "Document").allowed).toBe(true);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "data:image/png;base64,AAAA", "Image").allowed).toBe(true);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "blob:https://app.acme.test/123", "Script").allowed).toBe(true);

    expect(evaluateBrowserRequestScope(TEST_SCOPE, "file:///etc/passwd", "Document").allowed).toBe(false);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "chrome://settings", "Document").allowed).toBe(false);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "ftp://app.acme.test/a", "Document").allowed).toBe(false);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "javascript:alert(1)", "Document").allowed).toBe(false);
  });

  test("blocks out_of_scope on all resource types and private/loopback/metadata unless explicitly in_scope", () => {
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "https://payments.acme.test/pay", "Document").allowed).toBe(false);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "https://payments.acme.test/pixel.png", "Image").allowed).toBe(false);

    const flexScope: Scope = { target: "*.acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "flexible" };
    const blockedInternalUrls = [
      "http://localhost:4777/api/secrets",
      "http://api.localhost/test",
      "http://127.0.0.1:4777/api/secrets",
      "http://[::1]:4777/api/secrets",
      "http://0.0.0.0:4777/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/admin",
      "http://172.16.4.2/internal",
      "http://192.168.1.1/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]:4777/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
    ];
    for (const url of blockedInternalUrls) {
      expect(evaluateBrowserRequestScope(flexScope, url, "Document").allowed).toBe(false);
      expect(evaluateBrowserRequestScope(flexScope, url, "XHR").allowed).toBe(false);
      expect(evaluateBrowserRequestScope(flexScope, url, "Image").allowed).toBe(false);
    }

    // Explicitly in-scope loopback/private is allowed
    const localLabScope: Scope = {
      target: "127.0.0.1",
      inScope: ["127.0.0.1", "localhost"],
      outOfScope: [],
      mode: "strict",
    };
    expect(evaluateBrowserRequestScope(localLabScope, "http://127.0.0.1:8080/login", "Document").allowed).toBe(true);
    expect(evaluateBrowserRequestScope(localLabScope, "http://localhost:8080/api", "XHR").allowed).toBe(true);
    expect(isPrivateOrRestrictedHost("8.8.8.8")).toBe(false);
    expect(isPrivateOrRestrictedHost("169.254.169.254")).toBe(true);
  });

  test("strict mode blocks unlisted Document navigation while allowing in-scope requests", () => {
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "https://app.acme.test/login", "Document").allowed).toBe(true);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "https://thirdparty.example/login", "Document").allowed).toBe(false);
    expect(evaluateBrowserRequestScope(TEST_SCOPE, "https://cdn.example/font.woff2", "Font").allowed).toBe(true);
  });

  test("scrubBrowserHeaders and scrubUrlCredentials redact sensitive values", () => {
    const scrubbed = scrubBrowserHeaders({
      Authorization: "Bearer secret_jwt",
      Cookie: "session=abc",
      "Set-Cookie": "id=xyz",
      "X-API-Key": "key_123",
      "Proxy-Authorization": "Basic ZHVtbXk=",
      "Content-Type": "application/json",
    });
    expect(scrubbed.Authorization).toBe("[REDACTED]");
    expect(scrubbed.Cookie).toBe("[REDACTED]");
    expect(scrubbed["Set-Cookie"]).toBe("[REDACTED]");
    expect(scrubbed["X-API-Key"]).toBe("[REDACTED]");
    expect(scrubbed["Proxy-Authorization"]).toBe("[REDACTED]");
    expect(scrubbed["Content-Type"]).toBe("application/json");
    expect(scrubUrlCredentials("https://alice:hunter2@app.acme.test/path?x=1")).toBe("https://app.acme.test/path?x=1");
  });
});

describe("runtimeProvisioner", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  test("discovers runtimes in priority order (env > managed > system > playwright_cache > none) without downloading", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-runtime-disc-"));
    const runtimeDir = join(tmpDir, "runtime");
    const pwDir = join(tmpDir, "pw-cache");
    const envBin = join(tmpDir, "env-chrome");
    const managedBin = join(runtimeDir, "chromium-120/chrome-headless-shell");
    const sysBin = "/usr/bin/google-chrome";
    const pwOld = join(pwDir, "chromium-1100/chrome-linux64/chrome");
    const pwNew = join(pwDir, "chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell");

    const existing = new Set([envBin, managedBin, sysBin, pwOld, pwNew]);
    const manifestJson = JSON.stringify({ version: "120.0.0", platform: "linux64", executablePath: managedBin });

    expect(
      discoverBrowserRuntime(runtimeDir, {
        env: { RIFTOR_BROWSER_PATH: envBin, PLAYWRIGHT_BROWSERS_PATH: pwDir },
        platform: "linux",
        arch: "x64",
        exists: (p) => existing.has(p) || p === join(runtimeDir, "manifest.json"),
        readFile: () => manifestJson,
        which: () => sysBin,
        readDir: () => ["chromium-1100", "chromium_headless_shell-1255"],
      }),
    ).toMatchObject({ found: true, source: "env", executablePath: envBin });

    expect(
      discoverBrowserRuntime(runtimeDir, {
        env: { PLAYWRIGHT_BROWSERS_PATH: pwDir },
        platform: "linux",
        arch: "x64",
        exists: (p) => existing.has(p) || p === join(runtimeDir, "manifest.json"),
        readFile: () => manifestJson,
        which: () => sysBin,
      }),
    ).toMatchObject({ found: true, source: "managed", executablePath: managedBin });

    expect(
      discoverBrowserRuntime(runtimeDir, {
        env: { PLAYWRIGHT_BROWSERS_PATH: pwDir },
        platform: "linux",
        arch: "x64",
        exists: (p) => p === sysBin || p === pwNew,
        which: (cmd) => (cmd === "google-chrome" ? sysBin : null),
      }),
    ).toMatchObject({ found: true, source: "system", executablePath: sysBin });

    expect(
      discoverBrowserRuntime(runtimeDir, {
        env: { PLAYWRIGHT_BROWSERS_PATH: pwDir },
        platform: "linux",
        arch: "x64",
        homeDir: tmpDir,
        exists: (p) => p === pwDir || p === pwOld || p === pwNew,
        which: () => null,
        readDir: () => ["chromium-1100", "chromium_headless_shell-1255"],
      }),
    ).toMatchObject({ found: true, source: "playwright_cache", executablePath: pwNew });

    expect(
      discoverBrowserRuntime(runtimeDir, {
        env: {},
        platform: "linux",
        arch: "x64",
        homeDir: tmpDir,
        exists: () => false,
        which: () => null,
      }),
    ).toEqual({ found: false, source: "none", canInstall: true });
  });

  test("installManagedChromium installs offline via mocked fetch + extract, writes manifest, and sets 0o755", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-runtime-inst-"));
    const runtimeDir = join(tmpDir, "runtime");
    const progressStages: BrowserInstallProgress[] = [];

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("versions.json")) {
        return Response.json({
          channels: {
            Stable: {
              version: "135.0.7049.42",
              downloads: {
                "chrome-headless-shell": [
                  { platform: "linux64", url: "https://storage.googleapis.com/chrome-for-testing-public/135.0.7049.42/linux64/chrome-headless-shell-linux64.zip" },
                ],
              },
            },
          },
        });
      }
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: { "content-length": "4" },
      });
    };

    const res = await installManagedChromium(runtimeDir, {
      platform: "linux",
      arch: "x64",
      metadataUrl: "https://mock.test/versions.json",
      fetchImpl: mockFetch,
      chromiumPins: {
        "135.0.7049.42": {
          linux64: new Bun.CryptoHasher("sha256").update(new Uint8Array([0x50, 0x4b, 0x03, 0x04])).digest("hex"),
        },
      },
      extractZip: async (_zipPath, destDir) => {
        const sub = join(destDir, "chrome-headless-shell-linux64");
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, "chrome-headless-shell"), "#!/bin/sh\necho ok\n", { mode: 0o644 });
      },
      onProgress: (p) => progressStages.push(p),
    });

    expect(res.version).toBe("135.0.7049.42");
    expect(res.platform).toBe("linux64");
    expect(existsSync(res.executablePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(res.executablePath).mode & 0o111).toBeGreaterThan(0);
    }
    const manifest = JSON.parse(readFileSync(join(runtimeDir, "manifest.json"), "utf8")) as {
      executablePath: string;
    };
    expect(manifest.executablePath).toBe(res.executablePath);
    expect(progressStages.map((s) => s.stage)).toContain("ready");

    const discovered = discoverBrowserRuntime(runtimeDir, { env: {}, platform: "linux", arch: "x64" });
    expect(discovered).toMatchObject({ found: true, source: "managed", executablePath: res.executablePath });
  });
});

function createMockCdpServer() {
  const pausedDecisions: Array<{ method: string; requestId: string; errorReason?: string | undefined }> = [];
  const createdContexts: string[] = [];
  const disposedContexts: string[] = [];
  const setCookiesCalls: Array<Record<string, unknown>> = [];
  const storageOps: Array<{ method: string; params?: Record<string, unknown> | undefined; sessionId?: string | undefined }> = [];
  const createContextParams: Array<Record<string, unknown>> = [];
  const failNext = { createBrowserContext: false };
  let ctxCounter = 0;
  let targetCounter = 0;
  let sessionCounter = 0;
  const pageState = new Map<string, { url: string; title: string; cookies: unknown[] }>();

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
          createContextParams.push(msg.params ?? {});
          if (failNext.createBrowserContext) {
            failNext.createBrowserContext = false;
            ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "mock createBrowserContext failure" } }));
            return;
          }
          const browserContextId = `bc_${++ctxCounter}`;
          createdContexts.push(browserContextId);
          ws.send(JSON.stringify({ id: msg.id, result: { browserContextId } }));
          return;
        }
        if (msg.method === "Target.disposeBrowserContext") {
          disposedContexts.push(String(msg.params?.browserContextId ?? ""));
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Target.createTarget") {
          const targetId = `tgt_${++targetCounter}`;
          ws.send(JSON.stringify({ id: msg.id, result: { targetId } }));
          return;
        }
        if (msg.method === "Target.attachToTarget") {
          const sessionId = `cdp_ses_${++sessionCounter}`;
          pageState.set(sessionId, { url: "about:blank", title: "", cookies: [] });
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId } }));
          return;
        }
        if (msg.method === "Target.closeTarget") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Fetch.continueRequest" || msg.method === "Fetch.failRequest") {
          pausedDecisions.push({
            method: msg.method,
            requestId: String(msg.params?.requestId ?? ""),
            errorReason: typeof msg.params?.errorReason === "string" ? msg.params.errorReason : undefined,
          });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Page.navigate") {
          const ses = msg.sessionId!;
          const url = String(msg.params?.url ?? "about:blank");
          const state = pageState.get(ses) ?? { url: "about:blank", title: "", cookies: [] };
          state.url = url;
          state.title = `Title for ${new URL(url).hostname}`;
          pageState.set(ses, state);
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: "frame_1" } }));
          ws.send(JSON.stringify({ method: "Page.loadEventFired", sessionId: ses, params: { timestamp: 1 } }));
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const ses = msg.sessionId ?? "";
          const state = pageState.get(ses) ?? { url: "about:blank", title: "", cookies: [] };
          const expr = String(msg.params?.expression ?? "");
          if (expr.includes("window.localStorage.clear()")) {
            storageOps.push({ method: "Runtime.evaluate:localStorageClear", params: msg.params, sessionId: msg.sessionId });
          }
          if (expr.includes("textExcerpt")) {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  result: {
                    value: {
                      url: state.url,
                      title: state.title,
                      textExcerpt: `Rendered ${state.url}`,
                      links: [{ text: "Home", href: state.url }],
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
                      origin: new URL(state.url || "https://app.acme.test").origin,
                      items: [{ name: "auth", value: "tok_123" }],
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
              result: { result: { value: { url: state.url, title: state.title } } },
            }),
          );
          return;
        }
        if (msg.method === "Page.captureScreenshot") {
          const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");
          ws.send(JSON.stringify({ id: msg.id, result: { data: fakeJpeg } }));
          return;
        }
        if (msg.method === "Storage.clearCookies") {
          storageOps.push({ method: "Storage.clearCookies", params: msg.params, sessionId: msg.sessionId });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Storage.setCookies") {
          setCookiesCalls.push(msg.params ?? {});
          storageOps.push({ method: "Storage.setCookies", params: msg.params, sessionId: msg.sessionId });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Page.addScriptToEvaluateOnNewDocument") {
          storageOps.push({
            method: "Page.addScriptToEvaluateOnNewDocument",
            params: msg.params,
            sessionId: msg.sessionId,
          });
          ws.send(JSON.stringify({ id: msg.id, result: { identifier: `init_${storageOps.length}` } }));
          return;
        }
        if (msg.method === "Storage.getCookies") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                cookies: [
                  { name: "sid", value: "secret_cookie", domain: "app.acme.test", path: "/", httpOnly: true },
                ],
              },
            }),
          );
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
    createdContexts,
    disposedContexts,
    setCookiesCalls,
    storageOps,
    createContextParams,
    failNext,
    emitPausedRequest(sessionId: string, requestId: string, url: string, resourceType: string) {
      server.publish("all", "");
      void sessionId;
      void requestId;
      void url;
      void resourceType;
    },
  };
}

describe("BrowserManager", () => {
  let tmpDir: string | undefined;
  let mockCdp: ReturnType<typeof createMockCdpServer> | undefined;
  let mgr: BrowserManager | undefined;

  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
    mockCdp?.server.stop(true);
    mockCdp = undefined;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  test("scrubs sensitive env vars and gates --no-sandbox strictly on root or RIFTOR_BROWSER_NO_SANDBOX=1", () => {
    const cleanEnv = buildScrubbedBrowserEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      RIFTOR_AUTH_TOKEN: "secret_master",
      RIFTOR_SESSION_TOKEN: "secret_ses",
      CAIDO_TOKEN: "secret_caido",
      BURP_MCP_TOKEN: "secret_burp",
      GITHUB_TOKEN: "ghp_secret",
      SHODAN_API_KEY: "shodan_secret",
    });
    expect(cleanEnv.PATH).toBe("/usr/bin");
    expect(cleanEnv.HOME).toBe("/tmp/home");
    expect(cleanEnv.RIFTOR_AUTH_TOKEN).toBeUndefined();
    expect(cleanEnv.RIFTOR_SESSION_TOKEN).toBeUndefined();
    expect(cleanEnv.CAIDO_TOKEN).toBeUndefined();
    expect(cleanEnv.BURP_MCP_TOKEN).toBeUndefined();
    expect(cleanEnv.GITHUB_TOKEN).toBeUndefined();
    expect(cleanEnv.SHODAN_API_KEY).toBeUndefined();

    const normalArgs = buildBrowserLaunchArgs("/bin/chrome", "/tmp/ud", {}, () => 1000);
    expect(normalArgs).toContain("--headless=new");
    expect(normalArgs).toContain("--remote-debugging-address=127.0.0.1");
    expect(normalArgs).not.toContain("--no-sandbox");

    const rootArgs = buildBrowserLaunchArgs("/bin/chrome", "/tmp/ud", {}, () => 0);
    expect(rootArgs).toContain("--no-sandbox");

    const envSandboxArgs = buildBrowserLaunchArgs("/bin/chrome", "/tmp/ud", { RIFTOR_BROWSER_NO_SANDBOX: "1" }, () => 1000);
    expect(envSandboxArgs).toContain("--no-sandbox");
  });

  test("enforces lazy install, multi-context isolation, Fetch scope blocks, streaming lease, and idle shutdown", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-bm-test-"));
    mockCdp = createMockCdpServer();

    let installed = false;
    let processKills = 0;
    let launchCount = 0;
    const frames: BrowserFramePayload[] = [];
    const exitListeners: Array<() => void> = [];

    // Use a WS server that echoes Fetch.requestPaused events directly to the single client socket
    let activeMockWs: { send: (data: string) => void } | null = null;
    mockCdp.server.stop(true);
    mockCdp.server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("Upgrade required", { status: 400 });
      },
      websocket: {
        open(ws) {
          activeMockWs = ws;
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
            sessionId?: string;
          };
          if (msg.method === "Target.createBrowserContext") {
            const id = `bc_${mockCdp!.createdContexts.length + 1}`;
            mockCdp!.createdContexts.push(id);
            ws.send(JSON.stringify({ id: msg.id, result: { browserContextId: id } }));
            return;
          }
          if (msg.method === "Target.disposeBrowserContext") {
            mockCdp!.disposedContexts.push(String(msg.params?.browserContextId ?? ""));
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            return;
          }
          if (msg.method === "Target.createTarget") {
            ws.send(JSON.stringify({ id: msg.id, result: { targetId: `tgt_${mockCdp!.createdContexts.length}` } }));
            return;
          }
          if (msg.method === "Target.attachToTarget") {
            ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `ses_${mockCdp!.createdContexts.length}` } }));
            return;
          }
          if (msg.method === "Fetch.continueRequest" || msg.method === "Fetch.failRequest") {
            mockCdp!.pausedDecisions.push({
              method: msg.method,
              requestId: String(msg.params?.requestId ?? ""),
              errorReason: typeof msg.params?.errorReason === "string" ? msg.params.errorReason : undefined,
            });
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            return;
          }
          if (msg.method === "Page.navigate") {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
            ws.send(JSON.stringify({ method: "Page.loadEventFired", sessionId: msg.sessionId, params: {} }));
            return;
          }
          if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("textExcerpt")) {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    result: {
                      value: {
                        url: "https://app.acme.test/home",
                        title: "Acme App",
                        textExcerpt: "Welcome Acme",
                        links: [],
                        forms: [],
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
                result: { result: { value: { url: "https://app.acme.test/home", title: "Acme App" } } },
              }),
            );
            return;
          }
          if (msg.method === "Page.captureScreenshot") {
            const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
            ws.send(JSON.stringify({ id: msg.id, result: { data: fakeJpeg } }));
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        },
      },
    });
    const wsUrl = `ws://127.0.0.1:${mockCdp.server.port}/devtools/browser/mock`;

    mgr = new BrowserManager({
      machineId: "mch_local",
      runtimeDir: join(tmpDir, "runtime"),
      idleTimeoutMs: 80,
      streamLeaseMs: 120,
      frameIntervalMs: 35,
      // Fake DNS (unresolved) keeps Fetch decisions off the real network; the
      // rebinding cases are covered in restrictedHosts.test.ts.
      resolveHostAddresses: async () => [],
      onFrame: (f) => frames.push(f),
      discoverRuntime: () =>
        installed
          ? { found: true, source: "managed", executablePath: "/mock/chrome-headless-shell", canInstall: true }
          : { found: false, source: "none", canInstall: true },
      installRuntimeImpl: async (_dir, o) => {
        o.onProgress?.({ stage: "downloading", percent: 50 });
        installed = true;
        o.onProgress?.({ stage: "ready", percent: 100 });
        return { executablePath: "/mock/chrome-headless-shell", version: "135.0", platform: "mac-arm64" };
      },
      launchProcess: async (spec) => {
        launchCount += 1;
        expect(spec.env.RIFTOR_AUTH_TOKEN).toBeUndefined();
        return {
          wsUrl,
          kill: () => {
            processKills += 1;
            for (const cb of exitListeners.splice(0)) cb();
          },
          onExit: (cb) => exitListeners.push(cb),
        };
      },
    });

    // Zero startup launch / download
    expect(mgr.getStatus().state).toBe("not_installed");
    expect(launchCount).toBe(0);

    await expect(
      mgr.openContext({
        engagementId: "eng_1",
        scope: TEST_SCOPE,
        kind: "interactive",
        label: "Test",
      }),
    ).rejects.toThrow(BrowserNotInstalledError);

    const statusAfterInstall = await mgr.installRuntime();
    expect(statusAfterInstall.state).toBe("available");
    expect(launchCount).toBe(0); // still warm-launched only when first context opens

    const ctx1 = await mgr.openContext({
      engagementId: "eng_1",
      scope: TEST_SCOPE,
      kind: "session",
      sessionId: "ses_a",
      label: "Agent A",
      initialUrl: "https://app.acme.test/home",
    });
    const ctx2 = await mgr.openContext({
      engagementId: "eng_1",
      scope: TEST_SCOPE,
      kind: "interactive",
      label: "Operator B",
    });
    expect(launchCount).toBe(1); // single shared warm process
    expect(mockCdp.createdContexts).toEqual(["bc_1", "bc_2"]);
    expect(mgr.getStatus().warmProcessRunning).toBe(true);
    expect(mgr.getStatus().activeContextCount).toBe(2);

    // Out-of-scope navigation throws BrowserScopeError
    await expect(mgr.navigate(ctx1.contextId, "https://payments.acme.test/billing")).rejects.toThrow(
      BrowserScopeError,
    );
    await expect(mgr.navigate(ctx1.contextId, "http://127.0.0.1:4777/api/secrets")).rejects.toThrow(
      BrowserScopeError,
    );
    expect(mgr.getContext(ctx1.contextId)?.blockedCount).toBe(2);

    // Fetch.requestPaused interception on subresources
    activeMockWs!.send(
      JSON.stringify({
        method: "Fetch.requestPaused",
        sessionId: "ses_1",
        params: {
          requestId: "req_bad_1",
          request: { url: "http://169.254.169.254/latest/meta-data/", method: "GET" },
          resourceType: "XHR",
        },
      }),
    );
    activeMockWs!.send(
      JSON.stringify({
        method: "Fetch.requestPaused",
        sessionId: "ses_1",
        params: {
          requestId: "req_ok_1",
          request: { url: "https://api.acme.test/v1/me", method: "GET" },
          resourceType: "XHR",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(mockCdp.pausedDecisions).toEqual([
      { method: "Fetch.failRequest", requestId: "req_bad_1", errorReason: "BlockedByClient" },
      { method: "Fetch.continueRequest", requestId: "req_ok_1", errorReason: undefined },
    ]);
    expect(mgr.getContext(ctx1.contextId)?.blockedCount).toBe(3);

    // Streaming lease emits frames and stops automatically after lease expires
    await mgr.touchStream(ctx1.contextId);
    await new Promise((r) => setTimeout(r, 95));
    const countDuringLease = frames.length;
    expect(countDuringLease).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 140));
    const countAfterLease = frames.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(frames.length).toBe(countAfterLease);

    // Snapshot & screenshot
    const snap = await mgr.snapshot(ctx1.contextId);
    expect(snap.textExcerpt).toContain("Welcome Acme");
    expect(snap.blockedCount).toBe(3);

    // Close contexts -> idle auto-shutdown terminates warm process
    await mgr.closeContext(ctx1.contextId);
    expect(mockCdp.disposedContexts).toContain("bc_1");
    expect(processKills).toBe(0);

    await mgr.closeContext(ctx2.contextId);
    expect(mockCdp.disposedContexts).toContain("bc_2");

    await new Promise((r) => setTimeout(r, 150));
    expect(processKills).toBe(1);
    expect(mgr.getStatus().warmProcessRunning).toBe(false);
  });

  test("applyStorageState clears prior cookies and localStorage before applying the next profile", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-bm-profile-switch-"));
    mockCdp = createMockCdpServer();
    const exitListeners: Array<() => void> = [];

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
        wsUrl: mockCdp!.wsUrl,
        kill: () => {
          for (const cb of exitListeners.splice(0)) cb();
        },
        onExit: (cb) => exitListeners.push(cb),
      }),
    });

    const ctx = await mgr.openContext({
      engagementId: "eng_1",
      scope: TEST_SCOPE,
      kind: "interactive",
      label: "Profile Switch",
    });

    // Apply admin profile first
    await mgr.applyStorageState(
      ctx.contextId,
      {
        cookies: [{ name: "role", value: "admin", domain: "app.acme.test", path: "/" }],
        origins: [{ origin: "https://app.acme.test", localStorage: [{ name: "token", value: "adm_1" }] }],
      },
      "admin",
    );

    const adminOps = mockCdp.storageOps.map((op) => op.method);
    const firstClearIdx = adminOps.indexOf("Storage.clearCookies");
    const firstSetIdx = adminOps.indexOf("Storage.setCookies");
    expect(firstClearIdx).toBeGreaterThanOrEqual(0);
    expect(firstSetIdx).toBeGreaterThan(firstClearIdx);
    expect(mockCdp.storageOps[firstClearIdx]?.params).toEqual({ browserContextId: "bc_1" });
    expect(adminOps).toContain("Page.addScriptToEvaluateOnNewDocument");

    const scriptSource = String(
      mockCdp.storageOps.find((op) => op.method === "Page.addScriptToEvaluateOnNewDocument")?.params?.source ?? "",
    );
    expect(scriptSource).toContain("sessionStorage.getItem");
    expect(scriptSource).toContain("Object.prototype.hasOwnProperty.call");

    // Switch to user-b profile and verify cookies are cleared before setting user-b cookies
    mockCdp.storageOps.length = 0;
    const updatedUserB = await mgr.applyStorageState(
      ctx.contextId,
      {
        cookies: [{ name: "role", value: "user-b", domain: "app.acme.test", path: "/" }],
        origins: [{ origin: "https://app.acme.test", localStorage: [{ name: "token", value: "usr_2" }] }],
      },
      "user-b",
    );
    expect(updatedUserB.profileName).toBe("user-b");
    const userBOps = mockCdp.storageOps.map((op) => op.method);
    expect(userBOps[0]).toBe("Storage.clearCookies");
    expect(userBOps[1]).toBe("Runtime.evaluate:localStorageClear");
    expect(userBOps[2]).toBe("Storage.setCookies");

    // Switch to an empty unauthenticated storageState -> clears cookies & localStorage with no setCookies call
    mockCdp.storageOps.length = 0;
    const cleared = await mgr.applyStorageState(ctx.contextId, { cookies: [], origins: [] }, "unauthenticated");
    expect(cleared.profileName).toBe("unauthenticated");
    expect(mockCdp.storageOps.map((op) => op.method)).toEqual([
      "Storage.clearCookies",
      "Runtime.evaluate:localStorageClear",
    ]);
  });

  test("pins every context through its own loopback proxy and closes it on every teardown path", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-bm-pinning-"));
    mockCdp = createMockCdpServer();
    const exitListeners: Array<() => void> = [];
    const proxies: Array<{ url: string; closed: number; scope: () => Scope }> = [];

    mgr = new BrowserManager({
      machineId: "mch_local",
      runtimeDir: join(tmpDir, "runtime"),
      idleTimeoutMs: 60_000,
      resolveHostAddresses: async () => [],
      discoverRuntime: () => ({
        found: true,
        source: "managed",
        executablePath: "/mock/chrome-headless-shell",
        canInstall: true,
      }),
      launchProcess: async () => ({
        wsUrl: mockCdp!.wsUrl,
        kill: () => {
          for (const cb of exitListeners.splice(0)) cb();
        },
        onExit: (cb) => exitListeners.push(cb),
      }),
      startPinningProxy: async (opts) => {
        const record = { url: `http://127.0.0.1:${40000 + proxies.length}`, closed: 0, scope: opts.getScope };
        proxies.push(record);
        return {
          port: 40000 + proxies.length - 1,
          url: record.url,
          close: () => {
            record.closed += 1;
          },
        };
      },
    });

    // 1. Normal open -> closeContext.
    const ctx1 = await mgr.openContext({ engagementId: "eng_1", scope: TEST_SCOPE, kind: "interactive", label: "A" });
    expect(mockCdp.createContextParams[0]).toEqual({
      disposeOnDetach: true,
      proxyServer: proxies[0]!.url,
      proxyBypassList: "<-loopback>",
    });
    // Scope updates reach the proxy through its getter.
    const updatedScope: Scope = { ...TEST_SCOPE, outOfScope: ["app.acme.test"] };
    mgr.updateEngagementScope("eng_1", updatedScope);
    expect(proxies[0]!.scope()).toEqual(updatedScope);
    expect(proxies[0]!.closed).toBe(0);
    await mgr.closeContext(ctx1.contextId);
    expect(proxies[0]!.closed).toBe(1);

    // 2. Target.createBrowserContext failure closes the freshly started proxy.
    mockCdp.failNext.createBrowserContext = true;
    await expect(
      mgr.openContext({ engagementId: "eng_1", scope: TEST_SCOPE, kind: "interactive", label: "B" }),
    ).rejects.toThrow("mock createBrowserContext failure");
    expect(proxies[1]!.closed).toBe(1);

    // 3. Each context gets its own proxy; browser process exit closes all of them.
    await mgr.openContext({ engagementId: "eng_1", scope: TEST_SCOPE, kind: "interactive", label: "C" });
    await mgr.openContext({ engagementId: "eng_2", scope: TEST_SCOPE, kind: "interactive", label: "D" });
    expect(new Set(mockCdp.createContextParams.slice(2).map((p) => p.proxyServer)).size).toBe(2);
    expect(proxies[2]!.closed).toBe(0);
    expect(proxies[3]!.closed).toBe(0);
    for (const cb of exitListeners.splice(0)) cb();
    expect(proxies[2]!.closed).toBe(1);
    expect(proxies[3]!.closed).toBe(1);

    // 4. shutdown() closes proxies of live contexts.
    await mgr.openContext({ engagementId: "eng_1", scope: TEST_SCOPE, kind: "interactive", label: "E" });
    await mgr.shutdown();
    expect(proxies[4]!.closed).toBe(1);
  });

  test("uses the real pinning proxy by default and stops it when the context closes", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-bm-pinning-real-"));
    mockCdp = createMockCdpServer();
    const exitListeners: Array<() => void> = [];
    mgr = new BrowserManager({
      machineId: "mch_local",
      runtimeDir: join(tmpDir, "runtime"),
      resolveHostAddresses: async () => [],
      discoverRuntime: () => ({
        found: true,
        source: "managed",
        executablePath: "/mock/chrome-headless-shell",
        canInstall: true,
      }),
      launchProcess: async () => ({
        wsUrl: mockCdp!.wsUrl,
        kill: () => {
          for (const cb of exitListeners.splice(0)) cb();
        },
        onExit: (cb) => exitListeners.push(cb),
      }),
    });
    const ctx = await mgr.openContext({ engagementId: "eng_1", scope: TEST_SCOPE, kind: "interactive", label: "Real" });
    const proxyServer = String(mockCdp.createContextParams[0]?.proxyServer ?? "");
    expect(proxyServer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(mockCdp.createContextParams[0]?.proxyBypassList).toBe("<-loopback>");
    const port = Number(new URL(proxyServer).port);

    const canConnect = () =>
      new Promise<boolean>((resolve) => {
        const s = connect({ host: "127.0.0.1", port });
        s.on("connect", () => {
          s.destroy();
          resolve(true);
        });
        s.on("error", () => resolve(false));
      });
    expect(await canConnect()).toBe(true);
    await mgr.closeContext(ctx.contextId);
    expect(await canConnect()).toBe(false);
  });

  test("launch args disable QUIC and non-proxied WebRTC UDP so traffic cannot bypass the pinning proxy", () => {
    const args = buildBrowserLaunchArgs("/bin/chrome", "/tmp/ud", {}, () => 1000);
    expect(args).toContain("--disable-quic");
    expect(args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  });
});
