import {
  ASSET_COVERAGE_STATUSES,
  EXPLORATION_NODE_KINDS,
  EXPLORATION_NODE_STATUSES,
} from "@riftor/contracts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json } from "../http.ts";
import { assetItems } from "../recordFields.ts";
import { list, oneOf, readBody, required, requiredText, text } from "../requestBody.ts";
import type { EngagementRouteContext } from "./context.ts";

/** The asset and exploration graphs of one engagement. */
export async function assetRoutes(ctx: EngagementRouteContext): Promise<Response | null> {
  const { req, method, principal, sessionCtx, stores, wsHub, engId, sub } = ctx;

  if (sub === "assets" && method === "GET") {
    return json(redactForViewer(principal, { assets: stores.listAssets(engId) }));
  }

  if (sub === "assets/bulk" && method === "POST") {
    const body = await readBody(req, { items: required(assetItems), sessionId: text });
    const res = stores.bulkAddAssets(
      engId,
      body.items.map((item) => ({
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
    const body = await readBody(req, { coverageStatus: required(oneOf(ASSET_COVERAGE_STATUSES)) });
    const asset = stores.updateAssetCoverage(assetId, body.coverageStatus);
    if (!asset) return errJson("Asset not found", 404);
    wsHub.broadcast({ type: "asset.upserted", asset });
    return json({ asset });
  }

  if (sub === "exploration" && method === "GET") {
    return json(redactForViewer(principal, { nodes: stores.listExploration(engId) }));
  }

  if (sub === "exploration" && method === "POST") {
    const body = await readBody(req, {
      kind: required(oneOf(EXPLORATION_NODE_KINDS)),
      title: requiredText,
      detail: text,
      status: oneOf(EXPLORATION_NODE_STATUSES),
      parentId: text,
      assignedSessionId: text,
      anchorAssetIds: list(text),
    });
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
    const body = await readBody(req, { status: oneOf(EXPLORATION_NODE_STATUSES), detail: text });
    const node = stores.updateExplorationNode(nodeId, body);
    if (!node) return errJson("Exploration node not found", 404);
    wsHub.broadcast({ type: "exploration.upserted", node });
    return json({ node });
  }

  return null;
}
