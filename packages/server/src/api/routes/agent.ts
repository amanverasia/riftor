import type { AgentRole, ProviderKind } from "@riftor/contracts";
import { resolveScopedWorkdir } from "../../security/scopedWorkdir.ts";
import { sessionSubtreeIds } from "../../security/sessionAuthority.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json, parseMessagePage, readJsonBody } from "../http.ts";
import type { RouteContext } from "./context.ts";

/** Tools that agents call with their session token. */
export async function agentRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, sessionCtx, config, stores, browserHub, sessionManager } = ctx;

  if (path === "/api/agent/browser/action" && method === "POST") {
    if (principal?.role === "viewer") {
      return errJson("Forbidden: viewer token is read-only", 403);
    }
    if (!sessionCtx || principal) {
      return errJson("Forbidden: active session token required", 403);
    }
    if (!browserHub) return errJson("Browser harness unavailable", 500);
    const body = await readJsonBody<{
      action?: string;
      engagementId?: string;
      url?: string;
      selector?: string;
      x?: number;
      y?: number;
      text?: string;
      clear?: boolean;
      submit?: boolean;
      profileName?: string;
      title?: string;
      findingId?: string;
      format?: "jpeg" | "png";
    }>(req);
    if (
      typeof body.engagementId === "string" &&
      body.engagementId.trim() &&
      body.engagementId.trim() !== sessionCtx.engagementId
    ) {
      return errJson("Forbidden: token restricted to another engagement", 403);
    }
    return json(await browserHub.handleAgentAction(sessionCtx, body));
  }
  if (path === "/api/agent/machines" && method === "GET") {
    return json(redactForViewer(principal, { machines: stores.listMachines() }));
  }
  if (path === "/api/agent/sessions" && method === "GET") {
    const scopedEng = sessionCtx?.engagementId ?? principal?.engagementId;
    return json(redactForViewer(principal, { sessions: stores.listSessions(scopedEng) }));
  }
  const agentSesMatch = path.match(/^\/api\/agent\/sessions\/([^/]+)\/(messages|prompt|settle|archive)$/);
  if (agentSesMatch) {
    const sId = decodeURIComponent(agentSesMatch[1]!);
    const action = agentSesMatch[2]!;
    const ses = stores.getSession(sId);
    if (!ses) return errJson("Session not found", 404);
    const scopedEng = sessionCtx?.engagementId ?? principal?.engagementId;
    if (scopedEng && ses.engagementId !== scopedEng) {
      return errJson("Forbidden: session belongs to another engagement", 403);
    }
    // Session tokens may guide/settle/archive only inside their own subtree (#137);
    // prompting is also the auto-resume path in guideSession, so it is gated too.
    // Reading messages stays engagement-wide, as orchestrators legitimately read output.
    if (sessionCtx && action !== "messages") {
      if (!sessionSubtreeIds(stores, ses.engagementId, sessionCtx.sessionId).has(sId)) {
        return errJson("Forbidden: session tokens can only act on sessions in their own subtree", 403);
      }
    }
    if (action === "messages" && method === "GET") {
      if (sessionCtx?.sessionId && sessionCtx.sessionId !== sId) {
        sessionManager.recordOutputRead(sessionCtx.sessionId, sId);
      }
      const page = parseMessagePage(url.searchParams, { defaultLimit: 40, maxLimit: 100 });
      if (!page) return errJson("before must be a message sequence number");
      return json(redactForViewer(principal, stores.pageSessionMessages(sId, page)));
    }
    if (action === "prompt" && method === "POST") {
      const body = await readJsonBody<{ message?: string; steer?: boolean }>(req);
      if (!body.message) return errJson("message is required");
      await sessionManager.guideSession(sId, body.message, {
        steer: Boolean(body.steer),
        fromSessionId: sessionCtx?.sessionId,
      });
      return json({ ok: true });
    }
    if (action === "settle" && method === "POST") {
      const body = await readJsonBody<{ summary?: string }>(req).catch(() => ({} as { summary?: string }));
      const updated = sessionManager.settleSession(sId, {
        summary: body.summary,
        actorSessionId: sessionCtx?.sessionId,
      });
      return json({ session: updated });
    }
    if (action === "archive" && method === "POST") {
      const body = await readJsonBody<{ reason?: string }>(req).catch(() => ({} as { reason?: string }));
      const updated = sessionManager.archiveSession(sId, {
        reason: body.reason,
        actorSessionId: sessionCtx?.sessionId,
      });
      return json({ session: updated });
    }
  }

  if (path === "/api/agent/delegate" && method === "POST") {
    const body = await readJsonBody<{
      engagementId?: string;
      parentSessionId?: string;
      role?: AgentRole;
      machineId?: string;
      provider?: ProviderKind;
      title?: string;
      task?: string;
    }>(req);
    const engagementId = sessionCtx?.engagementId || body.engagementId;
    if (!engagementId || !body.task) return errJson("engagementId and task are required");
    if (principal?.engagementId && engagementId !== principal.engagementId) {
      return errJson("Forbidden: token restricted to another engagement", 403);
    }
    const delegateParentId = sessionCtx?.sessionId || body.parentSessionId;
    if (delegateParentId) {
      const parent = stores.getSession(delegateParentId);
      if (!parent || parent.engagementId !== engagementId) {
        return errJson("parentSessionId must be an existing session in the same engagement", 400);
      }
    }
    // A session token may only delegate onto its own machine (#137); pinning the
    // child explicitly also overrides the local-machine default for remote callers.
    if (sessionCtx && (
      (body.machineId !== undefined && body.machineId !== sessionCtx.machineId) ||
      !stores.getMachine(sessionCtx.machineId)
    )) {
      return errJson("Forbidden: session tokens can only delegate on their own machine", 403);
    }
    const machineId = sessionCtx?.machineId ?? body.machineId;
    let workdir: string | undefined;
    if (sessionCtx || principal?.engagementId) {
      const eng = stores.getEngagement(engagementId);
      if (!eng) return errJson("Engagement not found", 404);
      const machines = stores.listMachines();
      const machine = machines.find((m) => m.id === machineId) ??
        machines.find((m) => m.kind === "local") ?? machines[0];
      if (!machine) return errJson("No machine registered", 400);
      const result = resolveScopedWorkdir({ engagement: eng, machine, dataDir: config.dataDir });
      if ("error" in result) return errJson(result.error, 403);
      workdir = result.workdir;
    }
    const session = await sessionManager.createSession({
      engagementId,
      parentSessionId: delegateParentId,
      role: body.role ?? "recon",
      machineId,
      workdir,
      provider: body.provider ?? "omp",
      title: body.title,
      initialPrompt: body.task,
    });
    return json({ session }, 201);
  }

  return null;
}
