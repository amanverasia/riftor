import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Machine, MachineReadiness } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

describe("POST /api/machines/:id/readiness", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-readiness-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, init: RequestInit = {}, token = srv.config.authToken) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  }

  async function localMachine(): Promise<Machine> {
    const { machines } = (await (await api("/api/machines")).json()) as { machines: Machine[] };
    return machines.find((m) => m.kind === "local")!;
  }

  test("returns structured readiness for the local machine", async () => {
    const local = await localMachine();
    // checkAuth:false keeps the test hermetic: it never spawns a real omp/pi.
    const res = await api(`/api/machines/${local.id}/readiness`, {
      method: "POST",
      body: JSON.stringify({ checkAuth: false }),
    });
    expect(res.status).toBe(200);
    const { machine, readiness } = (await res.json()) as { machine: Machine; readiness: MachineReadiness };
    expect(machine.id).toBe(local.id);
    expect(readiness.machineId).toBe(local.id);
    expect(readiness.kind).toBe("local");
    expect(readiness.online).toBe(true);
    expect(["ready", "degraded", "blocked"]).toContain(readiness.status);
    expect(readiness.providers.map((p) => p.provider)).toEqual(["omp", "pi"]);
    expect(readiness.providers.every((p) => p.auth === "not_checked")).toBe(true);
    expect(readiness.issues.some((i) => i.code === "provider_auth_missing")).toBe(false);
    for (const issue of readiness.issues) {
      expect(issue.remediation.length).toBeGreaterThan(0);
    }
  });

  test("reports an offline remote node without probing it", async () => {
    // Registered daemon machine with no live socket in the NodeHub.
    const ghost = srv.stores.upsertRemoteNodeMachine({
      name: "ghost-node",
      capabilities: { hostname: "ghost", os: "linux/x64", isKali: false, providers: {}, tools: [], wordlists: [], caidoDetected: false },
    });
    const res = await api(`/api/machines/${ghost.id}/readiness`, { method: "POST", body: "{}" });
    const { readiness } = (await res.json()) as { readiness: MachineReadiness };
    expect(readiness.status).toBe("blocked");
    expect(readiness.issues.map((i) => i.code)).toEqual(["node_offline"]);
  });

  test("viewer tokens cannot run diagnostics and unknown machines 404", async () => {
    const local = await localMachine();
    const viewerRes = await api("/api/access/tokens", {
      method: "POST",
      body: JSON.stringify({ label: "readiness-viewer", role: "viewer" }),
    });
    const { rawToken } = (await viewerRes.json()) as { rawToken: string };
    const denied = await api(`/api/machines/${local.id}/readiness`, { method: "POST", body: "{}" }, rawToken);
    expect(denied.status).toBe(403);

    const missing = await api("/api/machines/mch_nope/readiness", { method: "POST", body: "{}" });
    expect(missing.status).toBe(404);
  });
});
