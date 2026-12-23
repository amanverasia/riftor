import { assessPrivateHost, evaluateScopeHost, isInfraHost, normalizeHost } from "@riftor/contracts";
import {
  burpToolRequiresDestination,
  burpToolRequiresUnscopedPrincipal,
  inspectBurpCallArguments,
} from "../../burp/burpMcpClient.ts";
import { buildCurlFromCaido } from "../../caido/caidoClient.ts";
import { saveSecrets } from "../../config.ts";
import { defaultHostAddressResolver } from "../../browser/scopeGuard.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json } from "../http.ts";
import { object, readBody, requiredText, text } from "../requestBody.ts";
import type { RouteContext } from "./context.ts";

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

/** Burp and Caido. */
export async function integrationRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, sessionCtx, config, stores, wsHub, caido, burp } = ctx;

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
    const body = await readBody(req, { name: requiredText, arguments: object, engagementId: text });
    const args = body.arguments ?? {};
    const requestedEngId = body.engagementId?.trim() || undefined;
    const pinnedEngagementId = sessionCtx?.engagementId || principal?.engagementId;
    if (burpToolRequiresUnscopedPrincipal(body.name) && (sessionCtx || !principal || principal.engagementId)) {
      return errJson(
        "Forbidden: Burp proxy history, scanner issues and editor contents require an unscoped token",
        403,
      );
    }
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
        // DNS-check every destination, like the other network paths: an
        // in-scope hostname whose A/AAAA records point at loopback, LAN or
        // metadata addresses is blocked unless that address itself is
        // explicitly listed in-scope by IP/CIDR. Unlike the other network
        // paths, Burp fails closed when resolution fails or times out: Burp
        // would resolve again at connect time with no pinning, so an
        // unverifiable destination is blocked rather than forwarded.
        // Check-to-connect rebinding through Burp's own resolver remains a
        // residual risk for destinations that do resolve.
        const assessment = await assessPrivateHost(
          host,
          scope,
          ctx.hostAddressResolver ?? defaultHostAddressResolver,
          { timeoutMs: 2000 },
        );
        if (assessment.resolutionFailed) {
          return errJson(
            `Blocked Burp call: could not resolve ${host} to verify it is not a private address`,
            403,
          );
        }
        if (assessment.requiresOperatorConfirmation) {
          return errJson(`Blocked Burp call: ${assessment.reason}`, 403);
        }
      }
    }
    try {
      return json({ result: await burp.callTool(body.name, args) });
    } catch (error) {
      return errJson(error instanceof Error ? error.message : String(error), 502);
    }
  }

  if (path === "/api/caido/status" && method === "GET") {
    return json(await caido.getStatus());
  }
  if (path === "/api/caido/config" && method === "PUT") {
    const body = await readBody(req, { url: text, token: text });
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
      const body = await readBody(req, { engagementId: requiredText, findingId: text, title: text });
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

  return null;
}
