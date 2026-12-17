import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Evidence, Finding } from "@riftor/contracts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

describe("Expanded /mcp JSON-RPC server", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagementId: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-mcp-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, host: "127.0.0.1", port: 0, authToken: "mcp-admin-token" });
    const sample = seedSampleEngagement(srv.stores);
    engagementId = sample.engagement.id;
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function rpc(method: string, params?: Record<string, unknown>) {
    const res = await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
  }

  async function callTool(name: string, args: Record<string, unknown>) {
    const body = await rpc("tools/call", { name, arguments: args });
    const result = body.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text) as unknown;
  }

  test("lists all 12 tools and enforces needs_review on riftor_finding_add", async () => {
    const init = await rpc("initialize");
    expect((init.result as { serverInfo: { version: string } }).serverInfo.version).toBe("1.14.0");

    const listed = await rpc("tools/list");
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(tools).toHaveLength(13);
    expect(tools).toEqual(
      expect.arrayContaining([
        "riftor_list_engagements",
        "riftor_scope_check",
        "riftor_asset_bulk_add",
        "riftor_finding_add",
        "riftor_finding_list",
        "riftor_evidence_list",
        "riftor_evidence_get",
        "riftor_evidence_add",
        "riftor_sessions_list",
        "riftor_session_messages",
        "riftor_report_export",
        "riftor_list_machines",
        "riftor_delegate",
      ]),
    );

    const added = (await callTool("riftor_finding_add", {
      engagementId,
      title: "MCP Added Finding",
      severity: "high",
      endpoint: "/api/v1/users",
    })) as Finding;
    expect(added.reviewState).toBe("needs_review");

    const listedFindings = (await callTool("riftor_finding_list", {
      engagementId,
      reviewState: "needs_review",
      severity: "high",
    })) as Finding[];
    expect(listedFindings.some((f) => f.id === added.id)).toBe(true);
  });

  test("names an argument it can't use instead of saving it", async () => {
    async function refusal(name: string, args: Record<string, unknown>) {
      const { result } = await rpc("tools/call", { name, arguments: { engagementId, ...args } });
      const { isError, content } = result as { isError?: boolean; content: Array<{ text: string }> };
      expect(isError).toBe(true);
      return content[0]!.text;
    }
    const before = [srv.stores.listFindings(engagementId).length, srv.stores.listAssets(engagementId).length];
    expect(await refusal("riftor_finding_add", { title: "XSS", severity: "High" }))
      .toBe("severity must be one of: critical, high, medium, low, info");
    expect(await refusal("riftor_asset_bulk_add", { items: [{ kind: "host", value: "a.test" }] }))
      .toStartWith("items[0].kind must be one of: root_domain,");
    expect(await refusal("riftor_delegate", { role: "recon" })).toBe("task is required");
    expect([srv.stores.listFindings(engagementId).length, srv.stores.listAssets(engagementId).length]).toEqual(before);
  });

  test("adds and lists evidence with SHA-256 chain intact, reads sessions, and exports redacted reports", async () => {
    const addedEv = (await callTool("riftor_evidence_add", {
      engagementId,
      kind: "http_exchange",
      title: "MCP captured header",
      rawRequest: "GET /probe HTTP/1.1\r\nAuthorization: Bearer mcp-fake-secret-9999\r\n",
      rawResponse: "HTTP/1.1 200 OK",
    })) as Evidence;
    expect(addedEv.source).toBe("agent");
    expect(addedEv.sha256).toHaveLength(64);

    const evList = (await callTool("riftor_evidence_list", { engagementId })) as {
      chainValid: boolean;
      count: number;
      evidence: Evidence[];
    };
    expect(evList.chainValid).toBe(true);
    expect(evList.count).toBe(6);
    expect(evList.evidence.some((e) => e.id === addedEv.id)).toBe(true);
    // Captures can be huge, so only reading a receipt by ID returns them.
    expect(JSON.stringify([addedEv, evList])).not.toContain("mcp-fake-secret-9999");
    const receipt = (await callTool("riftor_evidence_get", { engagementId, evidenceId: addedEv.id })) as Evidence;
    expect(receipt.rawRequest).toContain("mcp-fake-secret-9999");
    expect(receipt.sha256).toBe(addedEv.sha256);

    const ses = srv.stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "recon",
      title: "MCP Session",
      workdir: tmpDir,
    });
    srv.stores.appendSessionMessage({ sessionId: ses.id, role: "user", kind: "text", content: "msg 1" });
    srv.stores.appendSessionMessage({ sessionId: ses.id, role: "assistant", kind: "text", content: "msg 2" });
    srv.stores.appendSessionMessage({ sessionId: ses.id, role: "assistant", kind: "text", content: "msg 3" });

    const sessions = (await callTool("riftor_sessions_list", { engagementId })) as Array<{ id: string }>;
    expect(sessions.some((s) => s.id === ses.id)).toBe(true);

    const msgs = (await callTool("riftor_session_messages", { sessionId: ses.id, limit: 2 })) as Array<{
      content: string;
    }>;
    expect(msgs.map((m) => m.content)).toEqual(["msg 2", "msg 3"]);
    const older = (await callTool("riftor_session_messages", { sessionId: ses.id, limit: 2, before: 2 })) as Array<{
      content: string;
    }>;
    expect(older.map((m) => m.content)).toEqual(["msg 1"]);

    const mdExport = (await callTool("riftor_report_export", {
      engagementId,
      format: "markdown",
    })) as { format: string; redacted: boolean; content: string; redactionSummary: { totalReplacements: number } };
    expect(mdExport.redacted).toBe(true);
    expect(mdExport.redactionSummary.totalReplacements).toBeGreaterThan(0);
    expect(mdExport.content).not.toContain("mcp-fake-secret-9999");
    expect(mdExport.content).not.toContain("rft_fake_bearer_token_1234567890");

    const pdfExport = (await callTool("riftor_report_export", {
      engagementId,
      format: "pdf",
    })) as { format: string; redacted: boolean; encoding: string; content: string };
    expect(pdfExport.encoding).toBe("base64");
    const pdfText = Buffer.from(pdfExport.content, "base64").toString("latin1");
    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText).not.toContain("mcp-fake-secret-9999");

    expect(srv.stores.verifyEvidenceChain(engagementId)).toEqual({ valid: true, count: 6 });
  });
});
