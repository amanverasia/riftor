import type { AssetCoverageStatus, AssetKind, ExplorationNodeKind, ExplorationNodeStatus } from "@riftor/contracts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json, readJsonBody } from "../http.ts";
import type { EngagementRouteContext } from "./context.ts";

/** The asset and exploration graphs of one engagement. */
export async function assetRoutes(ctx: EngagementRouteContext): Promise<Response | null> {
  const { req, method, principal, sessionCtx, stores, wsHub, engId, sub } = ctx;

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

  return null;
}
