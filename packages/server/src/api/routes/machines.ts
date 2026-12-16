import { defaultProvider, type Loose, type Machine, type ProviderKind, type SessionProviderBinary } from "@riftor/contracts";
import { classifySessionError } from "../../runtime/errorClassifier.ts";
import {
  assessMachineReadiness,
  findRecentProviderAuthError,
  type ProviderModelCheck,
  SESSION_PROVIDERS,
} from "../../runtime/readiness.ts";
import { isTerminalSessionStatus } from "../../runtime/sessionManager.ts";
import { probeLocalMachine, probeSshMachine } from "../../runtime/sshTransport.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json } from "../http.ts";
import { flag, oneOf, port, readBody, requiredText, text } from "../requestBody.ts";
import type { RouteContext } from "./context.ts";

/** Machines, their probes and their models. */
export async function machineRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, stores, wsHub, nodeHub, sessionManager } = ctx;

  if (path === "/api/machines" && method === "GET") {
    return json(redactForViewer(principal, { machines: stores.listMachines() }));
  }
  if (path === "/api/machines" && method === "POST") {
    const body = await readBody(req, {
      name: requiredText,
      // The local machine always exists, and nodes add themselves when they join.
      kind: oneOf(["ssh"]),
      sshTarget: text,
      sshPort: port,
      sshIdentityFile: text,
      remoteWorkdir: text,
    });
    const machine = stores.addMachine({ ...body, kind: "ssh" });
    wsHub.broadcast({ type: "machine.updated", machine });
    return json({ machine }, 201);
  }

  const machineMatch = path.match(/^\/api\/machines\/([^/]+)(?:\/(.*))?$/);
  if (machineMatch) {
    const mId = decodeURIComponent(machineMatch[1]!);
    const sub = machineMatch[2] || "";
    const machine = stores.getMachine(mId);
    if (!machine) return errJson("Machine not found", 404);

    if (sub === "" && method === "DELETE") {
      if (machine.kind === "local") return errJson("Cannot delete local machine", 400);
      for (const session of stores.listSessions()) {
        if (session.machineId === mId && !isTerminalSessionStatus(session.status)) {
          sessionManager.stopSession(session.id, "The machine was removed");
        }
      }
      nodeHub?.removeNode(mId);
      stores.deleteMachine(mId);
      wsHub.broadcast({ type: "machine.deleted", machineId: mId });
      return json({ ok: true });
    }

    const runProbe = async (): Promise<Loose<{ machine: Machine; online: boolean; error?: string }>> => {
      if (machine.kind === "local") {
        const caps = await probeLocalMachine();
        const updated = stores.updateMachineProbe(mId, "online", caps)!;
        wsHub.broadcast({ type: "machine.updated", machine: updated });
        return { machine: updated, online: true };
      }
      if (machine.kind === "remote_daemon") {
        if (!nodeHub) return { machine, online: false, error: "NodeHub not available" };
        const res = await nodeHub.probeRemoteNode(mId);
        return { machine: res.machine ?? machine, online: res.online, error: res.error };
      }
      const probeRes = await probeSshMachine(machine);
      const updated = stores.updateMachineProbe(
        mId,
        probeRes.online ? "online" : "offline",
        probeRes.capabilities,
      )!;
      wsHub.broadcast({ type: "machine.updated", machine: updated });
      return { machine: updated, online: probeRes.online, error: probeRes.error };
    };

    if (sub === "probe" && method === "POST") {
      if (machine.kind === "remote_daemon" && !nodeHub) return errJson("NodeHub not available", 500);
      const probed = await runProbe();
      return json({ machine: probed.machine, error: probed.error });
    }

    if (sub === "readiness" && method === "POST") {
      const body = await readBody(req, { checkAuth: flag, refresh: flag });
      const probed = await runProbe();
      const authChecks: Partial<Record<SessionProviderBinary, ProviderModelCheck>> = {};
      if (probed.online && body.checkAuth !== false) {
        const machineSessions = stores.listSessions().filter((s) => s.machineId === mId);
        await Promise.all(
          SESSION_PROVIDERS.filter((p) => Boolean(probed.machine.capabilities.providers[p])).map(async (p) => {
            const res = await sessionManager.models.probe(mId, p, Boolean(body.refresh));
            if (res.error) {
              authChecks[p] = {
                modelCount: 0,
                error: res.error,
                ...(classifySessionError(res.error) === "provider_auth" ? { expiredSource: "probe" as const } : {}),
              };
              return;
            }
            const reportedAuth = probed.machine.capabilities.providerAuthStatus?.[p];
            if (reportedAuth?.expired === true) {
              const expiredProviders = Array.isArray(reportedAuth.expiredProviders)
                ? reportedAuth.expiredProviders.filter((x): x is string => typeof x === "string" && x.length > 0)
                : [];
              authChecks[p] = {
                modelCount: res.models.length,
                expiredDetail:
                  typeof reportedAuth.detail === "string" && reportedAuth.detail.trim().length > 0
                    ? reportedAuth.detail
                    : `Stored ${p} OAuth credential expired${expiredProviders.length > 0 ? ` (${expiredProviders.join(", ")})` : ""}.`,
                expiredSource: "stored_token",
              };
              return;
            }
            if (res.models.length === 0) {
              authChecks[p] = { modelCount: 0 };
              return;
            }
            const recent = findRecentProviderAuthError(machineSessions, mId, p);
            if (recent) {
              authChecks[p] = {
                modelCount: res.models.length,
                expiredDetail: `Most recent ${p} session (${recent.sessionId}) failed authentication: ${recent.detail}`,
                expiredSource: "recent_session",
              };
              return;
            }
            authChecks[p] = { modelCount: res.models.length };
          }),
        );
      }
      const readiness = assessMachineReadiness({
        machine: probed.machine,
        online: probed.online,
        probeError: probed.error,
        authChecks,
      });
      return json({ machine: probed.machine, readiness });
    }

    if (sub === "models" && method === "GET") {
      const provider = (url.searchParams.get("provider") || defaultProvider(machine)) as ProviderKind;
      const refresh = url.searchParams.get("refresh") === "1";
      const models = await sessionManager.models.list(mId, provider, refresh);
      return json({ models });
    }
  }

  return null;
}
