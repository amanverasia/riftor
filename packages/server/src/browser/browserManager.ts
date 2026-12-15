import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserConsoleEntry,
  BrowserContextKind,
  BrowserContextSummary,
  BrowserCookie,
  BrowserFramePayload,
  BrowserInstallProgress,
  BrowserInputEvent,
  BrowserNetworkEntry,
  BrowserRuntimeStatus,
  BrowserSnapshotResult,
  BrowserStorageOrigin,
  BrowserStorageState,
  HostAddressResolver,
  Scope,
} from "@riftor/contracts";
import { type Loose, omitUndefined } from "@riftor/contracts";
import { CdpClient } from "./cdpClient.ts";
import {
  discoverBrowserRuntime,
  installManagedChromium,
  type DiscoveredBrowserRuntime,
} from "./runtimeProvisioner.ts";
import {
  evaluateBrowserRequestScopeAsync,
  scrubBrowserHeaders,
  scrubUrlCredentials,
  type BrowserScopeDecision,
} from "./scopeGuard.ts";
import { startPinningProxy, type PinningProxy, type PinningProxyOptions } from "./pinningProxy.ts";

export class BrowserNotInstalledError extends Error {
  readonly code = "BROWSER_NOT_INSTALLED";
  readonly statusCode = 409;
  constructor(message = "Chromium runtime is not installed on this machine") {
    super(message);
    this.name = "BrowserNotInstalledError";
  }
}

export class BrowserScopeError extends Error {
  readonly code = "BROWSER_SCOPE_BLOCKED";
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = "BrowserScopeError";
  }
}

export interface LaunchedBrowserProcess {
  wsUrl: string;
  kill: () => void;
  onExit: (cb: () => void) => void;
}

export interface BrowserManagerOptions {
  machineId: string;
  runtimeDir: string;
  idleTimeoutMs?: number;
  streamLeaseMs?: number;
  frameIntervalMs?: number;
  navigateWaitMs?: number;
  viewport?: { width: number; height: number };
  onFrame?: (frame: BrowserFramePayload) => void;
  onStatusUpdated?: (status: BrowserRuntimeStatus) => void;
  onContextUpdated?: (context: BrowserContextSummary) => void;
  onContextClosed?: (info: { contextId: string; engagementId: string; machineId: string }) => void;
  discoverRuntime?: (runtimeDir: string) => DiscoveredBrowserRuntime;
  installRuntimeImpl?: (
    runtimeDir: string,
    opts: { onProgress?: (progress: BrowserInstallProgress) => void },
  ) => Promise<{ executablePath: string; version: string; platform: string }>;
  launchProcess?: (spec: {
    executablePath: string;
    args: string[];
    env: Record<string, string>;
  }) => Promise<LaunchedBrowserProcess>;
  connectCdp?: (wsUrl: string) => Promise<CdpClient>;
  /**
   * DNS resolver for restricted-address (rebinding) checks; defaults to system
   * DNS. Used by both the Fetch pre-flight check and the per-context pinning
   * proxy that Chromium dials through.
   */
  resolveHostAddresses?: HostAddressResolver;
  /** Bound on the fail-open Fetch pre-flight DNS check (default 500ms). */
  hostResolveTimeoutMs?: number;
  /** Bound on the fail-closed pinning-proxy DNS resolution (default 3000ms). */
  proxyResolveTimeoutMs?: number;
  /** Injectable pinning-proxy factory (tests). Defaults to {@link startPinningProxy}. */
  startPinningProxy?: (opts: PinningProxyOptions) => Promise<PinningProxy>;
}

const ALLOWLISTED_BROWSER_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "FONTCONFIG_PATH",
  "FONTCONFIG_FILE",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

const MAX_CONSOLE_ENTRIES = 80;
const MAX_NETWORK_ENTRIES = 80;

/**
 * Build a strictly scrubbed child environment for Chromium so control-plane tokens,
 * Caido/Burp/Shodan/GitHub secrets, and provider API keys never enter browser memory.
 */
export function buildScrubbedBrowserEnv(
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of ALLOWLISTED_BROWSER_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      clean[key] = val;
    }
  }
  return clean;
}

/**
 * Standard Chromium headless launch flags without evasion, stealth, or sandbox disabling
 * (except when running as root UID 0 or explicit `RIFTOR_BROWSER_NO_SANDBOX=1`).
 */
export function buildBrowserLaunchArgs(
  _executablePath: string,
  userDataDir: string,
  env: Record<string, string | undefined> = process.env,
  getuid: (() => number) | undefined = process.getuid,
): string[] {
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    // Every context is pinned through a local HTTP proxy (see pinningProxy.ts).
    // QUIC and non-proxied WebRTC UDP would bypass it, so disable both.
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--metrics-recording-only",
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--use-mock-keychain",
    "--window-size=1280,800",
  ];
  const isRoot = typeof getuid === "function" && getuid() === 0;
  if (isRoot || env.RIFTOR_BROWSER_NO_SANDBOX === "1") {
    args.push("--no-sandbox");
  }
  return args;
}

async function defaultLaunchBrowserProcess(spec: {
  executablePath: string;
  args: string[];
  env: Record<string, string>;
}): Promise<LaunchedBrowserProcess> {
  const proc = Bun.spawn([spec.executablePath, ...spec.args], {
    env: spec.env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  const exitCallbacks = new Set<() => void>();
  let exited = false;
  void proc.exited.then(() => {
    exited = true;
    for (const cb of [...exitCallbacks]) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    exitCallbacks.clear();
  });

  const reader = proc.stderr?.getReader();
  const decoder = new TextDecoder();
  let stderrTail = "";
  let resolved = false;

  const wsUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Timed out waiting for Chromium DevTools WebSocket URL.\n${stderrTail.slice(-1000)}`));
    }, 15_000);

    void proc.exited.then((code) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      reject(new Error(`Chromium exited prematurely (code=${code}).\n${stderrTail.slice(-1000)}`));
    });

    if (!reader) {
      resolved = true;
      clearTimeout(timer);
      reject(new Error("Chromium process did not expose stderr pipe for DevTools discovery"));
      return;
    }

    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (!resolved) {
            stderrTail = (stderrTail + chunk).slice(-16_384);
            const match = stderrTail.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (match?.[1]) {
              resolved = true;
              clearTimeout(timer);
              resolve(match[1]);
            }
          }
        }
      } catch {
        // stream closed
      }
    };
    void pump();
  });

  return {
    wsUrl,
    kill: () => {
      if (exited) return;
      try {
        proc.kill();
      } catch {
        // ignore
      }
    },
    onExit: (cb) => {
      if (exited) {
        cb();
        return;
      }
      exitCallbacks.add(cb);
    },
  };
}

interface InternalContext {
  contextId: string;
  engagementId: string;
  kind: BrowserContextKind;
  sessionId?: string | undefined;
  label: string;
  profileName?: string | undefined;
  scope: Scope;
  browserContextId: string;
  targetId: string;
  cdpSessionId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  createdAt: string;
  lastActivityAt: string;
  blockedCount: number;
  lastBlockedUrl?: string | undefined;
  hasFrame: boolean;
  seq: number;
  consoleLog: BrowserConsoleEntry[];
  networkLog: BrowserNetworkEntry[];
  networkByRequestId: Map<string, BrowserNetworkEntry>;
  initScriptId?: string | undefined;
  appliedOrigins: BrowserStorageOrigin[];
  streamLeaseUntil: number;
  streamTimer?: ReturnType<typeof setInterval> | undefined;
  captureInFlight: boolean;
  unsubscribers: Array<() => void>;
  /** Dial-time pinning proxy Chromium uses for every connection in this context. */
  pinningProxy: PinningProxy;
}

const KEY_CODE_MAP: Record<string, { key: string; code: string; windowsVirtualKeyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

/**
 * Manages the 3-tier headless Chromium lifecycle on one host (either the local control-plane
 * machine or a remote node daemon): runtime discovery/on-demand install, 1 warm browser process
 * with idle auto-shutdown, and isolated per-context CDP sessions with Fail-Closed scope checks.
 */
export class BrowserManager {
  private machineId: string;
  private readonly runtimeDir: string;
  private readonly idleTimeoutMs: number;
  private readonly streamLeaseMs: number;
  private readonly frameIntervalMs: number;
  private readonly navigateWaitMs: number;
  private readonly defaultViewport: { width: number; height: number };

  private readonly discoverRuntimeFn: (runtimeDir: string) => DiscoveredBrowserRuntime;
  private readonly installRuntimeFn: (
    runtimeDir: string,
    opts: { onProgress?: (progress: BrowserInstallProgress) => void },
  ) => Promise<{ executablePath: string; version: string; platform: string }>;
  private readonly launchProcessFn: (spec: {
    executablePath: string;
    args: string[];
    env: Record<string, string>;
  }) => Promise<LaunchedBrowserProcess>;
  private readonly connectCdpFn: (wsUrl: string) => Promise<CdpClient>;

  private proc: LaunchedBrowserProcess | null = null;
  private cdp: CdpClient | null = null;
  private userDataDir: string | null = null;
  private launchPromise: Promise<void> | null = null;
  private installPromise: Promise<BrowserRuntimeStatus> | null = null;
  private installProgress: BrowserInstallProgress | undefined;
  private installError: string | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private shuttingDown = false;

  private readonly contexts = new Map<string, InternalContext>();

  constructor(private readonly opts: BrowserManagerOptions) {
    this.machineId = opts.machineId;
    this.runtimeDir = opts.runtimeDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 10 * 60_000;
    this.streamLeaseMs = opts.streamLeaseMs ?? 10_000;
    this.frameIntervalMs = opts.frameIntervalMs ?? 900;
    this.navigateWaitMs = opts.navigateWaitMs ?? 8_000;
    this.defaultViewport = opts.viewport ?? { width: 1280, height: 800 };
    this.discoverRuntimeFn = opts.discoverRuntime ?? ((dir) => discoverBrowserRuntime(dir));
    this.installRuntimeFn = opts.installRuntimeImpl ?? ((dir, o) => installManagedChromium(dir, o));
    this.launchProcessFn = opts.launchProcess ?? defaultLaunchBrowserProcess;
    this.connectCdpFn = opts.connectCdp ?? ((wsUrl) => CdpClient.connect(wsUrl));
  }

  setMachineId(machineId: string): void {
    this.machineId = machineId;
  }

  getStatus(): BrowserRuntimeStatus {
    const discovered = this.discoverRuntimeFn(this.runtimeDir);
    const warmRunning = Boolean(this.cdp?.isOpen() && this.proc);
    if (this.installPromise) {
      return omitUndefined<BrowserRuntimeStatus>({
        machineId: this.machineId,
        state: "installing",
        source: discovered.source,
        executablePath: discovered.executablePath,
        canInstall: discovered.canInstall,
        installProgress: this.installProgress,
        warmProcessRunning: warmRunning,
        activeContextCount: this.contexts.size,
      });
    }
    if (discovered.found) {
      return omitUndefined<BrowserRuntimeStatus>({
        machineId: this.machineId,
        state: "available",
        source: discovered.source,
        executablePath: discovered.executablePath,
        canInstall: discovered.canInstall,
        warmProcessRunning: warmRunning,
        activeContextCount: this.contexts.size,
      });
    }
    if (this.installError) {
      return {
        machineId: this.machineId,
        state: "error",
        source: "none",
        canInstall: discovered.canInstall,
        error: this.installError,
        warmProcessRunning: warmRunning,
        activeContextCount: this.contexts.size,
      };
    }
    return {
      machineId: this.machineId,
      state: "not_installed",
      source: "none",
      canInstall: discovered.canInstall,
      warmProcessRunning: warmRunning,
      activeContextCount: this.contexts.size,
    };
  }

  async installRuntime(): Promise<BrowserRuntimeStatus> {
    if (this.installPromise) return await this.installPromise;

    const existing = this.discoverRuntimeFn(this.runtimeDir);
    if (existing.found) {
      const status = this.getStatus();
      this.opts.onStatusUpdated?.(status);
      return status;
    }

    this.installError = undefined;
    this.installProgress = { stage: "starting", percent: 0, detail: "Preparing Chromium installation" };

    const promise = (async () => {
      try {
        await this.installRuntimeFn(this.runtimeDir, {
          onProgress: (progress) => {
            this.installProgress = progress;
            this.opts.onStatusUpdated?.(this.getStatus());
          },
        });
        this.installProgress = undefined;
      } catch (err) {
        this.installProgress = undefined;
        this.installError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.installPromise = null;
        this.opts.onStatusUpdated?.(this.getStatus());
      }
      return this.getStatus();
    })();

    this.installPromise = promise;
    this.opts.onStatusUpdated?.(this.getStatus());
    return await promise;
  }

  listContexts(engagementId?: string): BrowserContextSummary[] {
    const out: BrowserContextSummary[] = [];
    for (const ctx of this.contexts.values()) {
      if (engagementId && ctx.engagementId !== engagementId) continue;
      out.push(this.toSummary(ctx));
    }
    return out.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  getContext(contextId: string): BrowserContextSummary | null {
    const ctx = this.contexts.get(contextId);
    return ctx ? this.toSummary(ctx) : null;
  }

  private toSummary(ctx: InternalContext): BrowserContextSummary {
    return {
      contextId: ctx.contextId,
      machineId: this.machineId,
      engagementId: ctx.engagementId,
      kind: ctx.kind,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      label: ctx.label,
      ...(ctx.profileName ? { profileName: ctx.profileName } : {}),
      url: ctx.url,
      title: ctx.title,
      viewport: { ...ctx.viewport },
      createdAt: ctx.createdAt,
      lastActivityAt: ctx.lastActivityAt,
      blockedCount: ctx.blockedCount,
      ...(ctx.lastBlockedUrl ? { lastBlockedUrl: ctx.lastBlockedUrl } : {}),
      hasFrame: ctx.hasFrame,
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.contexts.size > 0 || this.shuttingDown) return;
    if (!this.cdp && !this.proc) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.contexts.size === 0) {
        void this.stopWarmProcess();
      }
    }, this.idleTimeoutMs);
  }

  private async ensureWarmProcess(): Promise<CdpClient> {
    if (this.shuttingDown) {
      throw new Error("BrowserManager is shutting down");
    }
    if (this.cdp?.isOpen() && this.proc) {
      return this.cdp;
    }
    if (this.launchPromise) {
      await this.launchPromise;
      if (this.cdp?.isOpen()) return this.cdp;
    }

    const discovered = this.discoverRuntimeFn(this.runtimeDir);
    if (!discovered.found || !discovered.executablePath) {
      throw new BrowserNotInstalledError(
        "No Chromium runtime found on this machine. Approve or trigger browser installation first.",
      );
    }

    const executablePath = discovered.executablePath;
    const promise = (async () => {
      const userDataDir = join(tmpdir(), `riftor-browser-${randomUUID().slice(0, 8)}`);
      mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(userDataDir, 0o700);
      } catch {
        // ignore
      }

      const args = buildBrowserLaunchArgs(executablePath, userDataDir);
      const env = buildScrubbedBrowserEnv();

      let launched: LaunchedBrowserProcess | null = null;
      let client: CdpClient | null = null;
      try {
        launched = await this.launchProcessFn({ executablePath, args, env });
        client = await this.connectCdpFn(launched.wsUrl);
      } catch (err) {
        try {
          client?.close();
        } catch {
          // ignore
        }
        try {
          launched?.kill();
        } catch {
          // ignore
        }
        rmSync(userDataDir, { recursive: true, force: true });
        throw err;
      }

      this.proc = launched;
      this.cdp = client;
      this.userDataDir = userDataDir;

      const handleDisconnect = () => {
        if (this.cdp !== client && this.proc !== launched) return;
        this.cleanupProcessResources();
      };
      launched.onExit(handleDisconnect);
      client.onClose(handleDisconnect);
      this.opts.onStatusUpdated?.(this.getStatus());
    })();

    this.launchPromise = promise;
    try {
      await promise;
    } finally {
      this.launchPromise = null;
    }
    if (!this.cdp) {
      throw new Error("Failed to establish CDP connection to browser process");
    }
    return this.cdp;
  }

  private cleanupProcessResources(): void {
    this.clearIdleTimer();
    const closedContexts = [...this.contexts.values()];
    this.contexts.clear();
    for (const ctx of closedContexts) {
      this.stopStreamTimer(ctx);
      for (const unsub of ctx.unsubscribers) unsub();
      ctx.pinningProxy.close();
      this.opts.onContextClosed?.({
        contextId: ctx.contextId,
        engagementId: ctx.engagementId,
        machineId: this.machineId,
      });
    }

    const client = this.cdp;
    const launched = this.proc;
    const dataDir = this.userDataDir;
    this.cdp = null;
    this.proc = null;
    this.userDataDir = null;

    try {
      client?.close();
    } catch {
      // ignore
    }
    try {
      launched?.kill();
    } catch {
      // ignore
    }
    if (dataDir) {
      rmSync(dataDir, { recursive: true, force: true });
    }
    this.opts.onStatusUpdated?.(this.getStatus());
  }

  async stopWarmProcess(): Promise<void> {
    this.cleanupProcessResources();
  }

  async openContext(input: {
    contextId?: string;
    engagementId: string;
    scope: Scope;
    kind: BrowserContextKind;
    sessionId?: string;
    label: string;
    profileName?: string;
    storageState?: BrowserStorageState | null;
    initialUrl?: string;
  }): Promise<BrowserContextSummary> {
    this.clearIdleTimer();
    if (input.initialUrl && input.initialUrl !== "about:blank") {
      const check = await this.evaluateRequestScope(input.scope, input.initialUrl, "Document");
      if (!check.allowed) {
        throw new BrowserScopeError(check.reason || "Initial URL blocked by engagement scope");
      }
    }

    const cdp = await this.ensureWarmProcess();
    const contextId = input.contextId || `bctx_${randomUUID().slice(0, 8)}`;

    // Dial-time pinning: Chromium sends every request in this context through
    // a local proxy that resolves the host once, vets every address, and dials
    // only a vetted IP, so DNS rebinding between check and connect cannot reach
    // a restricted address. "<-loopback>" removes Chromium's implicit
    // localhost/127.0.0.1 proxy bypass so loopback targets are vetted too.
    let ctxRef: InternalContext | undefined;
    const pinningProxy = await (this.opts.startPinningProxy ?? startPinningProxy)({
      getScope: () => ctxRef?.scope ?? input.scope,
      resolver: this.opts.resolveHostAddresses,
      resolveTimeoutMs: this.opts.proxyResolveTimeoutMs,
    });

    let browserContextId: string;
    try {
      const createdCtx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
        disposeOnDetach: true,
        proxyServer: pinningProxy.url,
        proxyBypassList: "<-loopback>",
      });
      browserContextId = createdCtx.browserContextId;
    } catch (err) {
      pinningProxy.close();
      this.scheduleIdleShutdown();
      throw err;
    }

    let targetId = "";
    let cdpSessionId = "";
    try {
      const targetRes = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      targetId = targetRes.targetId;

      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      cdpSessionId = attached.sessionId;

      await cdp.send("Page.enable", undefined, cdpSessionId);
      await cdp.send("Runtime.enable", undefined, cdpSessionId);
      await cdp.send("Network.enable", undefined, cdpSessionId);
      await cdp.send("Log.enable", undefined, cdpSessionId);
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: this.defaultViewport.width,
          height: this.defaultViewport.height,
          deviceScaleFactor: 1,
          mobile: false,
        },
        cdpSessionId,
      );
      await cdp.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
        cdpSessionId,
      );
    } catch (err) {
      if (targetId) {
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      }
      await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
      pinningProxy.close();
      this.scheduleIdleShutdown();
      throw err;
    }

    const now = new Date().toISOString();
    const ctx: InternalContext = {
      contextId,
      engagementId: input.engagementId,
      kind: input.kind,
      sessionId: input.sessionId,
      label: input.label,
      profileName: input.profileName,
      scope: input.scope,
      browserContextId,
      targetId,
      cdpSessionId,
      url: "about:blank",
      title: "",
      viewport: { ...this.defaultViewport },
      createdAt: now,
      lastActivityAt: now,
      blockedCount: 0,
      hasFrame: false,
      seq: 0,
      consoleLog: [],
      networkLog: [],
      networkByRequestId: new Map(),
      appliedOrigins: [],
      streamLeaseUntil: 0,
      captureInFlight: false,
      unsubscribers: [],
      pinningProxy,
    };
    ctxRef = ctx;

    this.attachSessionListeners(cdp, ctx);
    this.contexts.set(contextId, ctx);

    if (input.storageState) {
      try {
        await this.applyStorageStateInternal(ctx, input.storageState, input.profileName);
      } catch (err) {
        await this.closeContext(contextId).catch(() => {});
        throw err;
      }
    }

    if (input.initialUrl && input.initialUrl !== "about:blank") {
      try {
        await this.navigate(contextId, input.initialUrl);
      } catch (err) {
        await this.closeContext(contextId).catch(() => {});
        throw err;
      }
    } else {
      this.opts.onContextUpdated?.(this.toSummary(ctx));
      this.opts.onStatusUpdated?.(this.getStatus());
    }

    return this.toSummary(ctx);
  }

  private attachSessionListeners(cdp: CdpClient, ctx: InternalContext): void {
    const pushConsole = (entry: BrowserConsoleEntry) => {
      ctx.consoleLog.push(entry);
      if (ctx.consoleLog.length > MAX_CONSOLE_ENTRIES) {
        ctx.consoleLog.splice(0, ctx.consoleLog.length - MAX_CONSOLE_ENTRIES);
      }
    };

    const pushNetwork = (entry: BrowserNetworkEntry) => {
      ctx.networkLog.push(entry);
      if (ctx.networkLog.length > MAX_NETWORK_ENTRIES) {
        ctx.networkLog.splice(0, ctx.networkLog.length - MAX_NETWORK_ENTRIES);
      }
    };

    ctx.unsubscribers.push(
      cdp.onSession(ctx.cdpSessionId, "Fetch.requestPaused", async (params) => {
        const requestId = String(params.requestId ?? "");
        const req = (params.request ?? {}) as Record<string, unknown>;
        const url = String(req.url ?? "");
        const method = String(req.method ?? "GET");
        const resourceType = String(params.resourceType ?? "Other");
        const decision = await this.evaluateRequestScope(ctx.scope, url, resourceType);

        if (!decision.allowed) {
          void cdp
            .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, ctx.cdpSessionId)
            .catch(() => {});
          const safeUrl = scrubUrlCredentials(url);
          ctx.blockedCount += 1;
          ctx.lastBlockedUrl = safeUrl;
          ctx.lastActivityAt = new Date().toISOString();
          pushNetwork(omitUndefined<BrowserNetworkEntry>({
            method,
            url: safeUrl,
            resourceType,
            timestamp: ctx.lastActivityAt,
            blocked: true,
            blockReason: decision.reason,
          }));
          this.opts.onContextUpdated?.(this.toSummary(ctx));
          return;
        }

        void cdp.send("Fetch.continueRequest", { requestId }, ctx.cdpSessionId).catch(() => {});
      }),
    );

    ctx.unsubscribers.push(
      cdp.onSession(ctx.cdpSessionId, "Network.requestWillBeSent", (params) => {
        const requestId = String(params.requestId ?? "");
        const req = (params.request ?? {}) as Record<string, unknown>;
        const url = scrubUrlCredentials(String(req.url ?? ""));
        const method = String(req.method ?? "GET");
        const resourceType = String(params.type ?? "Other");
        const rawHeaders =
          req.headers && typeof req.headers === "object" ? (req.headers as Record<string, string>) : undefined;
        const entry: BrowserNetworkEntry = {
          method,
          url,
          resourceType,
          timestamp: new Date().toISOString(),
          headers: scrubBrowserHeaders(rawHeaders),
        };
        if (requestId) ctx.networkByRequestId.set(requestId, entry);
        pushNetwork(entry);
        if (ctx.networkByRequestId.size > MAX_NETWORK_ENTRIES * 2) {
          const oldest = ctx.networkByRequestId.keys().next().value;
          if (oldest) ctx.networkByRequestId.delete(oldest);
        }
      }),
    );

    ctx.unsubscribers.push(
      cdp.onSession(ctx.cdpSessionId, "Network.responseReceived", (params) => {
        const requestId = String(params.requestId ?? "");
        const resp = (params.response ?? {}) as Record<string, unknown>;
        const entry = requestId ? ctx.networkByRequestId.get(requestId) : undefined;
        if (entry) {
          if (typeof resp.status === "number") entry.status = resp.status;
          if (typeof resp.mimeType === "string") entry.mimeType = resp.mimeType;
        }
      }),
    );

    ctx.unsubscribers.push(
      cdp.onSession(ctx.cdpSessionId, "Runtime.consoleAPICalled", (params) => {
        const level = String(params.type ?? "log");
        const args = Array.isArray(params.args) ? params.args : [];
        const text = args
          .map((arg) => {
            if (!arg || typeof arg !== "object") return String(arg ?? "");
            const a = arg as Record<string, unknown>;
            if (a.value !== undefined) return String(a.value);
            if (typeof a.description === "string") return a.description;
            return String(a.type ?? "");
          })
          .join(" ")
          .slice(0, 600);
        pushConsole({ level, text, timestamp: new Date().toISOString() });
      }),
    );

    ctx.unsubscribers.push(
      cdp.onSession(ctx.cdpSessionId, "Log.entryAdded", (params) => {
        const entry = (params.entry ?? {}) as Record<string, unknown>;
        pushConsole(omitUndefined<BrowserConsoleEntry>({
          level: String(entry.level ?? "info"),
          text: String(entry.text ?? "").slice(0, 600),
          url: typeof entry.url === "string" ? scrubUrlCredentials(entry.url) : undefined,
          timestamp: new Date().toISOString(),
        }));
      }),
    );

    ctx.unsubscribers.push(
      cdp.onSession(ctx.cdpSessionId, "Page.frameNavigated", (params) => {
        const frame = (params.frame ?? {}) as Record<string, unknown>;
        if (frame.parentId) return;
        if (typeof frame.url === "string" && frame.url) {
          ctx.url = scrubUrlCredentials(frame.url);
          ctx.lastActivityAt = new Date().toISOString();
          this.opts.onContextUpdated?.(this.toSummary(ctx));
        }
      }),
    );
  }

  private evaluateRequestScope(
    scope: Scope,
    url: string,
    resourceType: string,
  ): Promise<BrowserScopeDecision> {
    return evaluateBrowserRequestScopeAsync(scope, url, resourceType, {
      resolver: this.opts.resolveHostAddresses,
      timeoutMs: this.opts.hostResolveTimeoutMs,
    });
  }

  private requireContext(contextId: string): { ctx: InternalContext; cdp: CdpClient } {
    const ctx = this.contexts.get(contextId);
    if (!ctx) throw new Error(`Browser context not found: ${contextId}`);
    if (!this.cdp?.isOpen()) throw new Error("Browser process is not running");
    return { ctx, cdp: this.cdp };
  }

  private async refreshPageMetadata(ctx: InternalContext, cdp: CdpClient): Promise<void> {
    try {
      const res = await cdp.send<{ result?: { value?: { url?: string; title?: string } } }>(
        "Runtime.evaluate",
        {
          expression: "(() => ({ url: String(location.href || ''), title: String(document.title || '') }))()",
          returnByValue: true,
        },
        ctx.cdpSessionId,
        4_000,
      );
      const val = res.result?.value;
      if (val) {
        if (typeof val.url === "string" && val.url) ctx.url = scrubUrlCredentials(val.url);
        if (typeof val.title === "string") ctx.title = val.title.slice(0, 300);
      }
    } catch {
      // page may be transitioning
    }
  }

  async navigate(contextId: string, url: string): Promise<BrowserContextSummary> {
    const { ctx, cdp } = this.requireContext(contextId);
    const check = await this.evaluateRequestScope(ctx.scope, url, "Document");
    if (!check.allowed) {
      const safeUrl = scrubUrlCredentials(url);
      ctx.blockedCount += 1;
      ctx.lastBlockedUrl = safeUrl;
      ctx.lastActivityAt = new Date().toISOString();
      this.opts.onContextUpdated?.(this.toSummary(ctx));
      throw new BrowserScopeError(check.reason || `Blocked navigation to "${safeUrl}"`);
    }

    let loadUnsub: (() => void) | undefined;
    const loadPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        loadUnsub?.();
        resolve();
      }, this.navigateWaitMs);
      loadUnsub = cdp.onSession(ctx.cdpSessionId, "Page.loadEventFired", () => {
        clearTimeout(timer);
        loadUnsub?.();
        resolve();
      });
    });

    try {
      const navRes = await cdp.send<{ errorText?: string }>("Page.navigate", { url }, ctx.cdpSessionId);
      if (typeof navRes.errorText === "string" && navRes.errorText) {
        loadUnsub?.();
        throw new Error(`Navigation failed: ${navRes.errorText}`);
      }
      await loadPromise;
    } finally {
      loadUnsub?.();
    }

    ctx.lastActivityAt = new Date().toISOString();
    await this.refreshPageMetadata(ctx, cdp);
    const summary = this.toSummary(ctx);
    this.opts.onContextUpdated?.(summary);
    if (this.isStreamActive(ctx)) {
      void this.captureFrame(ctx);
    }
    return summary;
  }

  async snapshot(contextId: string): Promise<BrowserSnapshotResult> {
    const { ctx, cdp } = this.requireContext(contextId);
    const res = await cdp.send<{
      result?: {
        value?: {
          url?: string;
          title?: string;
          textExcerpt?: string;
          links?: Array<{ text: string; href: string }>;
          forms?: Array<{
            action: string;
            method: string;
            inputs: Array<{ name: string; type: string; placeholder?: string }>;
          }>;
        };
      };
    }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const textExcerpt = String((document.body && document.body.innerText) || (document.documentElement && document.documentElement.textContent) || "").trim().slice(0, 12000);
          const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 50).map((a) => ({
            text: String(a.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120),
            href: String(a.href || "").slice(0, 500)
          }));
          const forms = Array.from(document.querySelectorAll("form")).slice(0, 20).map((f) => ({
            action: String(f.getAttribute("action") || f.action || "").slice(0, 300),
            method: String(f.getAttribute("method") || "GET").toUpperCase(),
            inputs: Array.from(f.querySelectorAll("input, select, textarea")).slice(0, 25).map((el) => ({
              name: String(el.getAttribute("name") || el.getAttribute("id") || ""),
              type: String(el.getAttribute("type") || el.tagName.toLowerCase()),
              placeholder: el.getAttribute("placeholder") ? String(el.getAttribute("placeholder")).slice(0, 120) : undefined
            }))
          }));
          return {
            url: String(location.href || ""),
            title: String(document.title || ""),
            textExcerpt,
            links,
            forms
          };
        })()`,
        returnByValue: true,
      },
      ctx.cdpSessionId,
    );

    const val = res.result?.value ?? {};
    if (typeof val.url === "string" && val.url) ctx.url = scrubUrlCredentials(val.url);
    if (typeof val.title === "string") ctx.title = val.title.slice(0, 300);
    ctx.lastActivityAt = new Date().toISOString();
    this.opts.onContextUpdated?.(this.toSummary(ctx));

    return {
      contextId: ctx.contextId,
      url: ctx.url,
      title: ctx.title,
      textExcerpt: typeof val.textExcerpt === "string" ? val.textExcerpt : "",
      links: Array.isArray(val.links) ? val.links : [],
      forms: Array.isArray(val.forms) ? val.forms : [],
      console: [...ctx.consoleLog],
      network: [...ctx.networkLog],
      blockedCount: ctx.blockedCount,
      ...(ctx.lastBlockedUrl ? { lastBlockedUrl: ctx.lastBlockedUrl } : {}),
    };
  }

  private async dispatchClickCoords(
    cdp: CdpClient,
    ctx: InternalContext,
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    clickCount = 1,
  ): Promise<void> {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, ctx.cdpSessionId);
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button, clickCount },
      ctx.cdpSessionId,
    );
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button, clickCount },
      ctx.cdpSessionId,
    );
  }

  async click(
    contextId: string,
    target: Loose<{ selector?: string; x?: number; y?: number; button?: "left" | "middle" | "right"; clickCount?: number }>,
  ): Promise<BrowserContextSummary> {
    const { ctx, cdp } = this.requireContext(contextId);
    let x = target.x;
    let y = target.y;

    if (target.selector) {
      const res = await cdp.send<{ result?: { value?: { ok: boolean; x?: number; y?: number; reason?: string } } }>(
        "Runtime.evaluate",
        {
          expression: `((sel) => {
            const el = document.querySelector(sel);
            if (!el) return { ok: false, reason: "Element not found: " + sel };
            if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center" });
            const rect = el.getBoundingClientRect();
            if (!rect || (rect.width === 0 && rect.height === 0)) {
              return { ok: false, reason: "Element is not visible: " + sel };
            }
            return { ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
          })(${JSON.stringify(target.selector)})`,
          returnByValue: true,
        },
        ctx.cdpSessionId,
      );
      const v = res.result?.value;
      if (!v?.ok || typeof v.x !== "number" || typeof v.y !== "number") {
        throw new Error(v?.reason || `Element not clickable: ${target.selector}`);
      }
      x = v.x;
      y = v.y;
    }

    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Either selector or numeric x/y coordinates are required for click");
    }

    await this.dispatchClickCoords(cdp, ctx, x, y, target.button ?? "left", target.clickCount ?? 1);
    ctx.lastActivityAt = new Date().toISOString();
    await this.refreshPageMetadata(ctx, cdp);
    const summary = this.toSummary(ctx);
    this.opts.onContextUpdated?.(summary);
    if (this.isStreamActive(ctx)) {
      void this.captureFrame(ctx);
    }
    return summary;
  }

  async type(
    contextId: string,
    input: { text: string; selector?: string; clear?: boolean; submit?: boolean },
  ): Promise<BrowserContextSummary> {
    const { ctx, cdp } = this.requireContext(contextId);
    if (input.selector) {
      const res = await cdp.send<{ result?: { value?: { ok: boolean; reason?: string } } }>(
        "Runtime.evaluate",
        {
          expression: `((sel, shouldClear) => {
            const el = document.querySelector(sel);
            if (!el) return { ok: false, reason: "Element not found: " + sel };
            if (typeof el.focus === "function") el.focus();
            if (shouldClear && "value" in el) {
              el.value = "";
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }
            return { ok: true };
          })(${JSON.stringify(input.selector)}, ${JSON.stringify(Boolean(input.clear))})`,
          returnByValue: true,
        },
        ctx.cdpSessionId,
      );
      if (!res.result?.value?.ok) {
        throw new Error(res.result?.value?.reason || `Element not found: ${input.selector}`);
      }
    }

    if (input.text) {
      await cdp.send("Input.insertText", { text: input.text }, ctx.cdpSessionId);
    }

    if (input.submit) {
      const enter = KEY_CODE_MAP.Enter!;
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type: "keyDown", key: enter.key, code: enter.code, windowsVirtualKeyCode: enter.windowsVirtualKeyCode, text: enter.text },
        ctx.cdpSessionId,
      );
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type: "keyUp", key: enter.key, code: enter.code, windowsVirtualKeyCode: enter.windowsVirtualKeyCode },
        ctx.cdpSessionId,
      );
    }

    ctx.lastActivityAt = new Date().toISOString();
    await this.refreshPageMetadata(ctx, cdp);
    const summary = this.toSummary(ctx);
    this.opts.onContextUpdated?.(summary);
    if (this.isStreamActive(ctx)) {
      void this.captureFrame(ctx);
    }
    return summary;
  }

  async dispatchInput(contextId: string, event: BrowserInputEvent): Promise<BrowserContextSummary> {
    const { ctx, cdp } = this.requireContext(contextId);

    switch (event.type) {
      case "click":
        return await this.click(contextId, {
          x: event.x,
          y: event.y,
          button: event.button,
          clickCount: event.clickCount,
        });
      case "type":
        return await this.type(contextId, { text: event.text });
      case "navigate":
        return await this.navigate(contextId, event.url);
      case "scroll":
        await cdp.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x: event.x,
            y: event.y,
            deltaX: event.deltaX,
            deltaY: event.deltaY,
          },
          ctx.cdpSessionId,
        );
        break;
      case "key": {
        const mapped = KEY_CODE_MAP[event.key];
        const modifiers = event.modifiers ?? 0;
        if (mapped) {
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyDown",
              key: mapped.key,
              code: mapped.code,
              windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
              modifiers,
              ...(mapped.text ? { text: mapped.text } : {}),
            },
            ctx.cdpSessionId,
          );
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key: mapped.key,
              code: mapped.code,
              windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
              modifiers,
            },
            ctx.cdpSessionId,
          );
        } else {
          const text = event.key.length === 1 ? event.key : undefined;
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyDown",
              key: event.key,
              modifiers,
              ...(text ? { text } : {}),
            },
            ctx.cdpSessionId,
          );
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key: event.key,
              modifiers,
            },
            ctx.cdpSessionId,
          );
        }
        break;
      }
      case "back":
      case "forward": {
        const history = await cdp.send<{
          currentIndex: number;
          entries: Array<{ id: number; url: string }>;
        }>("Page.getNavigationHistory", undefined, ctx.cdpSessionId);
        const delta = event.type === "back" ? -1 : 1;
        const target = history.entries?.[history.currentIndex + delta];
        if (target) {
          const check = await this.evaluateRequestScope(ctx.scope, target.url, "Document");
          if (!check.allowed) {
            throw new BrowserScopeError(check.reason || "History navigation blocked by scope");
          }
          await cdp.send("Page.navigateToHistoryEntry", { entryId: target.id }, ctx.cdpSessionId);
        }
        break;
      }
      case "reload":
        await cdp.send("Page.reload", undefined, ctx.cdpSessionId);
        break;
    }

    ctx.lastActivityAt = new Date().toISOString();
    await this.refreshPageMetadata(ctx, cdp);
    const summary = this.toSummary(ctx);
    this.opts.onContextUpdated?.(summary);
    if (this.isStreamActive(ctx)) {
      void this.captureFrame(ctx);
    }
    return summary;
  }

  async screenshot(
    contextId: string,
    opts: Loose<{ format?: "jpeg" | "png"; quality?: number }> = {},
  ): Promise<{
    mimeType: "image/jpeg" | "image/png";
    base64: string;
    data: Uint8Array;
    width: number;
    height: number;
    url: string;
    title: string;
  }> {
    const { ctx, cdp } = this.requireContext(contextId);
    const format = opts.format === "png" ? "png" : "jpeg";
    const quality = format === "jpeg" ? (opts.quality ?? 65) : undefined;
    const res = await cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      {
        format,
        ...(quality !== undefined ? { quality } : {}),
      },
      ctx.cdpSessionId,
    );
    const base64 = String(res.data ?? "");
    ctx.lastActivityAt = new Date().toISOString();
    return {
      mimeType: format === "png" ? "image/png" : "image/jpeg",
      base64,
      data: Buffer.from(base64, "base64"),
      width: ctx.viewport.width,
      height: ctx.viewport.height,
      url: ctx.url,
      title: ctx.title,
    };
  }

  private async applyStorageStateInternal(
    ctx: InternalContext,
    state: BrowserStorageState,
    profileName?: string,
  ): Promise<void> {
    if (!this.cdp?.isOpen()) throw new Error("Browser process is not running");
    const cdp = this.cdp;

    if (ctx.initScriptId) {
      await cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: ctx.initScriptId }, ctx.cdpSessionId)
        .catch(() => {});
      ctx.initScriptId = undefined;
    }

    await cdp.send("Storage.clearCookies", { browserContextId: ctx.browserContextId });
    await cdp
      .send("Runtime.evaluate", { expression: "try { window.localStorage.clear(); } catch {}" }, ctx.cdpSessionId)
      .catch(() => {});

    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
      const cookies = state.cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      }));
      await cdp.send(
        "Storage.setCookies",
        { cookies, browserContextId: ctx.browserContextId },
      );
    }

    const origins = Array.isArray(state.origins) ? state.origins : [];
    ctx.appliedOrigins = origins.map((o) => ({
      origin: o.origin,
      localStorage: o.localStorage.map((kv) => ({ name: kv.name, value: kv.value })),
    }));

    const originMap: Record<string, Array<{ name: string; value: string }>> = {};
    for (const o of origins) {
      if (o.origin && Array.isArray(o.localStorage) && o.localStorage.length > 0) {
        originMap[o.origin] = o.localStorage;
      }
    }

    if (Object.keys(originMap).length > 0) {
      const seedKey = `__riftor_profile_seed_${randomUUID().slice(0, 8)}`;
      const source = `(() => {
        try {
          const map = ${JSON.stringify(originMap)};
          const origin = window.location.origin;
          if (!Object.prototype.hasOwnProperty.call(map, origin)) return;
          const seedKey = ${JSON.stringify(seedKey)};
          if (window.sessionStorage.getItem(seedKey)) return;
          const entries = map[origin];
          if (!Array.isArray(entries)) return;
          window.localStorage.clear();
          for (const kv of entries) {
            if (kv && typeof kv.name === "string" && typeof kv.value === "string") {
              window.localStorage.setItem(kv.name, kv.value);
            }
          }
          window.sessionStorage.setItem(seedKey, "1");
        } catch {}
      })();`;
      const added = await cdp.send<{ identifier?: string }>(
        "Page.addScriptToEvaluateOnNewDocument",
        { source },
        ctx.cdpSessionId,
      );
      ctx.initScriptId = added.identifier;
      await cdp.send("Runtime.evaluate", { expression: source }, ctx.cdpSessionId).catch(() => {});
    }

    if (profileName !== undefined) {
      ctx.profileName = profileName;
    }
    ctx.lastActivityAt = new Date().toISOString();
    this.opts.onContextUpdated?.(this.toSummary(ctx));
  }

  async applyStorageState(
    contextId: string,
    state: BrowserStorageState,
    profileName?: string,
  ): Promise<BrowserContextSummary> {
    const { ctx } = this.requireContext(contextId);
    await this.applyStorageStateInternal(ctx, state, profileName);
    return this.toSummary(ctx);
  }

  async exportStorageState(contextId: string): Promise<BrowserStorageState> {
    const { ctx, cdp } = this.requireContext(contextId);
    const cookieRes = await cdp.send<{ cookies?: Array<Record<string, unknown>> }>(
      "Storage.getCookies",
      { browserContextId: ctx.browserContextId },
    );
    const cookies: BrowserCookie[] = [];
    for (const raw of cookieRes.cookies ?? []) {
      if (typeof raw.name !== "string" || typeof raw.value !== "string" || typeof raw.domain !== "string") {
        continue;
      }
      const sameSite =
        raw.sameSite === "Strict" || raw.sameSite === "Lax" || raw.sameSite === "None" ? raw.sameSite : undefined;
      cookies.push({
        name: raw.name,
        value: raw.value,
        domain: raw.domain,
        path: typeof raw.path === "string" && raw.path ? raw.path : "/",
        ...(typeof raw.expires === "number" && raw.expires > 0 ? { expires: raw.expires } : {}),
        ...(typeof raw.httpOnly === "boolean" ? { httpOnly: raw.httpOnly } : {}),
        ...(typeof raw.secure === "boolean" ? { secure: raw.secure } : {}),
        ...(sameSite ? { sameSite } : {}),
      });
    }

    const originMap = new Map<string, Array<{ name: string; value: string }>>();
    for (const prev of ctx.appliedOrigins) {
      originMap.set(prev.origin, prev.localStorage);
    }

    try {
      const lsRes = await cdp.send<{
        result?: { value?: { origin?: string; items?: Array<{ name: string; value: string }> } };
      }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            try {
              const origin = String(window.location.origin || "");
              if (!origin || origin === "null") return null;
              const items = [];
              for (let i = 0; i < window.localStorage.length; i++) {
                const k = window.localStorage.key(i);
                if (k !== null) {
                  const v = window.localStorage.getItem(k);
                  if (v !== null) items.push({ name: k, value: v });
                }
              }
              return { origin, items };
            } catch {
              return null;
            }
          })()`,
          returnByValue: true,
        },
        ctx.cdpSessionId,
      );
      const val = lsRes.result?.value;
      if (val?.origin && Array.isArray(val.items)) {
        originMap.set(val.origin, val.items);
      }
    } catch {
      // about:blank or cross-origin error — keep appliedOrigins
    }

    const origins: BrowserStorageOrigin[] = [...originMap.entries()]
      .filter(([, ls]) => ls.length > 0)
      .map(([origin, localStorage]) => ({ origin, localStorage }));

    return { cookies, origins };
  }

  private isStreamActive(ctx: InternalContext): boolean {
    return Date.now() <= ctx.streamLeaseUntil;
  }

  private stopStreamTimer(ctx: InternalContext): void {
    if (ctx.streamTimer) {
      clearInterval(ctx.streamTimer);
      ctx.streamTimer = undefined;
    }
  }

  private async captureFrame(ctx: InternalContext): Promise<void> {
    if (ctx.captureInFlight || !this.contexts.has(ctx.contextId) || !this.cdp?.isOpen()) return;
    ctx.captureInFlight = true;
    try {
      const shot = await this.screenshot(ctx.contextId, { format: "jpeg", quality: 65 });
      if (!this.contexts.has(ctx.contextId)) return;
      ctx.hasFrame = true;
      ctx.seq += 1;
      const frame: BrowserFramePayload = {
        contextId: ctx.contextId,
        machineId: this.machineId,
        engagementId: ctx.engagementId,
        mimeType: "image/jpeg",
        frameBase64: shot.base64,
        width: shot.width,
        height: shot.height,
        url: ctx.url,
        title: ctx.title,
        capturedAt: new Date().toISOString(),
        seq: ctx.seq,
      };
      this.opts.onFrame?.(frame);
      this.opts.onContextUpdated?.(this.toSummary(ctx));
    } catch {
      // frame capture is best-effort
    } finally {
      ctx.captureInFlight = false;
    }
  }

  async touchStream(contextId: string): Promise<BrowserContextSummary> {
    const { ctx } = this.requireContext(contextId);
    ctx.streamLeaseUntil = Date.now() + this.streamLeaseMs;
    if (!ctx.streamTimer) {
      ctx.streamTimer = setInterval(() => {
        if (!this.contexts.has(ctx.contextId) || !this.isStreamActive(ctx)) {
          this.stopStreamTimer(ctx);
          return;
        }
        void this.captureFrame(ctx);
      }, this.frameIntervalMs);
    }
    if (!ctx.hasFrame) {
      await this.captureFrame(ctx);
    }
    return this.toSummary(ctx);
  }

  updateEngagementScope(engagementId: string, scope: Scope): number {
    let updated = 0;
    for (const ctx of this.contexts.values()) {
      if (ctx.engagementId === engagementId) {
        ctx.scope = scope;
        updated += 1;
      }
    }
    return updated;
  }

  async closeContext(contextId: string): Promise<boolean> {
    const ctx = this.contexts.get(contextId);
    if (!ctx) return false;

    this.contexts.delete(contextId);
    this.stopStreamTimer(ctx);
    for (const unsub of ctx.unsubscribers) unsub();
    this.cdp?.removeSessionListeners(ctx.cdpSessionId);
    ctx.pinningProxy.close();

    if (this.cdp?.isOpen()) {
      await this.cdp.send("Target.closeTarget", { targetId: ctx.targetId }).catch(() => {});
      await this.cdp
        .send("Target.disposeBrowserContext", { browserContextId: ctx.browserContextId })
        .catch(() => {});
    }

    this.opts.onContextClosed?.({
      contextId: ctx.contextId,
      engagementId: ctx.engagementId,
      machineId: this.machineId,
    });
    this.opts.onStatusUpdated?.(this.getStatus());
    this.scheduleIdleShutdown();
    return true;
  }

  async closeEngagementContexts(engagementId: string): Promise<number> {
    const ids = [...this.contexts.values()]
      .filter((c) => c.engagementId === engagementId)
      .map((c) => c.contextId);
    for (const id of ids) {
      await this.closeContext(id);
    }
    return ids.length;
  }

  async handleRpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case "status":
        return this.getStatus();
      case "install":
        return await this.installRuntime();
      case "listContexts":
        return {
          contexts: this.listContexts(
            typeof params.engagementId === "string" ? params.engagementId : undefined,
          ),
        };
      case "openContext":
        return {
          context: await this.openContext(params as unknown as Parameters<BrowserManager["openContext"]>[0]),
        };
      case "navigate":
        return {
          context: await this.navigate(String(params.contextId ?? ""), String(params.url ?? "")),
        };
      case "snapshot":
        return { snapshot: await this.snapshot(String(params.contextId ?? "")) };
      case "click":
        return {
          context: await this.click(
            String(params.contextId ?? ""),
            params as { selector?: string; x?: number; y?: number; button?: "left" | "middle" | "right"; clickCount?: number },
          ),
        };
      case "type":
        return {
          context: await this.type(
            String(params.contextId ?? ""),
            params as { text: string; selector?: string; clear?: boolean; submit?: boolean },
          ),
        };
      case "input":
        return {
          context: await this.dispatchInput(
            String(params.contextId ?? ""),
            params.event as BrowserInputEvent,
          ),
        };
      case "screenshot": {
        const res = await this.screenshot(String(params.contextId ?? ""), {
          format: params.format === "png" ? "png" : "jpeg",
          quality: typeof params.quality === "number" ? params.quality : undefined,
        });
        return {
          mimeType: res.mimeType,
          base64: res.base64,
          width: res.width,
          height: res.height,
          url: res.url,
          title: res.title,
        };
      }
      case "exportStorageState":
        return { state: await this.exportStorageState(String(params.contextId ?? "")) };
      case "applyStorageState":
        return {
          context: await this.applyStorageState(
            String(params.contextId ?? ""),
            params.state as BrowserStorageState,
            typeof params.profileName === "string" ? params.profileName : undefined,
          ),
        };
      case "touchStream":
        return { context: await this.touchStream(String(params.contextId ?? "")) };
      case "updateScope":
        return {
          updated: this.updateEngagementScope(
            String(params.engagementId ?? ""),
            params.scope as Scope,
          ),
        };
      case "closeContext":
        return { closed: await this.closeContext(String(params.contextId ?? "")) };
      case "closeEngagementContexts":
        return {
          closedCount: await this.closeEngagementContexts(String(params.engagementId ?? "")),
        };
      default:
        throw new Error(`Unknown browser RPC method: ${method}`);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.stopWarmProcess();
  }
}
