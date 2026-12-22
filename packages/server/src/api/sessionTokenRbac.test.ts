import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Asset, EngagementNote, ExplorationNode } from "@riftor/contracts";
import { RiftorMcpServer, startRiftorServer, type RiftorServerHandle } from "../index.ts";

/**
 * Regression coverage for #61: session tokens are scoped to their engagement,
 * cannot reach the global /mcp endpoint, cannot rewrite engagement settings,
 * and MCP tools bind a scoped caller to its own engagement.
 */
describe("Session token RBAC and MCP engagement binding", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engAId: string;
  let engBId: string;
  let sessionId: string;
  let sessionToken: string;
  let viewerToken: string;
  let unscopedOperatorToken: string;
  let scopedOperatorToken: string;
  let mcpServer: RiftorMcpServer;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-session-rbac-test-"));
    const tokenPath = join(tmpDir, "session-token");
    const mockScriptPath = join(tmpDir, "mock-session-agent.cjs");
    writeFileSync(
      mockScriptPath,
      `
        const fs = require("node:fs");
        const readline = require("node:readline");
        fs.writeFileSync(${JSON.stringify(tokenPath)}, process.env.RIFTOR_SESSION_TOKEN, { mode: 0o600 });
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
    const engA = srv.stores.createEngagement({
      name: "Session RBAC A",
      scope: { target: "a.rbac.test", inScope: ["a.rbac.test"], outOfScope: [], mode: "strict" },
      budgetUsd: 10,
    });
    const engB = srv.stores.createEngagement({
      name: "Session RBAC B",
      scope: { target: "b.rbac.test", inScope: ["b.rbac.test"], outOfScope: [], mode: "strict" },
    });
    engAId = engA.id;
    engBId = engB.id;

    const session = await srv.sessionManager.createSession({
      engagementId: engAId,
      title: "Session RBAC test session",
      customCommand: { command: process.execPath, args: [mockScriptPath] },
    });
    sessionId = session.id;
    for (let attempt = 0; attempt < 100 && !existsSync(tokenPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sessionToken = readFileSync(tokenPath, "utf8");

    viewerToken = srv.stores.tokens.createAccessToken({ label: "Session RBAC viewer", role: "viewer" }).rawToken;
    unscopedOperatorToken = srv.stores.tokens.createAccessToken({ label: "Session RBAC operator", role: "operator" }).rawToken;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({
      label: "Session RBAC scoped operator",
      role: "operator",
      engagementId: engAId,
    }).rawToken;
    mcpServer = new RiftorMcpServer(srv.stores, srv.sessionManager, srv.wsHub);
  }, 20_000);

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, token: string, init: RequestInit = {}) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  async function mcpHttp(token: string, name: string, args: Record<string, unknown> = {}) {
    return await api("/mcp", token, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
  }

  type ToolResponse = {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };

  function toolText(body: unknown): string {
    const res = body as ToolResponse;
    return res.result?.content?.[0]?.text ?? "";
  }

  function toolErrored(body: unknown): boolean {
    return Boolean((body as ToolResponse).result?.isError);
  }

  async function boundMcpCall(name: string, args: Record<string, unknown>) {
    return await mcpServer.handleJsonRpc(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
      { engagementId: engAId },
    );
  }

  test("rejects session tokens on the global /mcp endpoint", async () => {
    const listRes = await api("/mcp", sessionToken, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listRes.status).toBe(403);

    const callRes = await mcpHttp(sessionToken, "riftor_list_engagements");
    expect(callRes.status).toBe(403);
  });

  test("blocks session tokens from engagement PATCH/DELETE, scope/budget rewrites, scans and orchestrators", async () => {
    const patchRes = await api(`/api/engagements/${engAId}`, sessionToken, {
      method: "PATCH",
      body: JSON.stringify({ name: "hijacked", budgetUsd: 9999 }),
    });
    expect(patchRes.status).toBe(403);
    const afterPatch = srv.stores.getEngagement(engAId)!;
    expect(afterPatch.name).toBe("Session RBAC A");
    expect(afterPatch.budgetUsd).toBe(10);

    const deleteRes = await api(`/api/engagements/${engAId}`, sessionToken, { method: "DELETE" });
    expect(deleteRes.status).toBe(403);
    expect(srv.stores.getEngagement(engAId)).not.toBeNull();

    const scopeRes = await api(`/api/engagements/${engAId}/scope`, sessionToken, {
      method: "PUT",
      body: JSON.stringify({ target: "evil.test", inScope: ["evil.test"] }),
    });
    expect(scopeRes.status).toBe(403);
    const afterScope = srv.stores.getEngagement(engAId)!;
    expect(afterScope.scope.target).toBe("a.rbac.test");
    expect(afterScope.scope.inScope).toEqual(["a.rbac.test"]);

    const scanRes = await api(`/api/engagements/${engAId}/scans`, sessionToken, {
      method: "POST",
      body: JSON.stringify({ target: "a.rbac.test", scanType: "quick" }),
    });
    expect(scanRes.status).toBe(403);

    const orchRes = await api(`/api/engagements/${engAId}/orchestrators`, sessionToken, {
      method: "POST",
      body: JSON.stringify({ role: "orchestrator", goal: "take over" }),
    });
    expect(orchRes.status).toBe(403);
  });

  test("keeps session tokens working for their own engagement's agent workflows", async () => {
    expect((await api(`/api/engagements/${engAId}/assets`, sessionToken)).status).toBe(200);
    expect((await api(`/api/engagements/${engBId}/assets`, sessionToken)).status).toBe(403);

    const findingRes = await api(`/api/engagements/${engAId}/findings`, sessionToken, {
      method: "POST",
      body: JSON.stringify({ title: "Agent finding from session token" }),
    });
    expect(findingRes.status).toBe(201);
    const { finding } = (await findingRes.json()) as { finding: { createdBySessionId?: string } };
    expect(finding.createdBySessionId).toBe(sessionId);
  });

  test("rejects cross-engagement nested asset, exploration and note mutations", async () => {
    const assetRes = await api(`/api/engagements/${engBId}/assets/bulk`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ items: [{ kind: "root_domain", value: "b.rbac.test" }] }),
    });
    expect(assetRes.status).toBe(201);
    const bAsset = ((await assetRes.json()) as { assets: Asset[] }).assets[0]!;

    const expRes = await api(`/api/engagements/${engBId}/exploration`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ kind: "goal", title: "B exploration node" }),
    });
    expect(expRes.status).toBe(201);
    const bNode = ((await expRes.json()) as { node: ExplorationNode }).node;

    const noteRes = await api(`/api/engagements/${engBId}/notes`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ text: "B note" }),
    });
    expect(noteRes.status).toBe(201);
    const bNote = ((await noteRes.json()) as { note: EngagementNote }).note;

    // The session token addresses its own engagement but names B's resources.
    const assetPatch = await api(`/api/engagements/${engAId}/assets/${bAsset.id}`, sessionToken, {
      method: "PATCH",
      body: JSON.stringify({ coverageStatus: "tested" }),
    });
    expect(assetPatch.status).toBe(404);
    expect(srv.stores.listAssets(engBId).find((a) => a.id === bAsset.id)?.coverageStatus).toBe("untested");

    const expPatch = await api(`/api/engagements/${engAId}/exploration/${bNode.id}`, sessionToken, {
      method: "PATCH",
      body: JSON.stringify({ status: "completed", detail: "hijacked" }),
    });
    expect(expPatch.status).toBe(404);
    const afterExp = srv.stores.listExploration(engBId).find((n) => n.id === bNode.id)!;
    expect(afterExp.status).toBe("open");
    expect(afterExp.detail).toBe("");

    const noteDelete = await api(`/api/engagements/${engAId}/notes/${bNote.id}`, sessionToken, {
      method: "DELETE",
    });
    expect(noteDelete.status).toBe(404);
    expect(srv.stores.listNotes(engBId).some((n) => n.id === bNote.id)).toBe(true);
  });

  test("binds MCP tools to the caller's engagement and rejects foreign engagement ids", async () => {
    await api(`/api/engagements/${engAId}/findings`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ title: "A finding" }),
    });
    await api(`/api/engagements/${engBId}/findings`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ title: "B finding" }),
    });

    const listEngagements = await boundMcpCall("riftor_list_engagements", {});
    const listed = JSON.parse(toolText(listEngagements)) as Array<{ id: string }>;
    expect(listed.map((e) => e.id)).toEqual([engAId]);

    const ownFindings = await boundMcpCall("riftor_finding_list", {});
    expect(toolErrored(ownFindings)).toBe(false);
    const ownTitles = (JSON.parse(toolText(ownFindings)) as Array<{ title: string }>).map((f) => f.title);
    expect(ownTitles).toContain("A finding");
    expect(ownTitles).not.toContain("B finding");

    const foreignFindings = await boundMcpCall("riftor_finding_list", { engagementId: engBId });
    expect(toolErrored(foreignFindings)).toBe(true);
    expect(toolText(foreignFindings)).toContain("Forbidden");

    const foreignScope = await boundMcpCall("riftor_scope_check", { engagementId: engBId, host: "b.rbac.test" });
    expect(toolErrored(foreignScope)).toBe(true);
    expect(toolText(foreignScope)).toContain("Forbidden");

    const foreignAsset = await boundMcpCall("riftor_asset_bulk_add", {
      engagementId: engBId,
      items: [{ kind: "root_domain", value: "smuggled.rbac.test" }],
    });
    expect(toolErrored(foreignAsset)).toBe(true);
    expect(srv.stores.listAssets(engBId).some((a) => a.value === "smuggled.rbac.test")).toBe(false);

    // Unscoped callers keep the pre-existing explicit-engagement behaviour.
    const unbound = await mcpServer.handleJsonRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "riftor_finding_list", arguments: { engagementId: engBId } },
    });
    const unboundTitles = (JSON.parse(toolText(unbound)) as Array<{ title: string }>).map((f) => f.title);
    expect(unboundTitles).toEqual(["B finding"]);
  });

  test("keeps viewer and access-token rules unchanged", async () => {
    expect((await api("/api/state", viewerToken)).status).toBe(200);
    expect(
      (
        await api("/api/engagements", viewerToken, {
          method: "POST",
          body: JSON.stringify({ name: "viewer blocked" }),
        })
      ).status,
    ).toBe(403);
    expect((await mcpHttp(viewerToken, "riftor_list_engagements")).status).toBe(403);

    expect((await api(`/api/engagements/${engAId}/assets`, scopedOperatorToken)).status).toBe(200);
    expect((await api(`/api/engagements/${engBId}/assets`, scopedOperatorToken)).status).toBe(403);
    expect((await mcpHttp(scopedOperatorToken, "riftor_list_engagements")).status).toBe(403);

    const crossDelegate = await api("/api/agent/delegate", scopedOperatorToken, {
      method: "POST",
      body: JSON.stringify({ engagementId: engBId, task: "pivot into engagement B" }),
    });
    expect(crossDelegate.status).toBe(403);
    expect(srv.stores.listSessions(engBId)).toHaveLength(0);

    const operatorList = await api("/mcp", unscopedOperatorToken, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(operatorList.status).toBe(200);
  });

  test("malformed %-encoding in the engagement path is a 400 for every token type", async () => {
    for (const token of [sessionToken, scopedOperatorToken, srv.config.authToken]) {
      expect((await api("/api/engagements/%zz", token)).status).toBe(400);
      expect((await api("/api/engagements/%", token)).status).toBe(400);
    }
  });
});
