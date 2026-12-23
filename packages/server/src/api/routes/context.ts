import type { AuthPrincipal, Engagement, HostAddressResolver } from "@riftor/contracts";
import type { BrowserHub } from "../../browser/browserHub.ts";
import type { BurpMcpClient } from "../../burp/burpMcpClient.ts";
import type { CaidoClient } from "../../caido/caidoClient.ts";
import type { RiftorConfig } from "../../config.ts";
import type { RiftorStores } from "../../db/stores.ts";
import type { RiftorMcpServer } from "../../mcp/mcpServer.ts";
import type { WebhookNotifier } from "../../network/webhookNotifier.ts";
import type { NodeHub } from "../../runtime/nodeHub.ts";
import type { EngagementOrchestrator } from "../../runtime/orchestrator.ts";
import type { SessionManager, SessionTokenContext } from "../../runtime/sessionManager.ts";
import type { RequestMetrics } from "../requestMetrics.ts";
import type { WsHub } from "../wsHub.ts";

export interface RouteDeps {
  config: RiftorConfig;
  stores: RiftorStores;
  wsHub: WsHub;
  nodeHub?: NodeHub;
  browserHub?: BrowserHub;
  sessionManager: SessionManager;
  orchestrator: EngagementOrchestrator;
  mcpServer: RiftorMcpServer;
  caido: CaidoClient;
  burp: BurpMcpClient;
  webhookNotifier?: WebhookNotifier;
  /** DNS resolver for private-host checks (tests inject a fake). */
  hostAddressResolver?: HostAddressResolver | undefined;
}

/**
 * A request that already passed authentication and the role checks in `routes.ts`.
 * Exactly one of `principal` and `sessionCtx` is set.
 */
export interface RouteContext extends RouteDeps {
  req: Request;
  url: URL;
  path: string;
  method: string;
  /** The master token or an access token. */
  principal: AuthPrincipal | null;
  /** An agent's session token. */
  sessionCtx: SessionTokenContext | null;
  metrics: RequestMetrics;
  /** When the server started, as from `Date.now()`. */
  startedAt: number;
}

/** A request below `/api/engagements/<id>`. */
export interface EngagementRouteContext extends RouteContext {
  engId: string;
  eng: Engagement;
  /** The path after the engagement, without a leading slash. */
  sub: string;
}

/** Answers a request, or returns null to leave it to the next group. */
export type RouteGroup = (ctx: RouteContext) => Promise<Response | null>;
