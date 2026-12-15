import { parseScopeText } from "../../security/scopeParser.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json } from "../http.ts";
import { readBody, readJson, text } from "../requestBody.ts";
import type { RouteContext } from "./context.ts";

/** Workspace state, scope text parsing, metrics and the global MCP endpoint. */
export async function workspaceRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, path, method, principal, sessionCtx, stores, wsHub, nodeHub, mcpServer, metrics, startedAt } = ctx;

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

  if (path === "/mcp" && method === "POST") {
    const body = await readJson(req);
    // Defense in depth: an engagement-scoped principal is pinned to its engagement
    // inside every MCP tool, even though /mcp is already operator-only above.
    const rpcRes = await mcpServer.handleJsonRpc(body, { engagementId: principal?.engagementId });
    if (!rpcRes) return new Response(null, { status: 204 });
    return json(rpcRes);
  }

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

  if (path === "/api/scope/parse" && method === "POST") {
    const body = await readBody(req, { text });
    return json(parseScopeText(body.text ?? ""));
  }

  return null;
}
