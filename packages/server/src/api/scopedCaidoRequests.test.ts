import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

// Regression tests for #202: Caido proxy history is install-wide and shared
// across engagements, so engagement-scoped tokens (of any role) and session
// tokens must get 403 without hitting the Caido server, while unscoped
// principals keep access (with viewer responses still redacted).
describe("Caido proxy history requires an unscoped principal (#202)", () => {
  let dir: string;
  let srv: RiftorServerHandle;
  let mockCaidoServer: ReturnType<typeof Bun.serve>;
  let caidoCallCount = 0;

  let engAId: string;
  let engBId: string;
  let scopedAdminToken: string;
  let scopedOperatorToken: string;
  let scopedViewerToken: string;
  let unscopedOperatorToken: string;
  let unscopedViewerToken: string;

  const masterToken = "caido-scope-202-master-token";
  const sessionToken = "fake-session-token-202";
  const bearerSecret = "fake-caido-secret-token";
  const querySecret = "fake-caido-list-token-202";

  // The real Caido sends captured bytes as base64.
  const blob = (text: string) => Buffer.from(text).toString("base64");
  const mockRequests = [
    {
      id: "req_a",
      method: "GET",
      host: "a.example.test",
      port: 443,
      path: "/account",
      query: `token=${querySecret}`,
      isTls: true,
      raw: blob(`GET /account?token=${querySecret} HTTP/1.1\r\nHost: a.example.test\r\nAuthorization: Bearer ${bearerSecret}\r\n\r\n`),
      createdAt: "2026-01-01T00:00:00.000Z",
      response: {
        statusCode: 200,
        length: 24,
        raw: blob("HTTP/1.1 200 OK\r\n\r\n{\"account\":\"A\"}"),
      },
    },
    {
      id: "req_b",
      method: "GET",
      host: "b.example.test",
      port: 443,
      path: "/private",
      query: `token=${querySecret}`,
      isTls: true,
      raw: blob(`GET /private?token=${querySecret} HTTP/1.1\r\nHost: b.example.test\r\nAuthorization: Bearer ${bearerSecret}\r\n\r\n`),
      createdAt: "2026-01-01T00:01:00.000Z",
      response: {
        statusCode: 200,
        length: 24,
        raw: blob("HTTP/1.1 200 OK\r\n\r\n{\"account\":\"B\"}"),
      },
    },
  ];

  beforeAll(async () => {
    mockCaidoServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        caidoCallCount += 1;
        const body = (await req.json().catch(() => ({}))) as {
          query?: string;
          variables?: { id?: string; first?: number };
        };
        const q = body.query ?? "";
        if (q.includes("ListRequests")) {
          return Response.json({
            data: {
              requests: {
                edges: mockRequests.map((node) => ({
                  node: {
                    id: node.id,
                    method: node.method,
                    host: node.host,
                    port: node.port,
                    path: node.path,
                    query: node.query,
                    isTls: node.isTls,
                    createdAt: node.createdAt,
                    response: {
                      statusCode: node.response.statusCode,
                      length: node.response.length,
                    },
                  },
                })),
              },
            },
          });
        }
        if (q.includes("GetRequest")) {
          const found = mockRequests.find((r) => r.id === body.variables?.id) ?? null;
          return Response.json({ data: { request: found } });
        }
        return Response.json({ data: { currentProject: { project: { id: "proj_1", name: "Mock" } } } });
      },
    });

    dir = mkdtempSync(join(tmpdir(), "riftor-caido-scope-202-test-"));
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: masterToken, telemetry: false });
    srv.caido.setConfig({ url: `http://127.0.0.1:${mockCaidoServer.port}`, token: "fake-caido-api-token" });

    const engA = srv.stores.createEngagement({
      name: "Caido Scope Engagement A",
      scope: { target: "https://a.example.test", inScope: ["a.example.test"], outOfScope: [], mode: "strict" },
    });
    const engB = srv.stores.createEngagement({
      name: "Caido Scope Engagement B",
      scope: { target: "https://b.example.test", inScope: ["b.example.test"], outOfScope: [], mode: "strict" },
    });
    engAId = engA.id;
    engBId = engB.id;

    scopedAdminToken = srv.stores.tokens.createAccessToken({ label: "Scoped admin", role: "admin", engagementId: engAId }).rawToken;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "Scoped operator", role: "operator", engagementId: engAId }).rawToken;
    scopedViewerToken = srv.stores.tokens.createAccessToken({ label: "Scoped viewer", role: "viewer", engagementId: engAId }).rawToken;
    unscopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "Unscoped operator", role: "operator" }).rawToken;
    unscopedViewerToken = srv.stores.tokens.createAccessToken({ label: "Unscoped viewer", role: "viewer" }).rawToken;

    const localMachineId = srv.stores.listMachines().find((m) => m.kind === "local")!.id;
    srv.stores.createSessionRecord({
      id: "ses_fake_202",
      engagementId: engAId,
      machineId: localMachineId,
      provider: "omp",
      role: "tester",
      title: "Synthetic session",
      workdir: dir,
    });
    (srv.sessionManager as unknown as { sessionTokens: Map<string, unknown> }).sessionTokens.set(sessionToken, {
      sessionId: "ses_fake_202",
      engagementId: engAId,
      machineId: localMachineId,
      persisted: false,
    });
  });

  afterAll(() => {
    srv?.stop();
    mockCaidoServer?.stop(true);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-JSON
    }
    return { status: res.status, text, payload };
  };

  test("engagement-scoped and session tokens get 403 without hitting Caido", async () => {
    const callsBefore = caidoCallCount;
    const evidenceABefore = srv.stores.listEvidence(engAId).length;
    const evidenceBBefore = srv.stores.listEvidence(engBId).length;
    for (const token of [scopedAdminToken, scopedOperatorToken, scopedViewerToken, sessionToken]) {
      const listRes = await call(token, "GET", "/api/caido/requests");
      expect({ endpoint: "list", status: listRes.status }).toEqual({ endpoint: "list", status: 403 });

      const detailRes = await call(token, "GET", "/api/caido/requests/req_b");
      expect({ endpoint: "detail", status: detailRes.status }).toEqual({ endpoint: "detail", status: 403 });

      const attachRes = await call(token, "POST", "/api/caido/requests/req_b/attach", { engagementId: engAId });
      expect({ endpoint: "attach", status: attachRes.status }).toEqual({ endpoint: "attach", status: 403 });
    }
    expect(caidoCallCount).toBe(callsBefore);
    expect(srv.stores.listEvidence(engAId)).toHaveLength(evidenceABefore);
    expect(srv.stores.listEvidence(engBId)).toHaveLength(evidenceBBefore);
  });

  test("unscoped master and operator tokens retain full Caido history access and attach", async () => {
    for (const token of [masterToken, unscopedOperatorToken]) {
      const listRes = await call(token, "GET", "/api/caido/requests");
      expect(listRes.status).toBe(200);
      expect(listRes.text).toContain("b.example.test");
      expect(listRes.text).toContain(querySecret);

      const detailRes = await call(token, "GET", "/api/caido/requests/req_b");
      expect(detailRes.status).toBe(200);
      expect(detailRes.text).toContain(bearerSecret);
    }

    const attachRes = await call(unscopedOperatorToken, "POST", "/api/caido/requests/req_b/attach", {
      engagementId: engAId,
      title: "Unscoped operator attach",
    });
    expect(attachRes.status).toBe(201);
  });

  test("unscoped viewer token can read redacted Caido traffic and cannot attach", async () => {
    const listRes = await call(unscopedViewerToken, "GET", "/api/caido/requests");
    expect(listRes.status).toBe(200);
    expect(listRes.text).not.toContain(querySecret);
    expect(listRes.text).toContain("[REDACTED_AUTH_TOKEN_1]");

    const detailRes = await call(unscopedViewerToken, "GET", "/api/caido/requests/req_b");
    expect(detailRes.status).toBe(200);
    expect(detailRes.text).not.toContain(bearerSecret);
    expect(detailRes.text).not.toContain(querySecret);
    expect(detailRes.text).toContain("[REDACTED_BEARER_1]");

    const attachRes = await call(unscopedViewerToken, "POST", "/api/caido/requests/req_b/attach", {
      engagementId: engAId,
    });
    expect(attachRes.status).toBe(403);
  });
});
