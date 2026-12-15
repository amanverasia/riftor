import {
  type DeletedFinding,
  type EvidenceKind,
  type EvidenceSource,
  type FindingConfidence,
  type FindingReviewState,
  type FindingSeverity,
  type FindingStatus,
  omitUndefined,
} from "@riftor/contracts";
import { findCandidateDuplicates, FindingMergeError, mergeDuplicateFinding } from "../../db/findingDedup.ts";
import { sessionFindingWriteError } from "../../security/sessionAuthority.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json, readJsonBody } from "../http.ts";
import type { EngagementRouteContext } from "./context.ts";

function isFindingReviewState(value: unknown): value is FindingReviewState {
  return value === "needs_review" || value === "approved" ||
    value === "rejected" || value === "needs_more_evidence";
}

/** Findings and evidence of one engagement. */
export async function findingRoutes(ctx: EngagementRouteContext): Promise<Response | null> {
  const { req, url, method, principal, sessionCtx, stores, wsHub, engId, sub } = ctx;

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

  return null;
}
