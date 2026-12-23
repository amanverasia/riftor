import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

// Regression tests for #195 (follow-up to #133): install-wide side effects
// that are not admin-only (browser runtime install, sample seeding, archive
// import, machine probe/readiness, approving a browser_install gate) must
// require an unscoped principal. Engagement-scoped tokens of any role and
// session tokens get 403; unscoped admins and operators keep access.
describe("engagement-scoped principals cannot trigger install-wide side effects (#195)", () => {
  let dir: string;
  let srv: RiftorServerHandle;
  let engAId: string;
  let localMachineId: string;
  let scopedAdminToken: string;
  let scopedOperatorToken: string;
  let unscopedOperatorToken: string;
  const masterToken = "scoped-install-wide-195-master-token";
  const sessionToken = "fake-session-token-195";
  // Never a real machine: unscoped controls that pass the guard must not
  // probe or download anything.
  const ghostMachineId = "mch_ghost_195";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "riftor-scoped-install-wide-195-test-"));
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: masterToken, telemetry: false });
    await srv.localProbePromise;
    const engA = srv.stores.createEngagement({
      name: "Scoped install-wide engagement A",
      scope: { target: "https://a.example.test", inScope: ["a.example.test"], outOfScope: [], mode: "strict" },
    });
    engAId = engA.id;
    localMachineId = srv.stores.listMachines().find((m) => m.kind === "local")!.id;
    scopedAdminToken = srv.stores.tokens.createAccessToken({ label: "Scoped admin", role: "admin", engagementId: engAId }).rawToken;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "Scoped operator", role: "operator", engagementId: engAId }).rawToken;
    unscopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "Unscoped operator", role: "operator" }).rawToken;
    // Register a synthetic session token without spawning an agent process.
    srv.stores.createSessionRecord({
      id: "ses_fake_195",
      engagementId: engAId,
      machineId: localMachineId,
      provider: "omp",
      role: "tester",
      title: "Synthetic session",
      workdir: dir,
    });
    (srv.sessionManager as unknown as { sessionTokens: Map<string, unknown> }).sessionTokens.set(sessionToken, {
      sessionId: "ses_fake_195",
      engagementId: engAId,
      machineId: localMachineId,
      persisted: false,
    });
  });

  afterAll(() => {
    srv?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    return { status: res.status, payload };
  };

  // Probe/readiness target the real local machine: the guard must fire
  // before any probe runs. Browser install targets the ghost machine so a
  // guard regression can never start a real Chromium download.
  const scopedRoutes = () => [
    { method: "POST", path: "/api/browser/install", body: { machineId: ghostMachineId } },
    { method: "POST", path: "/api/engagements/sample", body: {} },
    { method: "POST", path: "/api/engagements/import", body: {} },
    { method: "POST", path: `/api/machines/${localMachineId}/probe`, body: {} },
    { method: "POST", path: `/api/machines/${localMachineId}/readiness`, body: { checkAuth: false } },
  ];

  test("scoped admin, scoped operator and session tokens get 403 on install-wide routes", async () => {
    const engagementsBefore = srv.stores.listEngagements().length;
    const probedBefore = srv.stores.getMachine(localMachineId)?.lastProbedAt;
    for (const token of [scopedAdminToken, scopedOperatorToken, sessionToken]) {
      for (const route of scopedRoutes()) {
        const res = await call(token, route.method, route.path, route.body);
        expect({ path: route.path, status: res.status }).toEqual({ path: route.path, status: 403 });
        expect(res.payload.error).toBe("Forbidden: install-wide action requires an unscoped token");
      }
    }
    expect(srv.stores.listEngagements().length).toBe(engagementsBefore);
    expect(srv.stores.getMachine(localMachineId)?.lastProbedAt).toBe(probedBefore);
  });

  test("unscoped admin and operator pass the install-wide guard", async () => {
    const unscopedRoutes = [
      { method: "POST", path: "/api/browser/install", body: { machineId: ghostMachineId } },
      { method: "POST", path: `/api/machines/${ghostMachineId}/probe`, body: {} },
      { method: "POST", path: `/api/machines/${ghostMachineId}/readiness`, body: { checkAuth: false } },
      // Invalid archive body: passes the guard, fails validation with 400.
      { method: "POST", path: "/api/engagements/import", body: {} },
    ];
    for (const token of [masterToken, unscopedOperatorToken]) {
      for (const route of unscopedRoutes) {
        const res = await call(token, route.method, route.path, route.body);
        expect({ path: route.path, status: res.status }).not.toEqual({ path: route.path, status: 403 });
      }
    }
    expect((await call(unscopedOperatorToken, "POST", "/api/engagements/sample")).status).toBe(201);
  });

  test("browser_install approval: scoped principals may deny but not approve", async () => {
    const mkApproval = () =>
      srv.stores.createApproval({
        engagementId: engAId,
        sessionId: "ses_fake_195",
        machineId: ghostMachineId,
        kind: "browser_install",
        title: "Install headless browser runtime on ghost",
        message: "Synthetic approval for #195 regression test.",
      });

    const approval = mkApproval();
    for (const token of [scopedAdminToken, scopedOperatorToken]) {
      const res = await call(token, "POST", `/api/approvals/${approval.id}/resolve`, { approved: true });
      expect(res.status).toBe(403);
      expect(res.payload.error).toContain("unscoped token");
    }
    // Session tokens cannot reach the approvals API at all.
    expect((await call(sessionToken, "POST", `/api/approvals/${approval.id}/resolve`, { approved: true })).status).toBe(403);
    expect(srv.stores.getApproval(approval.id)?.status).toBe("pending");

    // Control: an unscoped operator can approve an agent-requested install.
    // The ghost machine makes the triggered install fail harmlessly.
    const approved = await call(unscopedOperatorToken, "POST", `/api/approvals/${approval.id}/resolve`, { approved: true });
    expect(approved.status).toBe(200);
    expect(srv.stores.getApproval(approval.id)?.status).toBe("approved");

    // Denying has no install-wide side effect, so scoped principals may still deny.
    const toDeny = mkApproval();
    const denied = await call(scopedOperatorToken, "POST", `/api/approvals/${toDeny.id}/resolve`, { approved: false });
    expect(denied.status).toBe(200);
    expect(srv.stores.getApproval(toDeny.id)?.status).toBe("denied");
  });
});
