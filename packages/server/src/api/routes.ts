import { existsSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import {
  ACTIVITY_TYPES,
  evaluateScopeHost,
  validateScopeEntries,
  isInfraHost,
  isPrivateOrRestrictedHost,
  normalizeHost,
  type AccessRole,
  type ActivityType,
  type AgentRole,
  type AssetCoverageStatus,
  type AssetKind,
  type AuthPrincipal,
  type BrowserInputEvent,
  type EvidenceKind,
  type EvidenceSource,
  type ExplorationNodeKind,
  type ExplorationNodeStatus,
  type FindingConfidence,
  type FindingReviewState,
  type FindingSeverity,
  type FindingStatus,
  type Machine,
  type MachineKind,
  type NoiseProfile,
  type ProviderKind,
  type Scope,
  type SessionProviderBinary,
  type Loose,
  omitUndefined,
  type DeletedFinding,
} from "@riftor/contracts";
import { buildCurlFromCaido, type CaidoClient } from "../caido/caidoClient.ts";
import { type BurpMcpClient, burpToolRequiresDestination, inspectBurpCallArguments } from "../burp/burpMcpClient.ts";
import { BrowserHttpError, type BrowserHub } from "../browser/browserHub.ts";
import { loadSecrets, saveSecrets, type EngagementWebhookOverride, type RiftorConfig } from "../config.ts";
import { exportEngagementArchive, importEngagementArchive } from "../db/archive.ts";
import { findCandidateDuplicates, FindingMergeError, mergeDuplicateFinding } from "../db/findingDedup.ts";
import type { RiftorStores } from "../db/stores.ts";
import { SAMPLE_ENGAGEMENT_NAME, seedSampleEngagement } from "../db/sampleEngagement.ts";
import type { RiftorMcpServer } from "../mcp/mcpServer.ts";
import { configureTailscaleServe, getTailscaleStatus } from "../network/tailscale.ts";
import { DEFAULT_WEBHOOK_EVENTS, VALID_WEBHOOK_EVENTS, type WebhookNotifier } from "../network/webhookNotifier.ts";
import type { NodeHub } from "../runtime/nodeHub.ts";
import { OrchestrationInputError, type EngagementOrchestrator } from "../runtime/orchestrator.ts";
import { ApprovalDeliveryError, type SessionManager, type SessionTokenContext } from "../runtime/sessionManager.ts";
import { probeLocalMachine, probeSshMachine } from "../runtime/sshTransport.ts";
import { assessMachineReadiness, findRecentProviderAuthError, SESSION_PROVIDERS, type ProviderModelCheck } from "../runtime/readiness.ts";
import { classifySessionError } from "../runtime/errorClassifier.ts";
import { ReportRedactor } from "../security/redact.ts";
import { redactForViewer } from "../security/viewerRedaction.ts";
import {
  extractHeaderToken,
  tokensEqual,
  webUiContentSecurityPolicy,
} from "../security/tokenAuth.ts";
import { generateReport, type ReportFormat, type ReviewFilter } from "../security/reports.ts";
import { parseScopeText } from "../security/scopeParser.ts";
import { resolveScopedWorkdir } from "../security/scopedWorkdir.ts";
import { sessionFindingWriteError, sessionSubtreeIds } from "../security/sessionAuthority.ts";
import { recordReportGenerated } from "../telemetry/rollup.ts";
import { buildTelemetryPreview } from "../telemetry/sender.ts";
import { resolveTelemetryStatus, updateTelemetrySettings } from "../telemetry/settings.ts";
import { RIFTOR_VERSION } from "../version.ts";
import { compressResponse } from "./compression.ts";
import { internalError } from "./internalError.ts";
import { RequestMetrics, routeLabel } from "./requestMetrics.ts";
import type { WsHub } from "./wsHub.ts";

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
}

function extractHostForScope(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    try {
      return normalizeHost(new URL(trimmed).hostname);
    } catch {
      return normalizeHost(trimmed);
    }
  }
  if (trimmed.includes("::") && !trimmed.startsWith("[")) {
    return normalizeHost(`[${trimmed}]`);
  }
  return normalizeHost(trimmed);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function errJson(message: string, status = 400): Response {
  return json({ error: message }, status);
}

function isFindingReviewState(value: unknown): value is FindingReviewState {
  return value === "needs_review" || value === "approved" ||
    value === "rejected" || value === "needs_more_evidence";
}

/** Reads `limit` and `before` from a transcript request. Null when `before` isn't a sequence number. */
function parseMessagePage(
  params: URLSearchParams,
  { defaultLimit, maxLimit }: { defaultLimit: number; maxLimit: number },
): Loose<{ limit: number; before?: number }> | null {
  const limit = Math.trunc(Number(params.get("limit")));
  const before = params.get("before");
  if (before !== null && !/^\d{1,15}$/.test(before)) return null;
  return {
    limit: limit > 0 ? Math.min(limit, maxLimit) : defaultLimit,
    before: before === null ? undefined : Number(before),
  };
}

async function readJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

/**
 * REST auth token: `Authorization: Bearer …` header only. Query-string tokens
 * (`?token=`) are *not* accepted on `/api/*` or `/mcp` — they leak into proxy
 * and access logs, shell history, Referer and browser history. Query tokens
 * remain accepted on WebSocket upgrades (`/ws`, `/ws/node`, see
 * `extractWsToken`) where browsers cannot send an Authorization header, and
 * the web bootstrap (`#token=` / `?token=` on the initial page load) is
 * consumed client-side. The `url` parameter is kept for call-site compatibility.
 */
export function extractBearerToken(req: Request, _url?: URL): string | null {
  return extractHeaderToken(req);
}

export { extractWsToken, tokensEqual } from "../security/tokenAuth.ts";

function serveStaticFile(webDistPath: string, url: URL): Response {
  const { pathname, host } = url;
  // Subresource requests can start before the bootstrap removes a query token.
  const headers = new Headers({
    "Content-Security-Policy": webUiContentSecurityPolicy(host),
    "Referrer-Policy": "no-referrer",
  });
  if (!existsSync(webDistPath)) {
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return new Response(
      `<!doctype html><html><body style="font-family:sans-serif;background:#090d14;color:#e2e8f0;padding:2rem"><h1>Riftor Control Plane</h1><p>API is running. Build web UI with <code>bun run build</code> to serve Mission Control at <code>/</code>.</p></body></html>`,
      { headers },
    );
  }
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const root = resolve(webDistPath);
  let target = resolve(root, normalize(rel));
  if (!target.startsWith(root)) {
    return errJson("Forbidden", 403);
  }
  // The build puts a content hash in these names, so one never changes. A missing
  // one belongs to another version: the page instead of it would only break later.
  const isHashedAsset = rel.startsWith("assets/");
  if (!existsSync(target)) {
    if (isHashedAsset) return errJson("Not found", 404);
    target = join(root, "index.html");
  }
  if (url.searchParams.has("token")) headers.set("Cache-Control", "no-store");
  else if (target.endsWith(".html")) headers.set("Cache-Control", "no-cache");
  else if (isHashedAsset) headers.set("Cache-Control", "public, max-age=31536000, immutable");
  return new Response(Bun.file(target), { headers });
}

export function createHttpHandler(deps: RouteDeps) {
  const { config, stores, wsHub, nodeHub, browserHub, sessionManager, orchestrator, mcpServer, caido, burp, webhookNotifier } = deps;

  const startedAt = Date.now();
  const metrics = new RequestMetrics();

  return async function handleRequest(req: Request, _clientIp = ""): Promise<Response> {
    const requestId = crypto.randomUUID();
    const started = performance.now();
    let response: Response;
    // Cover failures before dispatch (including identity lookups) and rejected
    // promises returned by route handlers, not just exceptions in the route body.
    try {
      response = await dispatch(req);
      if (response.status === 500) response = internalError(req, requestId);
    } catch (error) {
      response = internalError(req, requestId, error);
    }
    const route = routeLabel(req.method, URL.parse(req.url)?.pathname ?? "");
    const durationMs = performance.now() - started;
    metrics.record(route, response.status, durationMs);
    if (config.logRequests) {
      console.error(JSON.stringify({
        event: "http.request",
        at: new Date().toISOString(),
        requestId,
        route,
        status: response.status,
        durationMs: Math.round(durationMs * 10) / 10,
      }));
    }
    response.headers.set("X-Request-Id", requestId);
    // Reading the body can still fail, for example for a file that was just deleted.
    return await compressResponse(req, response).catch((error: unknown) => internalError(req, requestId, error));
  };

  async function dispatch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    if (path === "/api/health" && method === "GET") {
      const ok = stores.isReadable();
      return json({
        ok,
        service: "riftor",
        version: RIFTOR_VERSION,
        bindMode: config.bindMode,
        database: ok ? "ok" : "unreadable",
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      }, ok ? 200 : 503);
    }

    const isApi = path.startsWith("/api/") || path === "/mcp";
    if (!isApi) {
      return serveStaticFile(config.webDistPath, url);
    }

    const token = extractBearerToken(req, url);
    if (!token) {
      return errJson("Unauthorized", 401);
    }

    let principal: AuthPrincipal | null = null;
    let sessionCtx: SessionTokenContext | null = null;

    if (tokensEqual(token, config.authToken)) {
      principal = { isMaster: true, role: "admin", label: "Operator (Master)" };
    } else {
      principal = stores.verifyAccessToken(token);
      if (!principal) {
        sessionCtx = sessionManager.verifySessionToken(token);
      }
    }

    if (!principal && !sessionCtx) {
      return errJson("Unauthorized", 401);
    }

    // Install-wide side effects that are not admin-only (#195): they act on
    // the shared Chromium runtime, global machines, or create engagements
    // outside any pin, so they require an unscoped principal (master token or
    // an access token without an engagement). Unscoped operators keep access;
    // engagement-scoped tokens of any role and session tokens get 403. This is
    // checked before the engagement-pin regex so /api/engagements/sample gets
    // the explicit install-wide error instead of an incidental "another
    // engagement" 403.
    const isInstallWideOperatorPath =
      (path === "/api/browser/install" && method === "POST") ||
      (path === "/api/engagements/sample" && method === "POST") ||
      (path === "/api/engagements/import" && method === "POST") ||
      (/^\/api\/machines\/[^/]+\/(probe|readiness)$/.test(path) && method === "POST");
    if (isInstallWideOperatorPath && (!principal || principal.engagementId)) {
      return errJson("Forbidden: install-wide action requires an unscoped token", 403);
    }

    // Session-scoped tokens can only touch their own engagement or /api/agent/*.
    // The global /mcp endpoint is operator-only: agent sessions get MCP tools through the extension.
    if (sessionCtx && !principal) {
      if (path === "/mcp") {
        return errJson("Forbidden: session tokens cannot access global /mcp", 403);
      }
      const engMatch = path.match(/^\/api\/engagements\/([^/]+)/);
      if (engMatch && decodeURIComponent(engMatch[1]!) !== sessionCtx.engagementId) {
        return errJson("Forbidden: token scoped to another engagement", 403);
      }
      if (!engMatch && !path.startsWith("/api/agent/")) {
        return errJson("Forbidden: operator token required", 403);
      }
    }

    // User-scoped RBAC (viewer / operator / admin)
    if (principal) {
      if (principal.engagementId) {
        if (path === "/mcp") {
          return errJson("Forbidden: engagement-scoped token cannot access global /mcp", 403);
        }
        const engMatch = path.match(/^\/api\/engagements\/([^/]+)/);
        if (engMatch && decodeURIComponent(engMatch[1]!) !== principal.engagementId) {
          return errJson("Forbidden: token restricted to another engagement", 403);
        }
      }

      if (principal.role === "viewer") {
        const isSafeRead =
          method === "GET" ||
          /^\/api\/engagements\/[^/]+\/scope\/check$/.test(path);
        if (!isSafeRead) {
          return errJson("Forbidden: viewer token is read-only", 403);
        }
      }

      // Admin-only surfaces that act on the whole install rather than one
      // engagement (#133). Keep this list as the single source of truth: the
      // role check and the scoped-admin check below both use it, so a new
      // install-wide endpoint cannot be guarded by one and missed by the other.
      const isInstallWideAdminPath =
        path.startsWith("/api/access/") ||
        path.startsWith("/api/nodes/") ||
        path === "/api/tailscale/serve" ||
        path === "/api/secrets" ||
        path === "/api/notifications/test" ||
        path === "/api/caido/config" ||
        (path === "/api/settings/telemetry" && method === "PUT") ||
        (path === "/api/machines" && method === "POST") ||
        (/^\/api\/machines\/[^/]+$/.test(path) && method === "DELETE");

      // POST /api/engagements is admin-only only for scoped principals:
      // scoped admins may create engagements, scoped operators may not. It is
      // engagement-specific rather than install-wide, so it is not part of the
      // scoped-admin block below.
      const isAdminOnlyPath =
        isInstallWideAdminPath ||
        (path === "/api/engagements" && method === "POST" && Boolean(principal.engagementId));
      if (isAdminOnlyPath && principal.role !== "admin") {
        return errJson("Forbidden: admin role required", 403);
      }

      // Install-wide endpoints require an unscoped admin (#133): an
      // engagement-scoped admin must not escape its engagement pin by minting
      // access/node tokens, managing machines, rewriting global secrets or
      // integration config (Caido/Burp/webhook via /api/secrets), toggling
      // Tailscale serve, or changing telemetry. The telemetry PUT handler keeps
      // its own scoped check as defense in depth.
      if (isInstallWideAdminPath && principal.engagementId) {
        return errJson("Forbidden: install-wide endpoint requires an unscoped admin token", 403);
      }
    }

    try {
      // ── Auth identity ──
      if (path === "/api/auth/me" && method === "GET") {
        return json({
          principal: principal ?? {
            isMaster: false,
            role: "operator",
            label: `Session ${sessionCtx?.sessionId}`,
            engagementId: sessionCtx?.engagementId,
          },
        });
      }

      // ── Metrics ──
      if (path === "/api/metrics" && method === "GET") {
        if (!principal || principal.engagementId) {
          return errJson("Forbidden: metrics cover the whole install and require an unscoped token", 403);
        }
        return json({
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          memoryBytes: process.memoryUsage.rss(),
          liveConnections: wsHub.clientCount,
          connectedNodes: nodeHub?.connectedCount ?? 0,
          ...stores.countWork(),
          http: metrics.summary(),
        });
      }

      // ── Tailscale status & serve ──
      if (path === "/api/tailscale/status" && method === "GET") {
        const status = await getTailscaleStatus(config.port, config.bindMode);
        return json(status);
      }
      if (path === "/api/tailscale/serve" && method === "POST") {
        const body = await readJsonBody<{ enable?: boolean; httpsPort?: number }>(req);
        const res = await configureTailscaleServe(
          config.port,
          Boolean(body.enable),
          config.bindMode,
          body.httpsPort ?? 443,
        );
        return json(res, res.ok ? 200 : 400);
      }

      // ── Access Tokens ──
      if (path === "/api/access/tokens" && method === "GET") {
        return json({ tokens: stores.listAccessTokens() });
      }
      if (path === "/api/access/tokens" && method === "POST") {
        const body = await readJsonBody<{
          label?: string;
          role?: AccessRole;
          engagementId?: string;
          expiresInHours?: number;
        }>(req);
        if (body.role !== undefined && body.role !== "admin" && body.role !== "operator" && body.role !== "viewer") {
          return errJson("role must be one of: admin, operator, viewer", 400);
        }
        if (body.expiresInHours !== undefined && (!Number.isFinite(body.expiresInHours) || body.expiresInHours <= 0)) {
          return errJson("expiresInHours must be a positive number", 400);
        }
        // Defense in depth (#133): the install-wide guard above already
        // rejects engagement-scoped principals on this path, but a scoped
        // caller must never mint a token for another engagement or unscoped
        // if that guard ever changes.
        if (principal?.engagementId && body.engagementId !== principal.engagementId) {
          return errJson("Forbidden: engagement-scoped token cannot mint tokens for another engagement or unscoped", 403);
        }
        const role: AccessRole = body.role ?? "operator";
        const created = stores.createAccessToken({
          label: body.label || "tailscale-user",
          role,
          engagementId: body.engagementId || undefined,
          expiresInHours: body.expiresInHours,
        });
        return json(created, 201);
      }
      const tokDelMatch = path.match(/^\/api\/access\/tokens\/([^/]+)$/);
      if (tokDelMatch && method === "DELETE") {
        const tokenId = decodeURIComponent(tokDelMatch[1]!);
        if (!stores.revokeAccessToken(tokenId)) {
          return errJson("Token not found or already revoked", 404);
        }
        wsHub.closeByTokenId(tokenId);
        return json({ ok: true });
      }

      // ── MCP Endpoint ──
      if (path === "/mcp" && method === "POST") {
        const body = await readJsonBody(req);
        // Defense in depth: an engagement-scoped principal is pinned to its engagement
        // inside every MCP tool, even though /mcp is already operator-only above.
        const rpcRes = await mcpServer.handleJsonRpc(body, { engagementId: principal?.engagementId });
        if (!rpcRes) return new Response(null, { status: 204 });
        return json(rpcRes);
      }

      // ── Snapshot / State ──
      if (path === "/api/state" && method === "GET") {
        const scopedEng = principal?.engagementId ?? sessionCtx?.engagementId;
        const engagements = scopedEng
          ? stores.listEngagements().filter((e) => e.id === scopedEng)
          : stores.listEngagements();
        const sessions = scopedEng ? stores.listSessions(scopedEng) : stores.listSessions();
        return json(redactForViewer(principal, {
          engagements,
          machines: stores.listMachines(),
          sessions,
          approvals: stores.listApprovals(undefined, scopedEng),
        }));
      }

      // ── Scope Text Parser ──
      if (path === "/api/scope/parse" && method === "POST") {
        const body = await readJsonBody<{ text?: string }>(req);
        return json(parseScopeText(String(body.text ?? "")));
      }

      // ── Engagements ──
      if (path === "/api/engagements" && method === "GET") {
        const scopedEng = principal?.engagementId ?? sessionCtx?.engagementId;
        const engagements = scopedEng
          ? stores.listEngagements().filter((e) => e.id === scopedEng)
          : stores.listEngagements();
        return json(redactForViewer(principal, { engagements }));
      }
      if (path === "/api/engagements/sample" && method === "POST") {
        const result = seedSampleEngagement(stores);
        wsHub.broadcast({ type: "engagement.updated", engagement: result.engagement });
        return json({ engagement: result.engagement }, 201);
      }
      if (path === "/api/engagements/import" && method === "POST") {
        if (!principal || principal.engagementId || (principal.role !== "admin" && principal.role !== "operator")) {
          return errJson("Forbidden: unscoped operator or admin required to import engagement", 403);
        }
        const body = await readJsonBody<unknown>(req);
        try {
          const result = importEngagementArchive(stores, body);
          wsHub.broadcast({ type: "engagement.updated", engagement: result.engagement });
          return json(result, 201);
        } catch (err) {
          return errJson(err instanceof Error ? err.message : String(err), 400);
        }
      }
      if (path === "/api/engagements" && method === "POST") {
        const body = await readJsonBody<{
          name?: string;
          workdir?: string;
          scope?: Partial<Scope>;
          noiseProfile?: NoiseProfile;
          budgetUsd?: number;
        }>(req);
        if (!body.name) return errJson("name is required");
        const scope = omitUndefined<Scope>({
          target: body.scope?.target || body.name,
          platform: body.scope?.platform,
          bountyRange: body.scope?.bountyRange,
          inScope: body.scope?.inScope ?? (body.scope?.target ? [body.scope.target] : []),
          outOfScope: body.scope?.outOfScope ?? [],
          mode: body.scope?.mode ?? "strict",
          notes: body.scope?.notes,
        });
        const scopeWarnings = validateScopeEntries(scope);
        if (scopeWarnings.length) {
          return errJson(`Invalid scope: ${scopeWarnings.map((w) => w.message).join("; ")}`, 400);
        }
        const engagement = stores.createEngagement({
          name: body.name,
          workdir: body.workdir,
          scope,
          noiseProfile: body.noiseProfile,
          budgetUsd: body.budgetUsd,
        });
        wsHub.broadcast({ type: "engagement.updated", engagement });
        return json({ engagement }, 201);
      }

      const engMatch = path.match(/^\/api\/engagements\/([^/]+)(?:\/(.*))?$/);
      if (engMatch) {
        const engId = decodeURIComponent(engMatch[1]!);
        const sub = engMatch[2] || "";
        const eng = stores.getEngagement(engId);
        if (!eng) return errJson("Engagement not found", 404);

        if (sub === "" && method === "PATCH") {
          if (sessionCtx) {
            return errJson("Forbidden: session tokens cannot modify engagement settings", 403);
          }
          const body = await readJsonBody<{
            name?: string;
            noiseProfile?: NoiseProfile;
            budgetUsd?: number | null;
            status?: "active" | "paused" | "archived";
            scope?: Scope;
          }>(req);
          if (body.scope) {
            const scopeWarnings = validateScopeEntries(body.scope);
            if (scopeWarnings.length) {
              return errJson(`Invalid scope: ${scopeWarnings.map((w) => w.message).join("; ")}`, 400);
            }
          }
          const updated = stores.updateEngagement(engId, body)!;
          wsHub.broadcast({ type: "engagement.updated", engagement: updated });
          if (body.scope) {
            void browserHub?.updateEngagementScope(engId, updated.scope);
          }
          return json({ engagement: updated });
        }

        if (sub === "" && method === "DELETE") {
          if (!principal || principal.engagementId) {
            return errJson("Forbidden: unscoped operator or admin required to delete engagement", 403);
          }
          for (const s of stores.listSessions(engId)) {
            sessionManager.stopSession(s.id);
          }
          await browserHub?.cleanupEngagement(engId);
          stores.deleteEngagement(engId);
          wsHub.broadcast({ type: "engagement.deleted", engagementId: engId });
          return json({ ok: true });
        }

        if (sub === "snapshot" && method === "GET") {
          return json(redactForViewer(principal, stores.getSnapshot(engId)));
        }

        if (sub === "archive" && method === "GET") {
          if (!principal || (principal.role !== "admin" && principal.role !== "operator")) {
            return errJson("Forbidden: operator or admin token required to export archive", 403);
          }
          return json(exportEngagementArchive(stores, engId));
        }

        if (sub === "scope" && method === "PUT") {
          if (sessionCtx) {
            return errJson("Forbidden: session tokens cannot modify engagement scope", 403);
          }
          const body = await readJsonBody<Partial<Scope>>(req);
          const nextScope: Scope = {
            ...eng.scope,
            ...body,
            inScope: body.inScope ?? eng.scope.inScope,
            outOfScope: body.outOfScope ?? eng.scope.outOfScope,
          };
          const scopeWarnings = validateScopeEntries(nextScope);
          if (scopeWarnings.length) {
            return errJson(`Invalid scope: ${scopeWarnings.map((w) => w.message).join("; ")}`, 400);
          }
          const updated = stores.updateEngagement(engId, { scope: nextScope })!;
          wsHub.broadcast({ type: "engagement.updated", engagement: updated });
          void browserHub?.updateEngagementScope(engId, updated.scope);
          return json({ engagement: updated });
        }

        if (sub === "scope/check" && method === "POST") {
          const body = await readJsonBody<{ host?: string }>(req);
          if (!body.host) return errJson("host is required");
          return json(evaluateScopeHost(body.host, eng.scope));
        }

        if (sub === "assets" && method === "GET") {
          return json(redactForViewer(principal, { assets: stores.listAssets(engId) }));
        }

        if (sub === "assets/bulk" && method === "POST") {
          const body = await readJsonBody<{
            items?: Array<{ kind: AssetKind; value: string; parentValue?: string; tags?: string[] }>;
            sessionId?: string;
          }>(req);
          const res = stores.bulkAddAssets(
            engId,
            (body.items ?? []).map((item) => ({
              ...item,
              discoveredBySessionId: body.sessionId ?? sessionCtx?.sessionId,
              machineId: sessionCtx?.machineId,
            })),
          );
          for (const asset of res.assets) {
            wsHub.broadcast({ type: "asset.upserted", asset });
          }
          return json(res, 201);
        }

        const assetIdMatch = sub.match(/^assets\/([^/]+)$/);
        if (assetIdMatch && method === "PATCH") {
          const assetId = decodeURIComponent(assetIdMatch[1]!);
          if (!stores.listAssets(engId).some((a) => a.id === assetId)) {
            return errJson("Asset not found", 404);
          }
          const body = await readJsonBody<{ coverageStatus?: AssetCoverageStatus }>(req);
          if (!body.coverageStatus) return errJson("coverageStatus required");
          const asset = stores.updateAssetCoverage(assetId, body.coverageStatus);
          if (!asset) return errJson("Asset not found", 404);
          wsHub.broadcast({ type: "asset.upserted", asset });
          return json({ asset });
        }

        if (sub === "exploration" && method === "GET") {
          return json(redactForViewer(principal, { nodes: stores.listExploration(engId) }));
        }

        if (sub === "exploration" && method === "POST") {
          const body = await readJsonBody<{
            kind?: ExplorationNodeKind;
            title?: string;
            detail?: string;
            status?: ExplorationNodeStatus;
            parentId?: string;
            assignedSessionId?: string;
            anchorAssetIds?: string[];
          }>(req);
          if (!body.kind || !body.title) return errJson("kind and title are required");
          const node = stores.addExplorationNode(engId, {
            kind: body.kind,
            title: body.title,
            detail: body.detail,
            status: body.status,
            parentId: body.parentId,
            assignedSessionId: body.assignedSessionId ?? sessionCtx?.sessionId,
            anchorAssetIds: body.anchorAssetIds,
          });
          wsHub.broadcast({ type: "exploration.upserted", node });
          return json({ node }, 201);
        }

        const expIdMatch = sub.match(/^exploration\/([^/]+)$/);
        if (expIdMatch && method === "PATCH") {
          const nodeId = decodeURIComponent(expIdMatch[1]!);
          if (!stores.listExploration(engId).some((n) => n.id === nodeId)) {
            return errJson("Exploration node not found", 404);
          }
          const body = await readJsonBody<{ status?: ExplorationNodeStatus; detail?: string }>(req);
          const node = stores.updateExplorationNode(nodeId, body);
          if (!node) return errJson("Exploration node not found", 404);
          wsHub.broadcast({ type: "exploration.upserted", node });
          return json({ node });
        }

        if (sub === "activity" && method === "GET") {
          const p = url.searchParams;
          const rawTypes = (p.get("type") || "").split(",").map((t) => t.trim()).filter(Boolean);
          const invalid = rawTypes.filter((t) => !(ACTIVITY_TYPES as readonly string[]).includes(t));
          if (invalid.length > 0) return errJson(`Unknown activity type: ${invalid.join(", ")}`);
          const isoOrUndefined = (v: string | null) => {
            if (!v) return undefined;
            const ms = Date.parse(v);
            return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
          };
          const since = isoOrUndefined(p.get("since"));
          const until = isoOrUndefined(p.get("until"));
          if (since === null || until === null) return errJson("since/until must be ISO-8601 timestamps");
          const limit = p.get("limit") ? Number(p.get("limit")) : undefined;
          if (limit !== undefined && !Number.isFinite(limit)) return errJson("limit must be a number");
          return json(redactForViewer(principal,
            stores.listActivity(engId, {
              q: p.get("q") || undefined,
              sessionId: p.get("sessionId") || undefined,
              machineId: p.get("machineId") || undefined,
              types: rawTypes as ActivityType[],
              since,
              until,
              limit,
              cursor: p.get("cursor") || undefined,
            })),
          );
        }

        if (sub === "findings" && method === "GET") {
          return json(redactForViewer(principal, { findings: stores.listFindings(engId) }));
        }

        if (sub === "findings" && method === "POST") {
          const body = await readJsonBody<{
            title?: string;
            severity?: FindingSeverity;
            confidence?: FindingConfidence;
            status?: FindingStatus;
            description?: string;
            endpoint?: string;
            steps?: string[];
            impact?: string;
            remediation?: string;
            cvss?: string;
            cwe?: string;
            references?: string[];
            tags?: string[];
            assetIds?: string[];
            evidenceIds?: string[];
            reviewState?: FindingReviewState;
            reviewRationale?: string;
            reviewedBy?: string;
            reviewedAt?: string;
            createdBySessionId?: string;
          }>(req);
          if (!body.title) return errJson("title is required");
          const createdBySessionId = sessionCtx?.sessionId ?? body.createdBySessionId;
          const isAgentCreated = Boolean(sessionCtx || createdBySessionId);
          if (!isAgentCreated && body.reviewState !== undefined && !isFindingReviewState(body.reviewState)) {
            return errJson("Invalid reviewState");
          }
          const { reviewState, reviewRationale, reviewedBy: _reviewedBy, reviewedAt: _reviewedAt, ...findingInput } = body;
          if (!isAgentCreated && reviewRationale !== undefined && typeof reviewRationale !== "string") {
            return errJson("reviewRationale must be a string");
          }
          const res = stores.addFinding(engId, {
            ...findingInput,
            title: body.title,
            createdBySessionId,
            reviewState: isAgentCreated ? "needs_review" : reviewState ?? "approved",
            ...(isAgentCreated
              ? {}
              : { reviewRationale, reviewedBy: principal!.label, reviewedAt: new Date().toISOString() }),
          });
          wsHub.broadcast({ type: "finding.upserted", finding: res.finding });
          return json(res, 201);
        }

        if (sub === "findings/duplicates" && method === "GET") {
          const groups = findCandidateDuplicates(stores.listFindings(engId));
          return json(redactForViewer(principal, { groups }));
        }

        const findingMergeMatch = sub.match(/^findings\/([^/]+)\/merge$/);
        if (findingMergeMatch && method === "POST") {
          if (!principal || (principal.role !== "admin" && principal.role !== "operator")) {
            return errJson("Forbidden: operator or admin token required to merge findings", 403);
          }
          const canonicalId = decodeURIComponent(findingMergeMatch[1]!);
          const body = await readJsonBody<{ duplicateId?: unknown }>(req);
          if (typeof body.duplicateId !== "string" || !body.duplicateId.trim()) {
            return errJson("duplicateId is required", 400);
          }
          try {
            const { canonical, duplicate } = mergeDuplicateFinding(
              stores,
              engId,
              canonicalId,
              body.duplicateId.trim(),
              principal.label,
            );
            wsHub.broadcast({ type: "finding.upserted", finding: canonical });
            wsHub.broadcast({ type: "finding.upserted", finding: duplicate });
            return json({ canonical, duplicate });
          } catch (err) {
            if (err instanceof FindingMergeError) {
              return errJson(err.message, err.statusCode);
            }
            throw err;
          }
        }

        const findingIdMatch = sub.match(/^findings\/([^/]+)$/);
        if (findingIdMatch) {
          const fId = decodeURIComponent(findingIdMatch[1]!);
          if (method === "PATCH") {
            const body = await readJsonBody<Record<string, unknown>>(req);
            if (sessionCtx && (body.reviewState !== undefined || body.reviewRationale !== undefined)) {
              return errJson("Forbidden: session tokens cannot make human review decisions", 403);
            }
            const { reviewState, reviewRationale, reviewedBy: _reviewedBy, reviewedAt: _reviewedAt, ...findingPatch } = body;
            if (reviewState !== undefined && !isFindingReviewState(reviewState)) {
              return errJson("Invalid reviewState");
            }
            if (reviewRationale !== undefined && typeof reviewRationale !== "string") {
              return errJson("reviewRationale must be a string");
            }
            const reviewRequested = reviewState !== undefined || reviewRationale !== undefined;
            const current = stores.getFinding(fId, engId);
            if (!current) return errJson("Finding not found", 404);
            if (sessionCtx) {
              const gateError = sessionFindingWriteError(stores, engId, sessionCtx.sessionId, current);
              if (gateError) return errJson(gateError, 403);
            }
            // A new decision without a rationale must not inherit the previous decision's rationale.
            const stateChanged = reviewState !== undefined && reviewState !== current.reviewState;
            const finding = stores.updateFinding(fId, {
              ...findingPatch,
              reviewState,
              reviewRationale: reviewRationale ?? (stateChanged ? "" : undefined),
              ...(principal && reviewRequested
                ? { reviewedBy: principal.label, reviewedAt: new Date().toISOString() }
                : {}),
            }, engId);
            if (!finding) return errJson("Finding not found", 404);
            wsHub.broadcast({ type: "finding.upserted", finding });
            return json({ finding });
          }
          if (method === "DELETE") {
            const current = stores.getFinding(fId, engId);
            if (!current) return errJson("Finding not found", 404);
            if (sessionCtx) {
              const gateError = sessionFindingWriteError(stores, engId, sessionCtx.sessionId, current);
              if (gateError) return errJson(gateError, 403);
            }
            const deleted = stores.deleteFinding(fId, engId);
            if (!deleted) return errJson("Finding not found", 404);
            wsHub.broadcast({
              type: "finding.deleted",
              engagementId: engId,
              findingId: fId,
              finding: omitUndefined<DeletedFinding>({
                number: current.number,
                title: current.title,
                severity: current.severity,
                reviewState: current.reviewState,
                createdBySessionId: current.createdBySessionId,
              }),
              actor: sessionCtx
                ? (stores.getSession(sessionCtx.sessionId)?.title ?? `Session ${sessionCtx.sessionId}`)
                : (principal?.label ?? "Operator"),
              actorKind: sessionCtx ? "session" : "operator",
              ...(sessionCtx ? { sessionId: sessionCtx.sessionId } : {}),
            });
            return json({ ok: true });
          }
        }

        if (sub === "evidence" && method === "GET") {
          // Asking for receipts by ID includes what they captured. Ask for the ones to compare
          // together: a viewer's `[REDACTED_*_N]` numbers only match up within one response.
          const ids = url.searchParams.get("ids");
          const evidence = ids !== null
            ? stores.getEvidence(engId, ids.split(","))
            : stores.listEvidenceSummaries(engId, url.searchParams.get("findingId") || undefined);
          const verify = stores.verifyEvidenceChain(engId);
          return json(redactForViewer(principal, { evidence, chainValid: verify.valid, brokenAtId: verify.brokenAtId }));
        }

        if (sub === "evidence" && method === "POST") {
          const body = await readJsonBody<{
            findingId?: string;
            assetId?: string;
            kind?: EvidenceKind;
            title?: string;
            filename?: string;
            filePath?: string;
            caidoRequestId?: string;
            rawRequest?: string;
            rawResponse?: string;
            curlCommand?: string;
            content?: string;
            createdBySessionId?: string;
            machineId?: string;
            source?: EvidenceSource;
          }>(req);
          if (!body.title || !body.kind) return errJson("kind and title are required");
          if (body.source !== undefined && !["caido", "http", "agent", "manual"].includes(body.source)) {
            return errJson("Invalid evidence source");
          }
          if (body.findingId) {
            const finding = stores.getFinding(body.findingId, engId);
            if (!finding) return errJson("Finding not found in this engagement", 404);
            if (sessionCtx) {
              const gateError = sessionFindingWriteError(stores, engId, sessionCtx.sessionId, finding);
              if (gateError) return errJson(gateError, 403);
            }
          }
          if (body.assetId && !stores.listAssets(engId).some((a) => a.id === body.assetId)) {
            return errJson("Asset not found in this engagement", 404);
          }
          const evidence = stores.addEvidence(engId, {
            ...body,
            kind: body.kind,
            title: body.title,
            createdBySessionId: sessionCtx?.sessionId ?? body.createdBySessionId,
            machineId: sessionCtx?.machineId ?? body.machineId,
            // Agents cannot label their own receipts as human or proxy captures.
            source: sessionCtx ? "agent" : body.source ?? "manual",
          });
          wsHub.broadcast({ type: "evidence.created", evidence });
          if (body.findingId) {
            const updatedFinding = stores.getFinding(body.findingId, engId);
            if (updatedFinding) wsHub.broadcast({ type: "finding.upserted", finding: updatedFinding });
          }
          return json({ evidence }, 201);
        }

        if (sub === "methodology" && method === "GET") {
          return json(redactForViewer(principal, { items: stores.listMethodology(engId) }));
        }

        if (sub === "methodology/toggle" && method === "POST") {
          const body = await readJsonBody<{ item?: string; checked?: boolean; notes?: string }>(req);
          if (!body.item) return errJson("item is required");
          const item = stores.toggleMethodology(engId, body.item, body.checked, body.notes);
          if (!item) return errJson(`Methodology item not found: ${body.item}`, 404);
          wsHub.broadcast({ type: "methodology.updated", item });
          return json({ item });
        }

        if (sub === "notes" && method === "GET") {
          return json(redactForViewer(principal, { notes: stores.listNotes(engId) }));
        }

        if (sub === "notes" && method === "POST") {
          const body = await readJsonBody<{ text?: string; author?: string }>(req);
          if (!body.text) return errJson("text is required");
          // Session tokens always author as themselves so authorship can't be forged (#137).
          const note = stores.addNote(
            engId, body.text, sessionCtx?.sessionId ?? (body.author || "operator"), sessionCtx?.sessionId,
          );
          wsHub.broadcast({ type: "note.created", note });
          return json({ note }, 201);
        }

        const noteIdMatch = sub.match(/^notes\/([^/]+)$/);
        if (noteIdMatch && method === "DELETE") {
          const noteId = decodeURIComponent(noteIdMatch[1]!);
          const note = stores.getNoteOwnership(engId, noteId);
          if (!note) {
            return errJson("Note not found", 404);
          }
          if (sessionCtx && note.author_session_id !== sessionCtx.sessionId) {
            return errJson("Forbidden: session tokens can only delete their own notes", 403);
          }
          if (!stores.deleteNote(noteId)) return errJson("Note not found", 404);
          wsHub.broadcast({ type: "note.deleted", engagementId: engId, noteId });
          return json({ ok: true });
        }

        if (sub === "report" && method === "GET") {
          const formatParam = url.searchParams.get("format")?.toLowerCase() ?? "markdown";
          if (!["markdown", "hackerone", "json", "sarif", "html", "pdf"].includes(formatParam)) {
            return errJson("Invalid report format");
          }
          const reviewFilter = url.searchParams.get("reviewFilter") ?? "non_rejected";
          if (!["non_rejected", "approved", "all"].includes(reviewFilter)) {
            return errJson("Invalid reviewFilter");
          }
          const redacted = url.searchParams.get("redacted") !== "false";
          if (!redacted && principal?.role !== "admin" && principal?.role !== "operator") {
            return errJson("Forbidden: unredacted exports require an operator or admin token", 403);
          }

          const format = formatParam as ReportFormat;
          const redactor = redacted ? new ReportRedactor() : undefined;
          const content = generateReport(format, {
            engagement: eng,
            findings: stores.listFindings(engId),
            evidence: stores.listEvidence(engId),
            assets: stores.listAssets(engId),
            methodology: stores.listMethodology(engId),
            chainValid: stores.verifyEvidenceChain(engId).valid,
            reviewFilter: reviewFilter as ReviewFilter,
            redacted,
            redactor,
          });
          // Local per-day count for usage telemetry; skipped while telemetry is off
          // and for the synthetic sample engagement.
          if (eng.name !== SAMPLE_ENGAGEMENT_NAME && resolveTelemetryStatus({ dataDir: config.dataDir }).status.active) {
            try {
              recordReportGenerated(stores.db, format, redacted);
            } catch {
              // never fail an export over telemetry bookkeeping
            }
          }
          if (format === "pdf" && url.searchParams.get("raw") === "1") {
            const safeSlug = eng.slug.replace(/[^a-zA-Z0-9._-]/g, "-") || "engagement";
            return new Response(Buffer.from(content, "ascii"), {
              status: 200,
              headers: {
                "Content-Type": "application/pdf",
                "Cache-Control": "no-store",
                "Content-Disposition": `attachment; filename="${safeSlug}-report.pdf"`,
              },
            });
          }
          return json({
            format,
            ...(format === "pdf"
              ? { encoding: "base64" as const, content: Buffer.from(content, "ascii").toString("base64") }
              : { content }),
            redacted,
            redactionSummary: redactor?.summary ?? { totalReplacements: 0, byCategory: {} },
          });
        }

        if (sub === "scans" && method === "POST") {
          if (sessionCtx) {
            return errJson("Forbidden: session tokens cannot start scans", 403);
          }
          const body = await readJsonBody<{
            target?: string;
            scanType?: "quick" | "baseline" | "full";
            goal?: string;
            autonomous?: boolean;
            machineId?: string;
            provider?: ProviderKind;
            model?: string;
            customInstructions?: string;
          }>(req);
          if (body.autonomous && body.goal) {
            const res = await orchestrator.startAutonomousGoal({
              engagementId: engId,
              goal: body.goal,
              target: body.target,
              machineId: body.machineId,
              provider: body.provider,
              model: body.model,
            });
            return json(res, 201);
          }
          const res = await orchestrator.startScanPipeline({
            engagementId: engId,
            target: body.target === undefined ? eng.scope.target : body.target,
            scanType: body.scanType ?? "baseline",
            machineId: body.machineId,
            provider: body.provider,
            model: body.model,
            customInstructions: body.customInstructions,
          });
          return json(res, 201);
        }

        if (sub === "orchestrators" && method === "POST") {
          if (sessionCtx) {
            return errJson("Forbidden: session tokens cannot start orchestrators", 403);
          }
          const body = await readJsonBody<{
            role?: "orchestrator" | "red_teamer" | "report_maker" | "planner";
            target?: string;
            goal?: string;
            title?: string;
            parentSessionId?: string;
            machineId?: string;
            provider?: ProviderKind;
            model?: string;
          }>(req);
          if (body.parentSessionId) {
            const parent = stores.getSession(body.parentSessionId);
            if (!parent || parent.engagementId !== engId) {
              return errJson("parentSessionId must be an existing session in the same engagement", 400);
            }
          }
          const allowed = new Set(["orchestrator", "red_teamer", "report_maker", "planner"]);
          const role = body.role && allowed.has(body.role) ? body.role : "orchestrator";
          const res = await orchestrator.startOrchestratorTeam({
            engagementId: engId,
            role,
            target: body.target,
            goal: body.goal,
            title: body.title,
            parentSessionId: body.parentSessionId,
            machineId: body.machineId,
            provider: body.provider,
            model: body.model,
          });
          return json(res, 201);
        }

        if (sub === "browser" || sub.startsWith("browser/")) {
          if (sessionCtx && !principal) {
            return errJson("Forbidden: use /api/agent/browser/action for agent browser access", 403);
          }
          if (!browserHub) return errJson("Browser harness unavailable", 500);

          if (sub === "browser/contexts" && method === "GET") {
            return json({ contexts: browserHub.listContexts(engId) });
          }
          if (sub === "browser/contexts" && method === "POST") {
            const body = await readJsonBody<{
              machineId?: string;
              url?: string;
              profileName?: string;
              label?: string;
            }>(req);
            const context = await browserHub.openInteractiveContext({
              engagementId: engId,
              machineId: body.machineId,
              url: body.url,
              profileName: body.profileName,
              label: body.label,
            });
            return json({ context }, 201);
          }

          const ctxDelMatch = sub.match(/^browser\/contexts\/([^/]+)$/);
          if (ctxDelMatch && method === "DELETE") {
            await browserHub.closeContext(engId, decodeURIComponent(ctxDelMatch[1]!));
            return json({ ok: true });
          }

          const ctxFrameMatch = sub.match(/^browser\/contexts\/([^/]+)\/frame$/);
          if (ctxFrameMatch && method === "GET") {
            const { context, frame } = await browserHub.getLiveFrame(
              engId,
              decodeURIComponent(ctxFrameMatch[1]!),
            );
            if (url.searchParams.get("format") === "json") {
              return json({ context, frame });
            }
            if (!frame) {
              return new Response(null, {
                status: 204,
                headers: {
                  "Cache-Control": "no-store",
                  "X-Riftor-Browser-Context": context.contextId,
                  "X-Riftor-Browser-Url": encodeURIComponent(context.url),
                  "X-Riftor-Browser-Blocked": String(context.blockedCount),
                },
              });
            }
            return new Response(Buffer.from(frame.frameBase64, "base64"), {
              status: 200,
              headers: {
                "Content-Type": "image/jpeg",
                "Cache-Control": "no-store",
                "X-Riftor-Browser-Context": frame.contextId,
                "X-Riftor-Browser-Machine": frame.machineId,
                "X-Riftor-Browser-Url": encodeURIComponent(frame.url),
                "X-Riftor-Browser-Title": encodeURIComponent(frame.title),
                "X-Riftor-Browser-Seq": String(frame.seq),
                "X-Riftor-Browser-Width": String(frame.width),
                "X-Riftor-Browser-Height": String(frame.height),
                "X-Riftor-Browser-Captured-At": frame.capturedAt,
                "X-Riftor-Browser-Blocked": String(context.blockedCount),
              },
            });
          }

          const ctxInputMatch = sub.match(/^browser\/contexts\/([^/]+)\/input$/);
          if (ctxInputMatch && method === "POST") {
            const body = await readJsonBody<BrowserInputEvent>(req);
            const context = await browserHub.dispatchInput(
              engId,
              decodeURIComponent(ctxInputMatch[1]!),
              body,
            );
            return json({ context });
          }

          const ctxShotMatch = sub.match(/^browser\/contexts\/([^/]+)\/screenshot$/);
          if (ctxShotMatch && method === "POST") {
            const body = await readJsonBody<{
              title?: string;
              findingId?: string;
              format?: "jpeg" | "png";
            }>(req);
            const evidence = await browserHub.captureScreenshotEvidence({
              engagementId: engId,
              contextId: decodeURIComponent(ctxShotMatch[1]!),
              title: body.title,
              findingId: body.findingId,
              format: body.format,
              source: "manual",
            });
            return json({ evidence }, 201);
          }

          if (sub === "browser/profiles" && method === "GET") {
            return json({ profiles: browserHub.listProfiles(engId) });
          }

          const ctxSaveProfMatch = sub.match(/^browser\/contexts\/([^/]+)\/save-profile$/);
          if (ctxSaveProfMatch && method === "POST") {
            const body = await readJsonBody<{ name?: string }>(req);
            if (!body.name?.trim()) return errJson("name is required");
            const profile = await browserHub.saveProfileFromContext(
              engId,
              decodeURIComponent(ctxSaveProfMatch[1]!),
              body.name.trim(),
            );
            return json({ profile }, 201);
          }

          const ctxLoadProfMatch = sub.match(/^browser\/contexts\/([^/]+)\/load-profile$/);
          if (ctxLoadProfMatch && method === "POST") {
            const body = await readJsonBody<{ name?: string }>(req);
            if (!body.name?.trim()) return errJson("name is required");
            const context = await browserHub.loadProfileIntoContext(
              engId,
              decodeURIComponent(ctxLoadProfMatch[1]!),
              body.name.trim(),
            );
            return json({ context });
          }

          const profDelMatch = sub.match(/^browser\/profiles\/([^/]+)$/);
          if (profDelMatch && method === "DELETE") {
            const deleted = browserHub.deleteProfile(engId, decodeURIComponent(profDelMatch[1]!));
            if (!deleted) return errJson("Browser profile not found", 404);
            return json({ ok: true });
          }
        }
      }

      // ── Browser Runtime (Operator / Viewer) ──
      if (path === "/api/browser/status" && method === "GET") {
        if (!browserHub) return errJson("Browser harness unavailable", 500);
        const machineId = url.searchParams.get("machineId")?.trim() || undefined;
        const statuses = await browserHub.getStatuses({
          machineId,
          viewer: principal?.role === "viewer",
        });
        return json({ statuses });
      }
      if (path === "/api/browser/install" && method === "POST") {
        if (!browserHub) return errJson("Browser harness unavailable", 500);
        const body = await readJsonBody<{ machineId?: string }>(req);
        const machineId = typeof body.machineId === "string" ? body.machineId.trim() : "";
        if (!machineId) return errJson("machineId is required");
        const status = await browserHub.installRuntime(machineId);
        return json({ status });
      }

      // ── Agent Tools: Browser, Delegate, Fleet & Sessions ──
      if (path === "/api/agent/browser/action" && method === "POST") {
        if (principal?.role === "viewer") {
          return errJson("Forbidden: viewer token is read-only", 403);
        }
        if (!sessionCtx || principal) {
          return errJson("Forbidden: active session token required", 403);
        }
        if (!browserHub) return errJson("Browser harness unavailable", 500);
        const body = await readJsonBody<{
          action?: string;
          engagementId?: string;
          url?: string;
          selector?: string;
          x?: number;
          y?: number;
          text?: string;
          clear?: boolean;
          submit?: boolean;
          profileName?: string;
          title?: string;
          findingId?: string;
          format?: "jpeg" | "png";
        }>(req);
        if (
          typeof body.engagementId === "string" &&
          body.engagementId.trim() &&
          body.engagementId.trim() !== sessionCtx.engagementId
        ) {
          return errJson("Forbidden: token restricted to another engagement", 403);
        }
        return json(await browserHub.handleAgentAction(sessionCtx, body));
      }
      if (path === "/api/agent/machines" && method === "GET") {
        return json(redactForViewer(principal, { machines: stores.listMachines() }));
      }
      if (path === "/api/agent/sessions" && method === "GET") {
        const scopedEng = sessionCtx?.engagementId ?? principal?.engagementId;
        return json(redactForViewer(principal, { sessions: stores.listSessions(scopedEng) }));
      }
      const agentSesMatch = path.match(/^\/api\/agent\/sessions\/([^/]+)\/(messages|prompt|settle|archive)$/);
      if (agentSesMatch) {
        const sId = decodeURIComponent(agentSesMatch[1]!);
        const action = agentSesMatch[2]!;
        const ses = stores.getSession(sId);
        if (!ses) return errJson("Session not found", 404);
        const scopedEng = sessionCtx?.engagementId ?? principal?.engagementId;
        if (scopedEng && ses.engagementId !== scopedEng) {
          return errJson("Forbidden: session belongs to another engagement", 403);
        }
        // Session tokens may guide/settle/archive only inside their own subtree (#137);
        // prompting is also the auto-resume path in guideSession, so it is gated too.
        // Reading messages stays engagement-wide, as orchestrators legitimately read output.
        if (sessionCtx && action !== "messages") {
          if (!sessionSubtreeIds(stores, ses.engagementId, sessionCtx.sessionId).has(sId)) {
            return errJson("Forbidden: session tokens can only act on sessions in their own subtree", 403);
          }
        }
        if (action === "messages" && method === "GET") {
          if (sessionCtx?.sessionId && sessionCtx.sessionId !== sId) {
            sessionManager.recordOutputRead(sessionCtx.sessionId, sId);
          }
          const page = parseMessagePage(url.searchParams, { defaultLimit: 40, maxLimit: 100 });
          if (!page) return errJson("before must be a message sequence number");
          return json(redactForViewer(principal, stores.pageSessionMessages(sId, page)));
        }
        if (action === "prompt" && method === "POST") {
          const body = await readJsonBody<{ message?: string; steer?: boolean }>(req);
          if (!body.message) return errJson("message is required");
          await sessionManager.guideSession(sId, body.message, {
            steer: Boolean(body.steer),
            fromSessionId: sessionCtx?.sessionId,
          });
          return json({ ok: true });
        }
        if (action === "settle" && method === "POST") {
          const body = await readJsonBody<{ summary?: string }>(req).catch(() => ({} as { summary?: string }));
          const updated = sessionManager.settleSession(sId, {
            summary: body.summary,
            actorSessionId: sessionCtx?.sessionId,
          });
          return json({ session: updated });
        }
        if (action === "archive" && method === "POST") {
          const body = await readJsonBody<{ reason?: string }>(req).catch(() => ({} as { reason?: string }));
          const updated = sessionManager.archiveSession(sId, {
            reason: body.reason,
            actorSessionId: sessionCtx?.sessionId,
          });
          return json({ session: updated });
        }
      }

      if (path === "/api/agent/delegate" && method === "POST") {
        const body = await readJsonBody<{
          engagementId?: string;
          parentSessionId?: string;
          role?: AgentRole;
          machineId?: string;
          provider?: ProviderKind;
          title?: string;
          task?: string;
        }>(req);
        const engagementId = sessionCtx?.engagementId || body.engagementId;
        if (!engagementId || !body.task) return errJson("engagementId and task are required");
        if (principal?.engagementId && engagementId !== principal.engagementId) {
          return errJson("Forbidden: token restricted to another engagement", 403);
        }
        const delegateParentId = sessionCtx?.sessionId || body.parentSessionId;
        if (delegateParentId) {
          const parent = stores.getSession(delegateParentId);
          if (!parent || parent.engagementId !== engagementId) {
            return errJson("parentSessionId must be an existing session in the same engagement", 400);
          }
        }
        // A session token may only delegate onto its own machine (#137); pinning the
        // child explicitly also overrides the local-machine default for remote callers.
        if (sessionCtx && (
          (body.machineId !== undefined && body.machineId !== sessionCtx.machineId) ||
          !stores.getMachine(sessionCtx.machineId)
        )) {
          return errJson("Forbidden: session tokens can only delegate on their own machine", 403);
        }
        const machineId = sessionCtx?.machineId ?? body.machineId;
        let workdir: string | undefined;
        if (sessionCtx || principal?.engagementId) {
          const eng = stores.getEngagement(engagementId);
          if (!eng) return errJson("Engagement not found", 404);
          const machines = stores.listMachines();
          const machine = machines.find((m) => m.id === machineId) ??
            machines.find((m) => m.kind === "local") ?? machines[0];
          if (!machine) return errJson("No machine registered", 400);
          const result = resolveScopedWorkdir({ engagement: eng, machine, dataDir: config.dataDir });
          if ("error" in result) return errJson(result.error, 403);
          workdir = result.workdir;
        }
        const session = await sessionManager.createSession({
          engagementId,
          parentSessionId: delegateParentId,
          role: body.role ?? "recon",
          machineId,
          workdir,
          provider: body.provider ?? "omp",
          title: body.title,
          initialPrompt: body.task,
        });
        return json({ session }, 201);
      }

      // ── Machines ──
      if (path === "/api/machines" && method === "GET") {
        return json(redactForViewer(principal, { machines: stores.listMachines() }));
      }
      if (path === "/api/machines" && method === "POST") {
        const body = await readJsonBody<{
          name?: string;
          kind?: MachineKind;
          sshTarget?: string;
          sshPort?: number;
          sshIdentityFile?: string;
          remoteWorkdir?: string;
        }>(req);
        if (typeof body.name !== "string" || !body.name.trim()) return errJson("name is required");
        const machine = stores.addMachine({
          name: body.name,
          kind: body.kind ?? "ssh",
          sshTarget: body.sshTarget,
          sshPort: body.sshPort,
          sshIdentityFile: body.sshIdentityFile,
          remoteWorkdir: body.remoteWorkdir,
        });
        wsHub.broadcast({ type: "machine.updated", machine });
        return json({ machine }, 201);
      }

      const machineMatch = path.match(/^\/api\/machines\/([^/]+)(?:\/(.*))?$/);
      if (machineMatch) {
        const mId = decodeURIComponent(machineMatch[1]!);
        const sub = machineMatch[2] || "";
        const machine = stores.getMachine(mId);
        if (!machine) return errJson("Machine not found", 404);

        if (sub === "" && method === "DELETE") {
          if (!stores.deleteMachine(mId)) return errJson("Cannot delete local machine", 400);
          return json({ ok: true });
        }

        const runProbe = async (): Promise<Loose<{ machine: Machine; online: boolean; error?: string }>> => {
          if (machine.kind === "local") {
            const caps = await probeLocalMachine();
            const updated = stores.updateMachineProbe(mId, "online", caps)!;
            wsHub.broadcast({ type: "machine.updated", machine: updated });
            return { machine: updated, online: true };
          }
          if (machine.kind === "remote_daemon") {
            if (!nodeHub) return { machine, online: false, error: "NodeHub not available" };
            const res = await nodeHub.probeRemoteNode(mId);
            return { machine: res.machine ?? machine, online: res.online, error: res.error };
          }
          const probeRes = await probeSshMachine(machine);
          const updated = stores.updateMachineProbe(
            mId,
            probeRes.online ? "online" : "offline",
            probeRes.capabilities,
          )!;
          wsHub.broadcast({ type: "machine.updated", machine: updated });
          return { machine: updated, online: probeRes.online, error: probeRes.error };
        };

        if (sub === "probe" && method === "POST") {
          if (machine.kind === "remote_daemon" && !nodeHub) return errJson("NodeHub not available", 500);
          const probed = await runProbe();
          return json({ machine: probed.machine, error: probed.error });
        }

        if (sub === "readiness" && method === "POST") {
          const body = await readJsonBody<{ checkAuth?: boolean; refresh?: boolean }>(req);
          const probed = await runProbe();
          const authChecks: Partial<Record<SessionProviderBinary, ProviderModelCheck>> = {};
          if (probed.online && body.checkAuth !== false) {
            const machineSessions = stores.listSessions().filter((s) => s.machineId === mId);
            await Promise.all(
              SESSION_PROVIDERS.filter((p) => Boolean(probed.machine.capabilities.providers[p])).map(async (p) => {
                const res = await sessionManager.probeProviderModels(mId, p, Boolean(body.refresh));
                if (res.error) {
                  authChecks[p] = {
                    modelCount: 0,
                    error: res.error,
                    ...(classifySessionError(res.error) === "provider_auth" ? { expiredSource: "probe" as const } : {}),
                  };
                  return;
                }
                const reportedAuth = probed.machine.capabilities.providerAuthStatus?.[p];
                if (reportedAuth?.expired === true) {
                  const expiredProviders = Array.isArray(reportedAuth.expiredProviders)
                    ? reportedAuth.expiredProviders.filter((x): x is string => typeof x === "string" && x.length > 0)
                    : [];
                  authChecks[p] = {
                    modelCount: res.models.length,
                    expiredDetail:
                      typeof reportedAuth.detail === "string" && reportedAuth.detail.trim().length > 0
                        ? reportedAuth.detail
                        : `Stored ${p} OAuth credential expired${expiredProviders.length > 0 ? ` (${expiredProviders.join(", ")})` : ""}.`,
                    expiredSource: "stored_token",
                  };
                  return;
                }
                if (res.models.length === 0) {
                  authChecks[p] = { modelCount: 0 };
                  return;
                }
                const recent = findRecentProviderAuthError(machineSessions, mId, p);
                if (recent) {
                  authChecks[p] = {
                    modelCount: res.models.length,
                    expiredDetail: `Most recent ${p} session (${recent.sessionId}) failed authentication: ${recent.detail}`,
                    expiredSource: "recent_session",
                  };
                  return;
                }
                authChecks[p] = { modelCount: res.models.length };
              }),
            );
          }
          const readiness = assessMachineReadiness({
            machine: probed.machine,
            online: probed.online,
            probeError: probed.error,
            authChecks,
          });
          return json({ machine: probed.machine, readiness });
        }

        if (sub === "models" && method === "GET") {
          const provider = (url.searchParams.get("provider") || "omp") as ProviderKind;
          const refresh = url.searchParams.get("refresh") === "1";
          const models = await sessionManager.listModelsForMachine(mId, provider, refresh);
          return json({ models });
        }
      }

      // ── Sessions ──
      if (path === "/api/sessions" && method === "GET") {
        const scopedEng = principal?.engagementId ?? sessionCtx?.engagementId;
        const engId = scopedEng || url.searchParams.get("engagementId") || undefined;
        return json(redactForViewer(principal, { sessions: stores.listSessions(engId) }));
      }
      if (path === "/api/sessions" && method === "POST") {
        const body = await readJsonBody<{
          engagementId?: string;
          machineId?: string;
          provider?: ProviderKind;
          role?: AgentRole;
          title?: string;
          model?: string;
          thinkingLevel?: string;
          workdir?: string;
          parentSessionId?: string;
          initialPrompt?: string;
        }>(req);
        if (!body.engagementId) return errJson("engagementId is required");
        if (principal?.engagementId && body.engagementId !== principal.engagementId) {
          return errJson("Forbidden: token restricted to another engagement", 403);
        }
        if (body.parentSessionId) {
          const parent = stores.getSession(body.parentSessionId);
          if (!parent || parent.engagementId !== body.engagementId) {
            return errJson("parentSessionId must be an existing session in the same engagement", 400);
          }
        }
        let workdir = body.workdir;
        if (principal?.engagementId) {
          const eng = stores.getEngagement(body.engagementId);
          if (!eng) return errJson("Engagement not found", 404);
          const machines = stores.listMachines();
          const machine = machines.find((m) => m.id === body.machineId) ??
            machines.find((m) => m.kind === "local") ?? machines[0];
          if (!machine) return errJson("No machine registered", 400);
          const result = resolveScopedWorkdir({ workdir, engagement: eng, machine, dataDir: config.dataDir });
          if ("error" in result) return errJson(result.error, 403);
          workdir = result.workdir;
        }
        const session = await sessionManager.createSession({
          engagementId: body.engagementId,
          machineId: body.machineId,
          provider: body.provider,
          role: body.role,
          title: body.title,
          model: body.model,
          thinkingLevel: body.thinkingLevel,
          workdir,
          parentSessionId: body.parentSessionId,
          initialPrompt: body.initialPrompt,
        });
        return json({ session }, 201);
      }

      const sesMatch = path.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
      if (sesMatch) {
        const sId = decodeURIComponent(sesMatch[1]!);
        const sub = sesMatch[2] || "";
        const session = stores.getSession(sId);
        if (!session) return errJson("Session not found", 404);
        if (principal?.engagementId && session.engagementId !== principal.engagementId) {
          return errJson("Forbidden: session belongs to another engagement", 403);
        }

        if (sub === "messages" && method === "GET") {
          const page = parseMessagePage(url.searchParams, { defaultLimit: 200, maxLimit: 1000 });
          if (!page) return errJson("before must be a message sequence number");
          return json(redactForViewer(principal, stores.pageSessionMessages(sId, page)));
        }
        if (sub === "models" && method === "GET") {
          const models = await sessionManager.listModels(sId);
          return json({ models });
        }
        if (sub === "resume" && method === "POST") {
          const resumed = await sessionManager.resumeSession(sId);
          return json({ session: resumed });
        }
        if (sub === "model" && method === "POST") {
          const body = await readJsonBody<{ provider?: string; modelId?: string }>(req);
          if (!body.provider || !body.modelId) return errJson("provider and modelId are required");
          const updated = await sessionManager.setSessionModel(sId, body.provider, body.modelId);
          return json({ session: updated });
        }
        if (sub === "thinking" && method === "POST") {
          const body = await readJsonBody<{ level?: string }>(req);
          if (!body.level) return errJson("level is required");
          const updated = await sessionManager.setSessionThinkingLevel(sId, body.level);
          return json({ session: updated });
        }
        if (sub === "prompt" && method === "POST") {
          const body = await readJsonBody<{ message?: string; steer?: boolean; asGuide?: boolean }>(req);
          if (!body.message) return errJson("message is required");
          if (body.asGuide) {
            await sessionManager.guideSession(sId, body.message, { steer: Boolean(body.steer) });
          } else {
            await sessionManager.sendPrompt(sId, body.message, Boolean(body.steer));
          }
          return json({ ok: true });
        }
        if (sub === "settle" && method === "POST") {
          const body = await readJsonBody<{ summary?: string }>(req).catch(() => ({} as { summary?: string }));
          const updated = sessionManager.settleSession(sId, { summary: body.summary });
          return json({ session: updated });
        }
        if (sub === "archive" && method === "POST") {
          const body = await readJsonBody<{ reason?: string }>(req).catch(() => ({} as { reason?: string }));
          const updated = sessionManager.archiveSession(sId, { reason: body.reason });
          return json({ session: updated });
        }
        if (sub === "reparent" && method === "POST") {
          const body = await readJsonBody<{ parentSessionId?: string | null }>(req);
          const updated = sessionManager.reparentSession(sId, body.parentSessionId ?? null);
          return json({ session: updated });
        }
        if (sub === "abort" && method === "POST") {
          await sessionManager.abortSession(sId);
          return json({ ok: true });
        }
        if (sub === "stop" && method === "POST") {
          const updated = sessionManager.stopSession(sId);
          return json({ session: updated });
        }
        if (sub === "" && method === "DELETE") {
          sessionManager.stopSession(sId);
          stores.deleteSession(sId);
          return json({ ok: true });
        }
      }

      // ── Node Join Tokens ──
      if (path === "/api/nodes/tokens" && method === "GET") {
        return json({ tokens: stores.listNodeTokens() });
      }
      if (path === "/api/nodes/tokens" && method === "POST") {
        const body = await readJsonBody<{ label?: string; expiresInHours?: number }>(req);
        if (body.expiresInHours !== undefined && (!Number.isFinite(body.expiresInHours) || body.expiresInHours <= 0)) {
          return errJson("expiresInHours must be a positive number", 400);
        }
        const created = stores.createNodeToken({
          label: body.label || "remote-node",
          expiresInHours: body.expiresInHours,
        });
        let joinUrl = `http://127.0.0.1:${config.port}`;
        if (config.bindMode !== "loopback") {
          const ts = await getTailscaleStatus(config.port, config.bindMode).catch(() => null);
          joinUrl =
            ts?.reachableUrls.serve ||
            ts?.reachableUrls.tailscaleDns ||
            ts?.reachableUrls.tailscaleIp ||
            joinUrl;
        }
        const safeName = created.record.label.replace(/[^a-zA-Z0-9._-]/g, "-") || "remote-node";
        // Env-var form: the token stays out of the daemon's argv (visible in `ps`).
        const joinCommand = `RIFTOR_NODE_TOKEN=${created.rawToken} riftor node join ${joinUrl} --name ${safeName}`;
        return json({ ...created, joinUrl, joinCommand }, 201);
      }
      const nodeTokDel = path.match(/^\/api\/nodes\/tokens\/([^/]+)$/);
      if (nodeTokDel && method === "DELETE") {
        const tokenId = decodeURIComponent(nodeTokDel[1]!);
        if (!stores.revokeNodeToken(tokenId)) {
          return errJson("Node token not found or already revoked", 404);
        }
        nodeHub?.disconnectByTokenId(tokenId);
        return json({ ok: true });
      }

      // ── Approvals ──
      if (path === "/api/approvals" && method === "GET") {
        const status = url.searchParams.get("status") as "pending" | "approved" | "denied" | undefined;
        const scopedEng = principal?.engagementId ?? sessionCtx?.engagementId;
        return json(redactForViewer(principal, { approvals: stores.listApprovals(status, scopedEng) }));
      }
      const aprMatch = path.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
      if (aprMatch && method === "POST") {
        const aprId = decodeURIComponent(aprMatch[1]!);
        const existing = stores.getApproval(aprId);
        if (!existing) return errJson("Approval not found", 404);
        if (principal?.engagementId && existing.engagementId !== principal.engagementId) {
          return errJson("Forbidden: approval belongs to another engagement", 403);
        }
        const body = await readJsonBody<{
          approved?: boolean;
          value?: string;
          note?: string;
          allowHostForEngagement?: boolean;
        }>(req);
        // Approving a browser_install gate installs the shared Chromium runtime
        // on a machine for the whole install (#195), so only an unscoped
        // principal may approve it. Agents still request the install via
        // /api/agent/browser/action, and scoped principals may still deny it
        // (no side effect beyond unblocking the session).
        if (existing.kind === "browser_install" && Boolean(body.approved) && principal?.engagementId) {
          return errJson("Forbidden: approving a browser runtime install requires an unscoped token", 403);
        }
        const approval = sessionManager.resolveApproval(aprId, {
          approved: Boolean(body.approved),
          value: body.value,
          note: body.note,
          allowHostForEngagement: Boolean(body.allowHostForEngagement),
          resolvedBy: principal?.label,
        });
        return json({ approval });
      }

      // ── Burp MCP ──
      if ((path === "/api/burp/status" || path === "/api/agent/burp/status") && method === "GET") {
        return json(await burp.getStatus());
      }
      if ((path === "/api/burp/tools" || path === "/api/agent/burp/tools") && method === "GET") {
        try {
          return json({ tools: await burp.listTools() });
        } catch (error) {
          return errJson(error instanceof Error ? error.message : String(error), 502);
        }
      }
      if ((path === "/api/burp/call" || path === "/api/agent/burp/call") && method === "POST") {
        if (principal?.role === "viewer") {
          return errJson("Forbidden: viewer token is read-only", 403);
        }
        const body = await readJsonBody<{ name?: string; arguments?: Record<string, unknown>; engagementId?: string }>(req);
        if (!body.name) return errJson("name is required");
        if (
          body.arguments !== undefined &&
          (!body.arguments || typeof body.arguments !== "object" || Array.isArray(body.arguments))
        ) {
          return errJson("arguments must be a JSON object");
        }
        const args = body.arguments ?? {};
        const requestedEngId =
          typeof body.engagementId === "string" && body.engagementId.trim() ? body.engagementId.trim() : undefined;
        const pinnedEngagementId = sessionCtx?.engagementId || principal?.engagementId;
        if (pinnedEngagementId && requestedEngId && requestedEngId !== pinnedEngagementId) {
          return errJson("Forbidden: token restricted to another engagement", 403);
        }
        const burpEngagementId = pinnedEngagementId || requestedEngId;
        const engagement = burpEngagementId ? stores.getEngagement(burpEngagementId) : null;
        if (burpEngagementId && !engagement) {
          return errJson("Engagement not found", 404);
        }
        const scope = engagement?.scope;
        const { targets, hasDestination, hasMalformedDestination } = inspectBurpCallArguments(args);
        if (burpToolRequiresDestination(body.name) && (!hasDestination || hasMalformedDestination)) {
          return errJson("Blocked Burp call: arguments must identify a clear network destination", 403);
        }
        if (scope) {
          for (const target of targets) {
            const host = extractHostForScope(target);
            if (!host || isInfraHost(host)) continue;
            const verdict = evaluateScopeHost(host, scope);
            if (verdict.verdict === "out_of_scope" || (verdict.verdict === "unlisted" && scope.mode === "strict")) {
              return errJson(`Blocked Burp call: ${verdict.message}`, 403);
            }
            if (verdict.verdict !== "in_scope" && isPrivateOrRestrictedHost(host)) {
              return errJson(
                `Blocked Burp call: private/loopback/metadata host "${host}" is not explicitly in-scope`,
                403,
              );
            }
          }
        }
        try {
          return json({ result: await burp.callTool(body.name, args) });
        } catch (error) {
          return errJson(error instanceof Error ? error.message : String(error), 502);
        }
      }

      // ── Caido Integration ──
      if (path === "/api/caido/status" && method === "GET") {
        return json(await caido.getStatus());
      }
      if (path === "/api/caido/config" && method === "PUT") {
        const body = await readJsonBody<{ url?: string; token?: string }>(req);
        const updated = saveSecrets(config.dataDir, {
          ...(body.url !== undefined ? { caidoUrl: body.url } : {}),
          ...(body.token !== undefined ? { caidoToken: body.token } : {}),
        });
        caido.setConfig({ url: updated.caidoUrl || "http://127.0.0.1:8080", token: updated.caidoToken });
        return json({ status: await caido.getStatus() });
      }
      if (path === "/api/caido/requests" && method === "GET") {
        if (!principal || principal.engagementId) {
          return errJson("Forbidden: Caido proxy history requires an unscoped token", 403);
        }
        const filter = url.searchParams.get("filter") || "";
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 30)));
        const requests = await caido.listRequests(filter, limit);
        return json(redactForViewer(principal, { requests }));
      }
      const caidoReqMatch = path.match(/^\/api\/caido\/requests\/([^/]+)(?:\/(.*))?$/);
      if (caidoReqMatch) {
        if (!principal || principal.engagementId) {
          return errJson("Forbidden: Caido proxy history requires an unscoped token", 403);
        }
        const reqId = decodeURIComponent(caidoReqMatch[1]!);
        const sub = caidoReqMatch[2] || "";
        const detail = await caido.getRequest(reqId);
        if (!detail) return errJson("Caido request not found", 404);
        if (sub === "" && method === "GET") {
          return json(redactForViewer(principal, { request: detail, curl: buildCurlFromCaido(detail) }));
        }
        if (sub === "attach" && method === "POST") {
          const body = await readJsonBody<{ engagementId?: string; findingId?: string; title?: string }>(req);
          if (!body.engagementId) return errJson("engagementId required");
          const scopedEng = sessionCtx?.engagementId ?? principal?.engagementId;
          if (scopedEng && body.engagementId !== scopedEng) {
            return errJson("Forbidden: token restricted to another engagement", 403);
          }
          if (!stores.getEngagement(body.engagementId)) return errJson("Engagement not found", 404);
          if (body.findingId && !stores.getFinding(body.findingId, body.engagementId)) {
            return errJson("Finding not found in this engagement", 404);
          }
          const evidence = stores.addEvidence(body.engagementId, {
            findingId: body.findingId,
            kind: "caido_request",
            title: body.title || `${detail.method} ${detail.host}${detail.path}`,
            caidoRequestId: detail.id,
            rawRequest: detail.rawRequest,
            rawResponse: detail.rawResponse,
            curlCommand: buildCurlFromCaido(detail),
            source: "caido",
            createdBySessionId: sessionCtx?.sessionId,
            machineId: sessionCtx?.machineId,
          });
          wsHub.broadcast({ type: "evidence.created", evidence });
          return json({ evidence }, 201);
        }
      }

      // ── Usage telemetry settings (issue #59) ──
      if (path === "/api/settings/telemetry" && method === "GET") {
        return json({ status: resolveTelemetryStatus({ dataDir: config.dataDir }).status });
      }
      if (path === "/api/settings/telemetry" && method === "PUT") {
        // Install-wide setting: engagement-scoped admin tokens may not change it.
        if (principal?.engagementId) {
          return errJson("Forbidden: install-wide setting requires an unscoped admin token", 403);
        }
        const body = await readJsonBody<{ enabled?: unknown; acknowledgeNotice?: unknown }>(req);
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          return errJson("enabled must be a boolean", 400);
        }
        updateTelemetrySettings(config.dataDir, {
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          acknowledgeNotice: body.acknowledgeNotice === true,
        });
        return json({ status: resolveTelemetryStatus({ dataDir: config.dataDir }).status });
      }
      if (path === "/api/settings/telemetry/preview" && method === "GET") {
        return json(buildTelemetryPreview({ dataDir: config.dataDir, stores }));
      }

      // ── Secrets metadata (never returns raw values) ──
      if (path === "/api/secrets" && method === "GET") {
        const s = loadSecrets(config.dataDir);
        const defaultEvents = s.webhookEvents ?? [...DEFAULT_WEBHOOK_EVENTS];
        const engagementWebhooksMeta: Record<string, { configured: boolean; events: string[]; cooldownSec?: number }> = {};
        for (const [engId, entry] of Object.entries(s.engagementWebhooks ?? {})) {
          engagementWebhooksMeta[engId] = {
            configured: Boolean(entry.url?.trim()),
            events: entry.events !== undefined ? entry.events : [...defaultEvents],
            ...(entry.cooldownSec !== undefined ? { cooldownSec: entry.cooldownSec } : {}),
          };
        }
        return json({
          caidoUrl: s.caidoUrl,
          caidoTokenConfigured: Boolean(s.caidoToken),
          burpMcpUrl: s.burpMcpUrl,
          burpMcpTokenConfigured: Boolean(s.burpMcpToken),
          shodanConfigured: Boolean(s.shodanApiKey),
          githubConfigured: Boolean(s.githubToken),
          webhookConfigured: Boolean(s.webhookUrl),
          webhookEvents: defaultEvents,
          webhookCooldownSec: s.webhookCooldownSec ?? 0,
          engagementWebhooksMeta,
        });
      }
      if (path === "/api/secrets" && method === "PUT") {
        const body = await readJsonBody<{
          caidoUrl?: string;
          caidoToken?: string;
          burpMcpUrl?: string;
          burpMcpToken?: string;
          shodanApiKey?: string;
          githubToken?: string;
          webhookUrl?: string;
          webhookEvents?: string[];
          webhookCooldownSec?: number;
          engagementWebhook?: {
            engagementId: string;
            url?: string;
            events?: string[] | null;
            cooldownSec?: number | null;
            clear?: boolean;
          };
        }>(req);
        const webhookEvents = Array.isArray(body.webhookEvents)
          ? body.webhookEvents.filter((e): e is string => typeof e === "string" && VALID_WEBHOOK_EVENTS.has(e))
          : undefined;
        const webhookCooldownSec =
          typeof body.webhookCooldownSec === "number" && Number.isFinite(body.webhookCooldownSec)
            ? Math.max(0, body.webhookCooldownSec)
            : undefined;
        let engagementWebhooksUpdate: Record<string, EngagementWebhookOverride> | undefined;
        if (body.engagementWebhook && typeof body.engagementWebhook === "object") {
          const engId =
            typeof body.engagementWebhook.engagementId === "string"
              ? body.engagementWebhook.engagementId.trim()
              : "";
          if (!engId) {
            return errJson("engagementWebhook.engagementId is required", 400);
          }
          const current = loadSecrets(config.dataDir);
          const nextMap: Record<string, EngagementWebhookOverride> = { ...(current.engagementWebhooks ?? {}) };
          if (body.engagementWebhook.clear === true) {
            delete nextMap[engId];
          } else {
            const nextEntry: EngagementWebhookOverride = { ...(nextMap[engId] ?? {}) };
            if (body.engagementWebhook.url !== undefined) {
              const trimmedUrl = typeof body.engagementWebhook.url === "string" ? body.engagementWebhook.url.trim() : "";
              if (trimmedUrl) {
                nextEntry.url = trimmedUrl;
              } else {
                delete nextEntry.url;
              }
            }
            if (body.engagementWebhook.events === null) {
              delete nextEntry.events;
            } else if (Array.isArray(body.engagementWebhook.events)) {
              nextEntry.events = body.engagementWebhook.events.filter(
                (e): e is string => typeof e === "string" && VALID_WEBHOOK_EVENTS.has(e),
              );
            }
            if (body.engagementWebhook.cooldownSec === null) {
              delete nextEntry.cooldownSec;
            } else if (
              typeof body.engagementWebhook.cooldownSec === "number" &&
              Number.isFinite(body.engagementWebhook.cooldownSec)
            ) {
              nextEntry.cooldownSec = Math.max(0, body.engagementWebhook.cooldownSec);
            }
            if (
              nextEntry.url !== undefined ||
              nextEntry.events !== undefined ||
              nextEntry.cooldownSec !== undefined
            ) {
              nextMap[engId] = nextEntry;
            } else {
              delete nextMap[engId];
            }
          }
          engagementWebhooksUpdate = nextMap;
        }
        saveSecrets(config.dataDir, {
          caidoUrl: body.caidoUrl,
          caidoToken: body.caidoToken,
          burpMcpUrl: body.burpMcpUrl,
          burpMcpToken: body.burpMcpToken,
          shodanApiKey: body.shodanApiKey,
          githubToken: body.githubToken,
          webhookUrl: body.webhookUrl,
          ...(webhookEvents !== undefined ? { webhookEvents } : {}),
          ...(webhookCooldownSec !== undefined ? { webhookCooldownSec } : {}),
          ...(engagementWebhooksUpdate !== undefined ? { engagementWebhooks: engagementWebhooksUpdate } : {}),
        });
        if (body.burpMcpUrl !== undefined || body.burpMcpToken !== undefined) {
          const nextSecrets = loadSecrets(config.dataDir);
          burp?.setConfig({
            url: nextSecrets.burpMcpUrl || "",
            token: nextSecrets.burpMcpToken,
          });
        }
        return json({ ok: true });
      }
      if (path === "/api/notifications/test" && method === "POST") {
        if (!webhookNotifier) return errJson("Webhook notifier unavailable", 500);
        const body = await readJsonBody<{ engagementId?: string }>(req);
        const engagementId =
          typeof body.engagementId === "string" && body.engagementId.trim()
            ? body.engagementId.trim()
            : undefined;
        const res = await webhookNotifier.sendTest(engagementId);
        return json(res, res.ok ? 200 : 400);
      }

      return errJson(`Not found: ${method} ${path}`, 404);
    } catch (err) {
      if (err instanceof OrchestrationInputError) {
        return errJson(err.message, err.statusCode);
      }
      if (err instanceof BrowserHttpError) {
        return errJson(err.message, err.statusCode);
      }
      if (err instanceof ApprovalDeliveryError) {
        return json(
          {
            error: err.message,
            retryable: err.retryable,
            ...(err.approval ? { approval: err.approval } : {}),
          },
          err.statusCode,
        );
      }
      throw err;
    }
  }
}
