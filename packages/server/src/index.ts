import { hostname as osHostname } from "node:os";
import {
  isTailscaleOrLoopbackIp,
  MAX_NODE_FRAME_BYTES,
  WS_HEARTBEAT_INTERVAL_MS,
  type BindMode,
  type HostAddressResolver,
  type Loose,
} from "@riftor/contracts";
import { WsHub, type ServerWsData } from "./api/wsHub.ts";
import { createHttpHandler } from "./api/routes.ts";
import { extractWsToken, tokensEqual } from "./security/tokenAuth.ts";
import { CaidoClient } from "./caido/caidoClient.ts";
import { BurpMcpClient } from "./burp/burpMcpClient.ts";
import { BrowserHub } from "./browser/browserHub.ts";
import type { BrowserManagerOptions } from "./browser/browserManager.ts";
import { loadConfig, loadSecrets, type RiftorConfig } from "./config.ts";
import { openDatabase } from "./db/database.ts";
import { RiftorStores } from "./db/stores.ts";
import { RiftorMcpServer } from "./mcp/mcpServer.ts";
import { NodeHub } from "./runtime/nodeHub.ts";
import { EngagementOrchestrator } from "./runtime/orchestrator.ts";
import { SessionManager } from "./runtime/sessionManager.ts";
import { probeLocalMachine } from "./runtime/sshTransport.ts";
import { ActivityRecorder } from "./activity/activityRecorder.ts";
import { WebhookNotifier } from "./network/webhookNotifier.ts";
import { TelemetrySender, type TelemetrySenderOptions } from "./telemetry/sender.ts";
import { redactForViewer } from "./security/viewerRedaction.ts";
import { logUnexpectedError } from "./unexpectedErrors.ts";

export * from "./config.ts";
export * from "./db/archive.ts";
export * from "./db/database.ts";
export * from "./db/stores.ts";
export * from "./network/tailscale.ts";
export * from "./network/webhookNotifier.ts";
export * from "./security/policy.ts";
export * from "./security/tokenAuth.ts";
export * from "./security/reports.ts";
export * from "./security/scopeParser.ts";
export * from "./runtime/piRpcClient.ts";
export * from "./runtime/acpClient.ts";
export * from "./runtime/sshTransport.ts";
export * from "./runtime/nodeHub.ts";
export * from "./runtime/nodeDaemon.ts";
export * from "./runtime/errorClassifier.ts";
export * from "./runtime/sessionManager.ts";
export * from "./runtime/orchestrator.ts";
export * from "./caido/caidoClient.ts";
export * from "./burp/burpMcpClient.ts";
export * from "./browser/cdpClient.ts";
export * from "./browser/runtimeProvisioner.ts";
export * from "./browser/scopeGuard.ts";
export * from "./browser/browserProfiles.ts";
export * from "./browser/browserManager.ts";
export * from "./browser/browserHub.ts";
export * from "./mcp/mcpServer.ts";
export * from "./version.ts";
export * from "./telemetry/settings.ts";
export * from "./telemetry/heartbeat.ts";
export * from "./telemetry/rollup.ts";
export * from "./telemetry/sender.ts";
export * from "./unexpectedErrors.ts";

export interface RiftorServerHandle {
  config: RiftorConfig;
  port: number;
  url: string;
  stores: RiftorStores;
  wsHub: WsHub;
  nodeHub: NodeHub;
  browserHub: BrowserHub;
  sessionManager: SessionManager;
  orchestrator: EngagementOrchestrator;
  caido: CaidoClient;
  burp: BurpMcpClient;
  telemetry: TelemetrySender | null;
  localProbePromise: Promise<void>;
  stop: () => void;
}

export async function startRiftorServer(
  overrides: Loose<Partial<{
    dataDir: string;
    host: string;
    port: number;
    authToken: string;
    dbPath: string;
    tailscale: boolean;
    bindMode: BindMode;
    logRequests: boolean;
    browserManagerOptions: Partial<BrowserManagerOptions>;
    /** Telemetry sender overrides (tests inject fetch/release). `false` disables it entirely. */
    telemetry: Partial<Omit<TelemetrySenderOptions, "dataDir" | "stores">> | false;
    /** DNS resolver for private-host checks (tests inject a fake). */
    hostAddressResolver: HostAddressResolver;
  }>> = {},
): Promise<RiftorServerHandle> {
  const config = loadConfig(overrides);
  const db = openDatabase(config.dbPath);
  const stores = new RiftorStores(db, config.dataDir);
  const remoteMachinesAwaitingReconnect = stores.reconcileStaleOnStartup();
  // Existing engagements pick up checklist items added by newer releases.
  for (const engagement of stores.listEngagements()) {
    stores.syncMethodologyDefaults(engagement.id);
  }

  const wsHub = new WsHub();
  wsHub.setSessionEngagementResolver((sessionId) => stores.getSession(sessionId)?.engagementId);
  const activityRecorder = new ActivityRecorder(stores, (event) =>
    wsHub.broadcast({ type: "activity.created", event }),
  );
  wsHub.addListener((event) => activityRecorder.observe(event));

  if (!stores.listMachines().some((m) => m.kind === "local")) {
    stores.upsertLocalMachine({
      hostname: osHostname(),
      os: `${process.platform}/${process.arch}`,
      isKali: false,
      providers: {},
      tools: [],
      wordlists: [],
      caidoDetected: false,
    });
  }

  const secrets = loadSecrets(config.dataDir);
  const caido = new CaidoClient({
    url: secrets.caidoUrl || "http://127.0.0.1:8080",
    token: secrets.caidoToken,
  });
  const burp = new BurpMcpClient({
    url: secrets.burpMcpUrl || "",
    token: secrets.burpMcpToken,
  });

  const nodeHub = new NodeHub(stores, wsHub, config);
  const browserHub = new BrowserHub({
    stores,
    wsHub,
    config,
    nodeHub,
    browserManagerOptions: overrides.browserManagerOptions,
  });
  const sessionManager = new SessionManager(stores, wsHub, config, nodeHub);
  // Remote sessions may still be running on their nodes after a restart (#138):
  // wait for each node to reconnect (and reattach) within the usual grace window.
  sessionManager.awaitRemoteNodesAfterRestart(remoteMachinesAwaitingReconnect);
  sessionManager.setBrowserHooks({
    onBrowserInstallApproved: async (machineId) => {
      await browserHub.installRuntime(machineId);
    },
    onSessionClosed: async (sessionId) => {
      await browserHub.closeSessionContext(sessionId);
    },
    onEngagementScopeUpdated: async (engagementId, scope) => {
      await browserHub.updateEngagementScope(engagementId, scope);
    },
  });
  const orchestrator = new EngagementOrchestrator(stores, sessionManager, wsHub);
  orchestrator.resumeScans();
  const mcpServer = new RiftorMcpServer(stores, sessionManager, wsHub);
  const webhookNotifier = new WebhookNotifier(() => {
    const cur = loadSecrets(config.dataDir);
    return {
      url: cur.webhookUrl,
      events: cur.webhookEvents,
      cooldownSec: cur.webhookCooldownSec,
      engagementWebhooks: cur.engagementWebhooks,
    };
  }, stores);
  wsHub.addListener((event) => webhookNotifier.observe(event));

  const httpHandler = createHttpHandler({
    config,
    stores,
    wsHub,
    nodeHub,
    browserHub,
    sessionManager,
    orchestrator,
    mcpServer,
    caido,
    burp,
    webhookNotifier,
    hostAddressResolver: overrides.hostAddressResolver,
  });

  const server = Bun.serve<ServerWsData>({
    hostname: config.host,
    port: config.port,
    async fetch(req, srv) {
      const clientIp = srv.requestIP(req)?.address || "";
      if (config.bindMode === "tailscale" && clientIp && !isTailscaleOrLoopbackIp(clientIp)) {
        return new Response("Forbidden: Tailscale/loopback access only", { status: 403 });
      }

      const url = new URL(req.url);
      if (url.pathname === "/ws/node") {
        // Header (Authorization / Sec-WebSocket-Protocol) preferred; the
        // legacy `?token=` query form is still accepted so already-deployed
        // node daemons keep connecting.
        const token = extractWsToken(req, url);
        if (!token) return new Response("Unauthorized", { status: 401 });
        const nodeAuth = stores.tokens.verifyNodeToken(token);
        if (!nodeAuth) return new Response("Unauthorized", { status: 401 });

        const ok = srv.upgrade(req, {
          data: {
            kind: "node",
            tokenId: nodeAuth.tokenId,
            label: nodeAuth.label,
            machineId: nodeAuth.machineId,
            expiresAt: nodeAuth.expiresAt ? Date.parse(nodeAuth.expiresAt) : undefined,
          },
        });
        if (ok) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname === "/ws") {
        const token = extractWsToken(req, url);
        if (!token) return new Response("Unauthorized", { status: 401 });

        const principal =
          tokensEqual(token, config.authToken)
            ? { isMaster: true, role: "admin" as const, label: "Operator (Master)" }
            : stores.tokens.verifyAccessToken(token);

        if (!principal) {
          return new Response("Unauthorized", { status: 401 });
        }

        const ok = srv.upgrade(req, {
          data: {
            kind: "ui",
            principal,
            tokenKind: principal.isMaster ? "master" : "access",
            tokenId: principal.tokenId,
            expiresAt: principal.expiresAt ? Date.parse(principal.expiresAt) : undefined,
          },
        });
        if (ok) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      return await httpHandler(req, clientIp);
    },
    websocket: {
      // Takes effect for frames that ask for it when they are sent.
      perMessageDeflate: true,
      // Nodes relay agent output in lines of up to 4 MB, which grow when escaped.
      maxPayloadLength: MAX_NODE_FRAME_BYTES,
      // A client that stops reading would otherwise miss events without knowing.
      // Once closed, it reconnects and loads the current state.
      closeOnBackpressureLimit: true,
      open(ws) {
        if (ws.data.kind === "node") {
          // Index by token from upgrade, so revocation reaches pre-hello
          // sockets too, and arm the expiry close.
          nodeHub.handleOpen(ws);
          return;
        }
        const { principal, tokenKind, tokenId, expiresAt } = ws.data;
        if (expiresAt !== undefined && expiresAt <= Date.now()) {
          ws.close(4001, "Access token expired");
          return;
        }
        try {
          // A revoke can arrive after the upgrade but before the open callback.
          if (tokenKind === "access" && (!tokenId || !stores.tokens.isAccessTokenUnrevoked(tokenId))) {
            ws.close(4001, "Access token revoked");
            return;
          }
          wsHub.add(ws);
          const scopedEng = principal.engagementId;
          const engagements = scopedEng
            ? stores.listEngagements().filter((e) => e.id === scopedEng)
            : stores.listEngagements();
          const sessions = scopedEng ? stores.listSessions(scopedEng) : stores.listSessions();
          ws.send(
            JSON.stringify(redactForViewer(principal, {
              type: "snapshot",
              engagements,
              machines: stores.listMachines(),
              sessions,
              approvals: stores.listApprovals(undefined, scopedEng),
            })),
            true,
          );
        } catch (error) {
          // It tries again after a while. Without this, the error would end Riftor.
          logUnexpectedError("the start of a live connection", error);
          ws.close(1011, "Internal error");
        }
      },
      close(ws) {
        if (ws.data?.kind === "node") {
          nodeHub.handleClose(ws);
          return;
        }
        wsHub.remove(ws);
      },
      message(ws, message) {
        if (ws.data?.kind === "node") {
          nodeHub.handleMessage(ws, String(message));
        }
      },
    },
  });

  const boundPort = server.port ?? config.port;
  config.port = boundPort;
  sessionManager.setServerPort(boundPort);

  let stopped = false;
  const localBeforeProbe = stores.listMachines().find((m) => m.kind === "local");
  const initialLocalUpdatedAt = localBeforeProbe?.updatedAt;
  const initialLocalCapsJson = localBeforeProbe ? JSON.stringify(localBeforeProbe.capabilities) : null;
  const localProbePromise = probeLocalMachine()
    .then((localCaps) => {
      if (stopped) return;
      const currentLocal = stores.listMachines().find((m) => m.kind === "local");
      if (
        currentLocal &&
        (currentLocal.updatedAt !== initialLocalUpdatedAt ||
          JSON.stringify(currentLocal.capabilities) !== initialLocalCapsJson)
      ) {
        return;
      }
      const machine = stores.upsertLocalMachine(localCaps);
      wsHub.broadcast({ type: "machine.updated", machine });
    })
    .catch(() => {
      // Non-fatal: operator can re-probe from Node Fleet.
    });

  // Lets browsers notice a half-open connection, and closes sockets whose token has expired.
  const wsHeartbeat = setInterval(() => wsHub.heartbeat(), WS_HEARTBEAT_INTERVAL_MS);
  wsHeartbeat.unref();

  // Anonymous usage heartbeat (issue #59). Only schedules in release binaries;
  // source checkouts and tests never send. Remote nodes never reach this code.
  const telemetry =
    overrides.telemetry === false
      ? null
      : new TelemetrySender({ dataDir: config.dataDir, stores, ...(overrides.telemetry ?? {}) });
  telemetry?.start();

  const stop = () => {
    stopped = true;
    clearInterval(wsHeartbeat);
    telemetry?.stop();
    void browserHub.shutdown();
    nodeHub.disconnectAll();
    sessionManager.stopAll();
    burp.close();
    server.stop(true);
    db.close();
  };

  return {
    config,
    port: boundPort,
    url: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${boundPort}`,
    stores,
    wsHub,
    nodeHub,
    browserHub,
    sessionManager,
    orchestrator,
    caido,
    burp,
    telemetry,
    localProbePromise,
    stop,
  };
}
