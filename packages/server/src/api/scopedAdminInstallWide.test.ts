import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSecrets } from "../config.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

// Regression tests for #133: an engagement-scoped admin token must not be
// able to perform install-wide actions (mint tokens, node join tokens,
// machine management, global secrets/integration config, Tailscale serve,
// telemetry changes) and thereby escape its engagement pin. Before the fix
// isAdminOnlyPath only checked the role, so a scoped admin passed every
// check below except telemetry PUT.
describe("engagement-scoped admin cannot perform install-wide actions (#133)", () => {
  let dir: string;
  let srv: RiftorServerHandle;
  let engAId: string;
  let engBId: string;
  let scopedAdminToken: string;
  let scopedOperatorToken: string;
  const masterToken = "scoped-admin-133-master-token";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "riftor-scoped-admin-133-test-"));
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: masterToken, telemetry: false });
    const engA = srv.stores.createEngagement({
      name: "Scoped admin engagement A",
      scope: { target: "https://a.example.test", inScope: ["a.example.test"], outOfScope: [], mode: "strict" },
    });
    const engB = srv.stores.createEngagement({
      name: "Other engagement B",
      scope: { target: "https://b.example.test", inScope: ["b.example.test"], outOfScope: [], mode: "strict" },
    });
    engAId = engA.id;
    engBId = engB.id;
    scopedAdminToken = srv.stores.tokens.createAccessToken({ label: "Scoped admin", role: "admin", engagementId: engA.id }).rawToken;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "Scoped operator", role: "operator", engagementId: engA.id }).rawToken;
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

  test("blocks scoped admin from access tokens (list, mint, revoke)", async () => {
    const list = await call(scopedAdminToken, "GET", "/api/access/tokens");
    expect(list.status).toBe(403);
    expect(list.payload.error).toContain("install-wide");

    // Unscoped, other-engagement and even same-engagement mints are all
    // install-wide token administration for a scoped principal.
    for (const body of [
      { label: "esc-unscoped-admin", role: "admin" },
      { label: "esc-other-engagement", role: "operator", engagementId: engBId },
      { label: "esc-same-engagement", role: "operator", engagementId: engAId },
    ]) {
      const res = await call(scopedAdminToken, "POST", "/api/access/tokens", body);
      expect(res.status).toBe(403);
      expect(res.payload.error).toContain("install-wide");
    }
    expect(srv.stores.tokens.listAccessTokens().map((t) => t.label)).not.toContain("esc-unscoped-admin");
    expect(srv.stores.tokens.listAccessTokens().map((t) => t.label)).not.toContain("esc-other-engagement");
    expect(srv.stores.tokens.listAccessTokens().map((t) => t.label)).not.toContain("esc-same-engagement");

    const victim = srv.stores.tokens.createAccessToken({ label: "victim-access-token", role: "operator" }).record;
    const del = await call(scopedAdminToken, "DELETE", `/api/access/tokens/${victim.id}`);
    expect(del.status).toBe(403);
    expect(srv.stores.tokens.listAccessTokens().find((t) => t.id === victim.id)?.revokedAt).toBeUndefined();

    // Control: the unscoped master admin can still list and mint.
    expect((await call(masterToken, "GET", "/api/access/tokens")).status).toBe(200);
    expect((await call(masterToken, "POST", "/api/access/tokens", { label: "master-minted", role: "viewer" })).status).toBe(201);
  });

  test("blocks scoped admin from node join tokens", async () => {
    expect((await call(scopedAdminToken, "GET", "/api/nodes/tokens")).status).toBe(403);

    const mint = await call(scopedAdminToken, "POST", "/api/nodes/tokens", { label: "esc-node" });
    expect(mint.status).toBe(403);
    expect(srv.stores.tokens.listNodeTokens().map((t) => t.label)).not.toContain("esc-node");

    const victim = srv.stores.tokens.createNodeToken({ label: "victim-node-token" }).record;
    const del = await call(scopedAdminToken, "DELETE", `/api/nodes/tokens/${victim.id}`);
    expect(del.status).toBe(403);
    expect(srv.stores.tokens.listNodeTokens().find((t) => t.id === victim.id)?.revokedAt).toBeUndefined();

    // Control: unscoped master admin can still list node tokens.
    expect((await call(masterToken, "GET", "/api/nodes/tokens")).status).toBe(200);
  });

  test("blocks scoped admin from adding and deleting machines", async () => {
    const add = await call(scopedAdminToken, "POST", "/api/machines", {
      name: "esc-machine",
      kind: "ssh",
      sshTarget: "esc@a.example.test",
    });
    expect(add.status).toBe(403);
    expect(srv.stores.listMachines().map((m) => m.name)).not.toContain("esc-machine");

    const victim = srv.stores.addMachine({ name: "victim-machine", kind: "ssh", sshTarget: "victim@a.example.test" });
    const del = await call(scopedAdminToken, "DELETE", `/api/machines/${victim.id}`);
    expect(del.status).toBe(403);
    expect(srv.stores.getMachine(victim.id)).not.toBeNull();

    // Control: unscoped master admin can add and delete the machine.
    const created = await call(masterToken, "POST", "/api/machines", { name: "master-machine", kind: "ssh", sshTarget: "master@a.example.test" });
    expect(created.status).toBe(201);
    const createdId = srv.stores.listMachines().find((m) => m.name === "master-machine")!.id;
    expect((await call(masterToken, "DELETE", `/api/machines/${createdId}`)).status).toBe(200);
  });

  test("blocks scoped admin from secrets, Caido config and webhook test", async () => {
    expect((await call(scopedAdminToken, "GET", "/api/secrets")).status).toBe(403);

    const secretsRes = await call(scopedAdminToken, "PUT", "/api/secrets", {
      burpMcpUrl: "https://esc-burp.example.test",
      burpMcpToken: "fake-esc-burp-token-133",
      caidoUrl: "http://127.0.0.1:18080",
      webhookUrl: "https://esc-webhook.example.test",
    });
    expect(secretsRes.status).toBe(403);
    const secrets = loadSecrets(dir);
    expect(secrets.burpMcpUrl).not.toBe("https://esc-burp.example.test");
    expect(secrets.burpMcpToken).not.toBe("fake-esc-burp-token-133");
    expect(secrets.caidoUrl).not.toBe("http://127.0.0.1:18080");
    expect(secrets.webhookUrl).not.toBe("https://esc-webhook.example.test");

    const caidoRes = await call(scopedAdminToken, "PUT", "/api/caido/config", { url: "http://127.0.0.1:18081", token: "fake-esc-caido-token-133" });
    expect(caidoRes.status).toBe(403);
    expect(loadSecrets(dir).caidoUrl).not.toBe("http://127.0.0.1:18081");

    expect((await call(scopedAdminToken, "POST", "/api/notifications/test", {})).status).toBe(403);

    // Control: unscoped master admin can still read secrets metadata.
    expect((await call(masterToken, "GET", "/api/secrets")).status).toBe(200);
  });

  test("blocks scoped admin from Tailscale serve", async () => {
    const res = await call(scopedAdminToken, "POST", "/api/tailscale/serve", { enable: false });
    expect(res.status).toBe(403);
    expect(res.payload.error).toContain("install-wide");
  });

  test("blocks scoped admin from telemetry PUT (policy now enforced centrally)", async () => {
    const res = await call(scopedAdminToken, "PUT", "/api/settings/telemetry", { enabled: false });
    expect(res.status).toBe(403);
  });

  test("scoped operator still gets the admin-role 403 on install-wide endpoints", async () => {
    const secretsRes = await call(scopedOperatorToken, "GET", "/api/secrets");
    expect(secretsRes.status).toBe(403);
    expect(secretsRes.payload.error).toBe("Forbidden: admin role required");

    const mint = await call(scopedOperatorToken, "POST", "/api/access/tokens", { label: "esc-operator-mint", role: "operator", engagementId: engAId });
    expect(mint.status).toBe(403);
    expect(srv.stores.tokens.listAccessTokens().map((t) => t.label)).not.toContain("esc-operator-mint");
  });

  test("still allows scoped admin engagement-scoped work", async () => {
    // Listing engagements stays available and filtered to the pinned one.
    const listRes = await fetch(`${srv.url}/api/engagements`, { headers: { Authorization: `Bearer ${scopedAdminToken}` } });
    expect(listRes.status).toBe(200);
    const { engagements } = (await listRes.json()) as { engagements: Array<{ id: string }> };
    expect(engagements.map((e) => e.id)).toEqual([engAId]);

    // Machine listing (read) is not install-wide administration.
    expect((await call(scopedAdminToken, "GET", "/api/machines")).status).toBe(200);

    // Existing policy preserved: a scoped admin (unlike a scoped operator)
    // may create engagements. POST /api/engagements is engagement-specific,
    // not part of the install-wide guard.
    expect((await call(scopedAdminToken, "POST", "/api/engagements", { name: "Created by scoped admin" })).status).toBe(201);
    expect((await call(scopedOperatorToken, "POST", "/api/engagements", { name: "Created by scoped operator" })).status).toBe(403);
  });
});
