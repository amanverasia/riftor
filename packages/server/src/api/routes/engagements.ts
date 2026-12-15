import {
  ACTIVITY_TYPES,
  type ActivityType,
  ENGAGEMENT_STATUSES,
  evaluateScopeHost,
  NOISE_PROFILES,
  omitUndefined,
  PROVIDER_KINDS,
  type Scope,
  SCOPE_MODES,
  validateScopeEntries,
} from "@riftor/contracts";
import { exportEngagementArchive, importEngagementArchive } from "../../db/archive.ts";
import { SAMPLE_ENGAGEMENT_NAME, seedSampleEngagement } from "../../db/sampleEngagement.ts";
import { ReportRedactor } from "../../security/redact.ts";
import { generateReport, type ReportFormat, type ReviewFilter } from "../../security/reports.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { recordReportGenerated } from "../../telemetry/rollup.ts";
import { resolveTelemetryStatus } from "../../telemetry/settings.ts";
import { errJson, json } from "../http.ts";
import {
  fields,
  flag,
  list,
  number,
  oneOf,
  orNull,
  readBody,
  readJson,
  required,
  requiredText,
  text,
} from "../requestBody.ts";
import { assetRoutes } from "./assets.ts";
import { engagementBrowserRoutes } from "./browser.ts";
import type { EngagementRouteContext, RouteContext } from "./context.ts";
import { findingRoutes } from "./findings.ts";

const SCOPE_FIELDS = {
  target: text,
  platform: text,
  bountyRange: text,
  inScope: list(text),
  outOfScope: list(text),
  mode: oneOf(SCOPE_MODES),
  notes: text,
};

/** The engagement list, and everything below one engagement. */
export async function engagementRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, path, method, principal, sessionCtx, stores, wsHub } = ctx;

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
    const body = await readJson(req);
    try {
      const result = importEngagementArchive(stores, body);
      wsHub.broadcast({ type: "engagement.updated", engagement: result.engagement });
      return json(result, 201);
    } catch (err) {
      return errJson(err instanceof Error ? err.message : String(err), 400);
    }
  }
  if (path === "/api/engagements" && method === "POST") {
    const body = await readBody(req, {
      name: requiredText,
      workdir: text,
      scope: fields(SCOPE_FIELDS),
      noiseProfile: oneOf(NOISE_PROFILES),
      budgetUsd: number,
    });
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
  if (!engMatch) return null;
  const engId = decodeURIComponent(engMatch[1]!);
  const sub = engMatch[2] || "";
  const eng = stores.getEngagement(engId);
  if (!eng) return errJson("Engagement not found", 404);

  const engagement: EngagementRouteContext = { ...ctx, engId, eng, sub };
  return (await engagementDetailRoutes(engagement)) ??
    (await assetRoutes(engagement)) ??
    (await findingRoutes(engagement)) ??
    (await engagementBrowserRoutes(engagement));
}

/** One engagement: settings, scope, activity, methodology, notes, reports and scans. */
async function engagementDetailRoutes(ctx: EngagementRouteContext): Promise<Response | null> {
  const {
    req, url, method, principal, sessionCtx, config, stores, wsHub, browserHub, sessionManager, orchestrator, engId, eng, sub,
  } = ctx;

  if (sub === "" && method === "PATCH") {
    if (sessionCtx) {
      return errJson("Forbidden: session tokens cannot modify engagement settings", 403);
    }
    const body = await readBody(req, {
      name: text,
      noiseProfile: oneOf(NOISE_PROFILES),
      budgetUsd: orNull(number),
      status: oneOf(ENGAGEMENT_STATUSES),
      // Replaces the whole scope, so a forgotten rule or mode must not go unnoticed.
      scope: fields({
        ...SCOPE_FIELDS,
        target: requiredText,
        inScope: required(SCOPE_FIELDS.inScope),
        outOfScope: required(SCOPE_FIELDS.outOfScope),
        mode: required(SCOPE_FIELDS.mode),
      }),
    });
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
    const body = await readBody(req, SCOPE_FIELDS);
    const nextScope: Scope = { ...eng.scope, ...body };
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
    const body = await readBody(req, { host: requiredText });
    return json(evaluateScopeHost(body.host, eng.scope));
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

  if (sub === "methodology" && method === "GET") {
    return json(redactForViewer(principal, { items: stores.listMethodology(engId) }));
  }

  if (sub === "methodology/toggle" && method === "POST") {
    const body = await readBody(req, { item: requiredText, checked: flag, notes: text });
    const item = stores.toggleMethodology(engId, body.item, body.checked, body.notes);
    if (!item) return errJson(`Methodology item not found: ${body.item}`, 404);
    wsHub.broadcast({ type: "methodology.updated", item });
    return json({ item });
  }

  if (sub === "notes" && method === "GET") {
    return json(redactForViewer(principal, { notes: stores.listNotes(engId) }));
  }

  if (sub === "notes" && method === "POST") {
    const body = await readBody(req, { text: requiredText, author: text });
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
    const body = await readBody(req, {
      target: text,
      scanType: oneOf(["quick", "baseline", "full"]),
      goal: text,
      autonomous: flag,
      machineId: text,
      provider: oneOf(PROVIDER_KINDS),
      model: text,
      customInstructions: text,
    });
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
    const body = await readBody(req, {
      role: oneOf(["orchestrator", "red_teamer", "report_maker", "planner"]),
      target: text,
      goal: text,
      title: text,
      parentSessionId: text,
      machineId: text,
      provider: oneOf(PROVIDER_KINDS),
      model: text,
    });
    if (body.parentSessionId) {
      const parent = stores.getSession(body.parentSessionId);
      if (!parent || parent.engagementId !== engId) {
        return errJson("parentSessionId must be an existing session in the same engagement", 400);
      }
    }
    const res = await orchestrator.startOrchestratorTeam({
      engagementId: engId,
      role: body.role ?? "orchestrator",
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

  return null;
}
