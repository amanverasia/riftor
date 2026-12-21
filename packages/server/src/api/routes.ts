import { existsSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import type { AuthPrincipal } from "@riftor/contracts";
import { ExpectedError } from "../expectedError.ts";
import { ApprovalDeliveryError } from "../runtime/approvalErrors.ts";
import type { SessionTokenContext } from "../runtime/sessionManager.ts";
import { extractHeaderToken, tokensEqual, webUiContentSecurityPolicy } from "../security/tokenAuth.ts";
import { redactForViewer } from "../security/viewerRedaction.ts";
import { RIFTOR_VERSION } from "../version.ts";
import { compressResponse } from "./compression.ts";
import { errJson, json } from "./http.ts";
import { internalError } from "./internalError.ts";
import { RequestMetrics, routeLabel } from "./requestMetrics.ts";
import { accessRoutes } from "./routes/access.ts";
import { agentRoutes } from "./routes/agent.ts";
import { browserRoutes } from "./routes/browser.ts";
import type { RouteContext, RouteDeps, RouteGroup } from "./routes/context.ts";
import { engagementRoutes } from "./routes/engagements.ts";
import { integrationRoutes } from "./routes/integrations.ts";
import { machineRoutes } from "./routes/machines.ts";
import { approvalRoutes, sessionRoutes } from "./routes/sessions.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { workspaceRoutes } from "./routes/workspace.ts";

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

/** Decodes a URL path segment, or returns null for malformed %-encoding. */
function decodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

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

const ROUTE_GROUPS: readonly RouteGroup[] = [
  accessRoutes,
  workspaceRoutes,
  engagementRoutes,
  browserRoutes,
  agentRoutes,
  machineRoutes,
  sessionRoutes,
  approvalRoutes,
  integrationRoutes,
  settingsRoutes,
];

export function createHttpHandler(deps: RouteDeps) {
  const { config, stores, sessionManager } = deps;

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
      principal = stores.tokens.verifyAccessToken(token);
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
      const engagementId = engMatch ? decodePathSegment(engMatch[1]!) : null;
      if (engMatch && engagementId === null) return errJson("The address is not valid", 400);
      if (engMatch && engagementId !== sessionCtx.engagementId) {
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
        const engagementId = engMatch ? decodePathSegment(engMatch[1]!) : null;
        if (engMatch && engagementId === null) return errJson("The address is not valid", 400);
        if (engMatch && engagementId !== principal.engagementId) {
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
      const ctx: RouteContext = { ...deps, req, url, path, method, principal, sessionCtx, metrics, startedAt };
      for (const routes of ROUTE_GROUPS) {
        const response = await routes(ctx);
        if (response) return response;
      }

      return errJson(`Not found: ${method} ${path}`, 404);
    } catch (err) {
      // An id in the path that can't be decoded.
      if (err instanceof URIError) return errJson("The address is not valid", 400);
      if (!(err instanceof ExpectedError)) throw err;
      const delivery = err instanceof ApprovalDeliveryError ? { retryable: err.retryable, approval: err.approval } : {};
      return json(redactForViewer(principal, { error: err.message, ...delivery }), err.statusCode);
    }
  }
}
