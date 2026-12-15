import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RiftorMcpServer, startRiftorServer, type RiftorServerHandle } from "../index.ts";

/** Regression coverage for #125: referenced IDs must belong to the request's engagement. */
describe("Cross-engagement ID trust", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engA: string;
  let engB: string;
  let sessionAToken: string;
  let sessionA: string;
  let sessionB: string;
  let findingB: string;
  let findingA: string;
  let assetB: string;
  let scopedOperatorToken: string;
  let mcpServer: RiftorMcpServer;
  const mockCommand = () => ({ command: process.execPath, args: [join(tmpDir, "mock.cjs")] });

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-cross-eng-test-"));
    const tokenPath = join(tmpDir, "session-token");
    writeFileSync(
      join(tmpDir, "mock.cjs"),
      `
        const fs = require("node:fs");
        const readline = require("node:readline");
        if (!fs.existsSync(${JSON.stringify(tokenPath)})) fs.writeFileSync(${JSON.stringify(tokenPath)}, process.env.RIFTOR_SESSION_TOKEN, { mode: 0o600 });
        process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.type === "get_state") {
            process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
          }
        });
      `,
      { mode: 0o600 },
    );
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const mk = (name: string, host: string) =>
      srv.stores.createEngagement({
        name,
        scope: { target: host, inScope: [host], outOfScope: [], mode: "strict" },
      });
    engA = mk("Cross A", "a.cross.test").id;
    engB = mk("Cross B", "b.cross.test").id;

    const sA = await srv.sessionManager.createSession({ engagementId: engA, customCommand: mockCommand() });
    sessionA = sA.id;
    for (let i = 0; i < 100 && !existsSync(tokenPath); i++) await new Promise((r) => setTimeout(r, 10));
    sessionAToken = readFileSync(tokenPath, "utf8");
    sessionB = (await srv.sessionManager.createSession({ engagementId: engB, customCommand: mockCommand() })).id;

    findingA = srv.stores.addFinding(engA, { title: "A finding", severity: "low" }).finding.id;
    findingB = srv.stores.addFinding(engB, { title: "B finding", severity: "high" }).finding.id;
    assetB = srv.stores.bulkAddAssets(engB, [{ kind: "root_domain", value: "b.cross.test" }]).assets[0]!.id;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "scoped", role: "operator", engagementId: engA }).rawToken;
    mcpServer = new RiftorMcpServer(srv.stores, srv.sessionManager, srv.wsHub);
  }, 20_000);

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const api = (path: string, token: string, body?: unknown) =>
    fetch(`${srv.url}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });

  test("evidence POST rejects foreign findingId/assetId and leaves the foreign finding untouched", async () => {
    const evidenceBefore = srv.stores.listEvidence(engA).length;
    const before = JSON.stringify(srv.stores.getFinding(findingB, engB));
    const res = await api(`/api/engagements/${engA}/evidence`, sessionAToken, {
      kind: "command_output",
      title: "x",
      findingId: findingB,
    });
    expect(res.status).toBe(404);
    const res2 = await api(`/api/engagements/${engA}/evidence`, sessionAToken, {
      kind: "command_output",
      title: "x",
      assetId: assetB,
    });
    expect(res2.status).toBe(404);
    expect(JSON.stringify(srv.stores.getFinding(findingB, engB))).toBe(before);
    expect(srv.stores.listEvidence(engA).length).toBe(evidenceBefore);

    const { finding } = srv.stores.addFinding(engA, {
      title: "Session A finding",
      severity: "low",
      createdBySessionId: sessionA,
      reviewState: "needs_review",
    });
    const ok = await api(`/api/engagements/${engA}/evidence`, sessionAToken, {
      kind: "command_output",
      title: "ok",
      findingId: finding.id,
    });
    expect(ok.status).toBe(201);
  });

  test("stores.addEvidence refuses foreign finding/asset ids", () => {
    expect(() =>
      srv.stores.addEvidence(engA, { kind: "command_output", title: "x", findingId: findingB }),
    ).toThrow();
    expect(() => srv.stores.addEvidence(engA, { kind: "command_output", title: "x", assetId: assetB })).toThrow();
    expect(srv.stores.getFinding(findingB, engB)!.evidenceIds).toEqual([]);
  });

  test("MCP riftor_evidence_add rejects a foreign findingId", async () => {
    const res = (await mcpServer.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "riftor_evidence_add", arguments: { title: "x", findingId: findingB } },
      },
      { engagementId: engA },
    )) as { result?: { isError?: boolean } };
    expect(res.result?.isError).toBe(true);
    expect(srv.stores.getFinding(findingB, engB)!.evidenceIds).toEqual([]);
  });

  test("Caido attach enforces engagement existence, scoping and finding ownership", async () => {
    (srv.caido as { getRequest: unknown }).getRequest = async () => ({
      id: "c1",
      method: "GET",
      host: "a.cross.test",
      port: 443,
      path: "/",
      isTls: true,
      rawRequest: "GET / HTTP/1.1",
      rawResponse: "HTTP/1.1 200 OK",
    });
    const url = "/api/caido/requests/c1/attach";
    expect((await api(url, srv.config.authToken, { engagementId: "eng_nope" })).status).toBe(404);
    expect((await api(url, scopedOperatorToken, { engagementId: engB })).status).toBe(403);
    expect((await api(url, sessionAToken, { engagementId: engB })).status).toBe(403);
    expect((await api(url, srv.config.authToken, { engagementId: engA, findingId: findingB })).status).toBe(404);
    expect(srv.stores.listEvidence(engB).length).toBe(0);
    // Scoped principals cannot access install-wide Caido proxy history (#202).
    expect((await api(url, scopedOperatorToken, { engagementId: engA, findingId: findingA })).status).toBe(403);
    expect((await api(url, srv.config.authToken, { engagementId: engA, findingId: findingA })).status).toBe(201);
  });

  test("session creation rejects missing or cross-engagement parentSessionId", async () => {
    const bad = await api("/api/sessions", srv.config.authToken, { engagementId: engA, parentSessionId: sessionB });
    expect(bad.status).toBe(400);
    const missing = await api("/api/sessions", srv.config.authToken, { engagementId: engA, parentSessionId: "ses_nope" });
    expect(missing.status).toBe(400);
    await expect(
      srv.sessionManager.createSession({ engagementId: engA, parentSessionId: sessionB, customCommand: mockCommand() }),
    ).rejects.toThrow();
    const del = await api("/api/agent/delegate", sessionAToken, { task: "t", parentSessionId: sessionB });
    // session token forces parent = own session, so this is legitimately same-engagement and must
    // not be rejected by the parent check. (The launch itself may fail where no omp binary exists.)
    expect(del.status).not.toBe(400);
    expect(del.status).not.toBe(403);
    const del2 = await api("/api/agent/delegate", srv.config.authToken, {
      engagementId: engA,
      task: "t",
      parentSessionId: sessionB,
    });
    expect(del2.status).toBe(400);
    expect(sessionA).toBeTruthy();
  });
});
