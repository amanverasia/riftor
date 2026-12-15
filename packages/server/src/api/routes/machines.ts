import type { Loose, Machine, MachineKind, ProviderKind, SessionProviderBinary } from "@riftor/contracts";
import { classifySessionError } from "../../runtime/errorClassifier.ts";
import {
  assessMachineReadiness,
  findRecentProviderAuthError,
  type ProviderModelCheck,
  SESSION_PROVIDERS,
} from "../../runtime/readiness.ts";
import { probeLocalMachine, probeSshMachine } from "../../runtime/sshTransport.ts";
import { redactForViewer } from "../../security/viewerRedaction.ts";
import { errJson, json, readJsonBody } from "../http.ts";
import type { RouteContext } from "./context.ts";

/** Machines, their probes and their models. */
export async function machineRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, stores, wsHub, nodeHub, sessionManager } = ctx;

  if (path === "/api/machines" && method === "GET") {
    return json(redactForViewer(principal, { machines: stores.listMachines() }));
  }
  if (path === "/api/machines" && method === "POST") {
    const body = await readJsonBody<{
      name?: string;
      kind?: MachineKind;
      sshTarget?: string;
      sshPort?: number;
      sshIdentityFile?: string;
      remoteWorkdir?: string;
    }>(req);
    if (typeof body.name !== "string" || !body.name.trim()) return errJson("name is required");
    const machine = stores.addMachine({
      name: body.name,
      kind: body.kind ?? "ssh",
      sshTarget: body.sshTarget,
      sshPort: body.sshPort,
      sshIdentityFile: body.sshIdentityFile,
      remoteWorkdir: body.remoteWorkdir,
    });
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
      if (!stores.deleteMachine(mId)) return errJson("Cannot delete local machine", 400);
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
      const body = await readJsonBody<{ checkAuth?: boolean; refresh?: boolean }>(req);
      const probed = await runProbe();
      const authChecks: Partial<Record<SessionProviderBinary, ProviderModelCheck>> = {};
      if (probed.online && body.checkAuth !== false) {
        const machineSessions = stores.listSessions().filter((s) => s.machineId === mId);
        await Promise.all(
          SESSION_PROVIDERS.filter((p) => Boolean(probed.machine.capabilities.providers[p])).map(async (p) => {
            const res = await sessionManager.probeProviderModels(mId, p, Boolean(body.refresh));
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
      const provider = (url.searchParams.get("provider") || "omp") as ProviderKind;
      const refresh = url.searchParams.get("refresh") === "1";
      const models = await sessionManager.listModelsForMachine(mId, provider, refresh);
      return json({ models });
    }
  }

  return null;
}
