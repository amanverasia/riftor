import { AGENT_ROLES, ALL_THINKING_LEVELS, PROVIDER_KINDS } from "@riftor/contracts";
import { resolveScopedWorkdir } from "../../security/scopedWorkdir.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json, parseMessagePage } from "../http.ts";
import { flag, oneOf, readBody, requiredText, text } from "../requestBody.ts";
import type { RouteContext } from "./context.ts";

/** Agent sessions and their transcripts. */
export async function sessionRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, sessionCtx, config, stores, sessionManager } = ctx;

  if (path === "/api/sessions" && method === "GET") {
    const scopedEng = principal?.engagementId ?? sessionCtx?.engagementId;
    const engId = scopedEng || url.searchParams.get("engagementId") || undefined;
    return json(redactForViewer(principal, { sessions: stores.listSessions(engId) }));
  }
  if (path === "/api/sessions" && method === "POST") {
    const body = await readBody(req, {
      engagementId: requiredText,
      machineId: text,
      provider: oneOf(PROVIDER_KINDS),
      role: oneOf(AGENT_ROLES),
      title: text,
      model: text,
      thinkingLevel: oneOf(ALL_THINKING_LEVELS),
      workdir: text,
      parentSessionId: text,
      initialPrompt: text,
    });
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
    const session = await sessionManager.createSession({ ...body, workdir });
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
      const body = await readBody(req, { provider: requiredText, modelId: requiredText });
      const updated = await sessionManager.setSessionModel(sId, body.provider, body.modelId);
      return json({ session: updated });
    }
    if (sub === "thinking" && method === "POST") {
      const body = await readBody(req, { level: oneOf(ALL_THINKING_LEVELS) });
      if (!body.level) return errJson("level is required");
      const updated = await sessionManager.setSessionThinkingLevel(sId, body.level);
      return json({ session: updated });
    }
    if (sub === "prompt" && method === "POST") {
      const body = await readBody(req, { message: requiredText, steer: flag, asGuide: flag });
      if (body.asGuide) {
        await sessionManager.guideSession(sId, body.message, { steer: Boolean(body.steer) });
      } else {
        await sessionManager.sendPrompt(sId, body.message, Boolean(body.steer));
      }
      return json({ ok: true });
    }
    if (sub === "settle" && method === "POST") {
      const body = await readBody(req, { summary: text });
      const updated = sessionManager.settleSession(sId, { summary: body.summary });
      return json({ session: updated });
    }
    if (sub === "archive" && method === "POST") {
      const body = await readBody(req, { reason: text });
      const updated = sessionManager.archiveSession(sId, { reason: body.reason });
      return json({ session: updated });
    }
    if (sub === "reparent" && method === "POST") {
      const body = await readBody(req, { parentSessionId: text });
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

  return null;
}

/** Requests that wait for an operator's decision. */
export async function approvalRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, sessionCtx, stores, sessionManager } = ctx;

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
    const body = await readBody(req, { approved: flag, value: text, note: text, allowHostForEngagement: flag });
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

  return null;
}
