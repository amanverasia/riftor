import {
  type DeletedFinding,
  EVIDENCE_KINDS,
  EVIDENCE_SOURCES,
  FINDING_REVIEW_STATES,
  omitUndefined,
} from "@riftor/contracts";
import { findCandidateDuplicates, FindingMergeError, mergeDuplicateFinding } from "../../db/findingDedup.ts";
import { sessionFindingWriteError } from "../../security/sessionAuthority.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json } from "../http.ts";
import { FINDING_FIELDS } from "../recordFields.ts";
import { oneOf, readBody, required, requiredText, text } from "../requestBody.ts";
import type { EngagementRouteContext } from "./context.ts";

/** A person's decision about a finding. Who made it and when is never taken from the request. */
const REVIEW_FIELDS = { reviewState: oneOf(FINDING_REVIEW_STATES), reviewRationale: text };

/** Findings and evidence of one engagement. */
export async function findingRoutes(ctx: EngagementRouteContext): Promise<Response | null> {
  const { req, url, method, principal, sessionCtx, stores, wsHub, engId, sub } = ctx;

  if (sub === "findings" && method === "GET") {
    return json(redactForViewer(principal, { findings: stores.listFindings(engId) }));
  }

  if (sub === "findings" && method === "POST") {
    const { reviewState, reviewRationale, ...findingInput } = await readBody(req, {
      ...FINDING_FIELDS,
      ...REVIEW_FIELDS,
      title: requiredText,
      createdBySessionId: text,
    });
    const createdBySessionId = sessionCtx?.sessionId ?? findingInput.createdBySessionId;
    const isAgentCreated = Boolean(sessionCtx || createdBySessionId);
    const res = stores.addFinding(engId, {
      ...findingInput,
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
    const body = await readBody(req, { duplicateId: requiredText });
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
      const { reviewState, reviewRationale, ...findingPatch } = await readBody(req, { ...FINDING_FIELDS, ...REVIEW_FIELDS });
      const reviewRequested = reviewState !== undefined || reviewRationale !== undefined;
      if (sessionCtx && reviewRequested) {
        return errJson("Forbidden: session tokens cannot make human review decisions", 403);
      }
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
    const body = await readBody(req, {
      kind: required(oneOf(EVIDENCE_KINDS)),
      title: requiredText,
      findingId: text,
      assetId: text,
      filename: text,
      filePath: text,
      caidoRequestId: text,
      rawRequest: text,
      rawResponse: text,
      curlCommand: text,
      content: text,
      createdBySessionId: text,
      machineId: text,
      source: oneOf(EVIDENCE_SOURCES),
    });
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
