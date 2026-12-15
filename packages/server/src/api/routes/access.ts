import type { AccessRole } from "@riftor/contracts";
import { configureTailscaleServe, getTailscaleStatus } from "../../network/tailscale.ts";
import { errJson, json, readJsonBody } from "../http.ts";
import type { RouteContext } from "./context.ts";

/** Who is calling, access tokens, node tokens and Tailscale. */
export async function accessRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, path, method, principal, sessionCtx, config, stores, wsHub, nodeHub } = ctx;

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

  if (path === "/api/access/tokens" && method === "GET") {
    return json({ tokens: stores.tokens.listAccessTokens() });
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
    const created = stores.tokens.createAccessToken({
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
    if (!stores.tokens.revokeAccessToken(tokenId)) {
      return errJson("Token not found or already revoked", 404);
    }
    wsHub.closeByTokenId(tokenId);
    return json({ ok: true });
  }

  if (path === "/api/nodes/tokens" && method === "GET") {
    return json({ tokens: stores.tokens.listNodeTokens() });
  }
  if (path === "/api/nodes/tokens" && method === "POST") {
    const body = await readJsonBody<{ label?: string; expiresInHours?: number }>(req);
    if (body.expiresInHours !== undefined && (!Number.isFinite(body.expiresInHours) || body.expiresInHours <= 0)) {
      return errJson("expiresInHours must be a positive number", 400);
    }
    const created = stores.tokens.createNodeToken({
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
    if (!stores.tokens.revokeNodeToken(tokenId)) {
      return errJson("Node token not found or already revoked", 404);
    }
    nodeHub?.disconnectByTokenId(tokenId);
    return json({ ok: true });
  }

  return null;
}
