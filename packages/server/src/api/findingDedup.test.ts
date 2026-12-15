import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { migrateSchema, openDatabase } from "../db/database.ts";
import {
  findCandidateDuplicates,
  FindingMergeError,
  mergeDuplicateFinding,
  type DuplicateGroup,
} from "../db/findingDedup.ts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { RiftorStores } from "../db/stores.ts";

function makeFinding(overrides: Partial<Finding> & Pick<Finding, "id" | "number" | "title">): Finding {
  const ts = "2026-01-01T00:00:00.000Z";
  return {
    engagementId: "eng_fixture",
    severity: "medium",
    confidence: "medium",
    status: "open",
    description: "",
    steps: [],
    impact: "",
    references: [],
    tags: [],
    assetIds: [],
    evidenceIds: [],
    reviewState: "needs_review",
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

describe("findCandidateDuplicates scoring and grouping", () => {
  test("groups findings with normalized endpoint + title token overlap", () => {
    const f1 = makeFinding({
      id: "fnd_1",
      number: 1,
      title: "IDOR reading user order records",
      severity: "high",
      endpoint: "https://app.dedup.test/api/v1/orders/1001?expand=items#top",
      evidenceIds: ["ev_1"],
      reviewState: "approved",
    });
    const f2 = makeFinding({
      id: "fnd_2",
      number: 2,
      title: "Order records accessible via IDOR",
      severity: "medium",
      endpoint: "GET /api/v1/orders/2002/",
    });
    const groups = findCandidateDuplicates([f2, f1]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.canonicalId).toBe("fnd_1");
    expect(groups[0]!.candidates).toHaveLength(1);
    expect(groups[0]!.candidates[0]!.findingId).toBe("fnd_2");
    expect(groups[0]!.candidates[0]!.reasons).toContain("Same normalized endpoint");
  });

  test("groups findings with matching CWE and normalized UUID endpoint despite distinct titles", () => {
    const f1 = makeFinding({
      id: "fnd_uuid_1",
      number: 1,
      title: "SQL injection in profile filter",
      cwe: "cwe-89",
      endpoint: "https://api.dedup.test:443/v2/users/550e8400-e29b-41d4-a716-446655440000",
    });
    const f2 = makeFinding({
      id: "fnd_uuid_2",
      number: 2,
      title: "Database query tampering on account lookup",
      cwe: "CWE-89",
      endpoint: "http://api.dedup.test:80/v2/users/123e4567-e89b-12d3-a456-426614174000/",
    });
    const groups = findCandidateDuplicates([f1, f2]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.candidates[0]!.reasons.some((r) => r.includes("Same CWE (CWE-89) and normalized endpoint"))).toBe(true);
  });

  test("groups findings with high title similarity across different endpoints", () => {
    const f1 = makeFinding({
      id: "fnd_t1",
      number: 1,
      title: "Missing Content-Security-Policy header on portal",
      endpoint: "https://portal.dedup.test/login",
      severity: "medium",
    });
    const f2 = makeFinding({
      id: "fnd_t2",
      number: 2,
      title: "Missing Content-Security-Policy header on dashboard",
      endpoint: "https://admin.dedup.test/dashboard",
      severity: "low",
    });
    const groups = findCandidateDuplicates([f1, f2]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.canonicalId).toBe("fnd_t1");
    expect(groups[0]!.candidates[0]!.findingId).toBe("fnd_t2");
  });

  test("skips duplicate and rejected findings, ignores unrelated/conflicting-CWE findings, and picks deterministic canonical", () => {
    const dup = makeFinding({
      id: "fnd_dup",
      number: 1,
      title: "Reflected XSS in search",
      status: "duplicate",
      reviewState: "needs_review",
      endpoint: "https://app.dedup.test/search",
    });
    const rejected = makeFinding({
      id: "fnd_rej",
      number: 2,
      title: "Reflected XSS in search",
      status: "open",
      reviewState: "rejected",
      endpoint: "https://app.dedup.test/search",
    });
    const needsReviewHigh = makeFinding({
      id: "fnd_a",
      number: 3,
      title: "Reflected XSS in search",
      severity: "high",
      cwe: "CWE-79",
      endpoint: "https://app.dedup.test/search",
      reviewState: "needs_review",
    });
    const approvedMedium = makeFinding({
      id: "fnd_b",
      number: 4,
      title: "Reflected XSS in search",
      severity: "medium",
      cwe: "CWE-79",
      endpoint: "https://app.dedup.test/search",
      reviewState: "approved",
      evidenceIds: ["ev_a", "ev_b"],
    });
    const differentCweSameEp = makeFinding({
      id: "fnd_c",
      number: 5,
      title: "CSRF on search form",
      severity: "medium",
      cwe: "CWE-352",
      endpoint: "https://app.dedup.test/search",
    });

    const groups = findCandidateDuplicates([dup, rejected, needsReviewHigh, approvedMedium, differentCweSameEp]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.canonicalId).toBe("fnd_b");
    expect(groups[0]!.candidates.map((c) => c.findingId)).toEqual(["fnd_a"]);
  });

  test("produces no false-positive duplicate groups on seeded sample engagement", () => {
    const dir = mkdtempSync(join(tmpdir(), "riftor-sample-dedup-"));
    const db = openDatabase(":memory:");
    try {
      migrateSchema(db);
      const stores = new RiftorStores(db, dir);
      const sample = seedSampleEngagement(stores);
      expect(findCandidateDuplicates(sample.findings)).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mergeDuplicateFinding transaction & v1+v2 evidence chain integrity", () => {
  test("merges receipts and metadata transactionally without mutating stored v1+v2 evidence rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "riftor-merge-chain-"));
    const db = openDatabase(":memory:");
    try {
      migrateSchema(db);
      const stores = new RiftorStores(db, dir);
      const eng = stores.createEngagement({
        name: "Merge Chain Fixture",
        scope: { target: "merge.test", inScope: ["merge.test"], outOfScope: [], mode: "strict" },
      });

      const canonical = stores.addFinding(eng.id, {
        title: "Broken object level authorization in orders API",
        severity: "high",
        cwe: "CWE-639",
        endpoint: "https://api.merge.test/v1/orders/101",
        assetIds: ["ast_1"],
        tags: ["idor", "api"],
        references: ["https://owasp.org/API-Security/"],
        reviewState: "approved",
        reviewedBy: "Lead Operator",
        reviewedAt: "2026-01-01T00:00:00.000Z",
      }).finding;

      const duplicate = stores.addFinding(eng.id, {
        title: "Order endpoint allows cross-account read",
        severity: "medium",
        cwe: "CWE-639",
        endpoint: "https://api.merge.test/v1/orders/202",
        assetIds: ["ast_1", "ast_2"],
        tags: ["api", "authorization"],
        references: ["https://owasp.org/API-Security/", "https://cwe.mitre.org/data/definitions/639.html"],
        reviewState: "needs_review",
      }).finding;

      const digest = (fields: Array<string | number>) =>
        createHash("sha256").update(JSON.stringify(fields)).digest("hex");

      // Legacy v1 row with hash_version = NULL linked to duplicate via finding_id
      const ts1 = "2026-01-01T00:00:00.000Z";
      const v1NullHash = digest([
        "GENESIS", "ev_v1_null", eng.id, duplicate.id, "", "file", "Legacy v1 null receipt",
        "", "", "", "", "", "", ts1,
      ]);
      db.query(
        `INSERT INTO evidence (id, engagement_id, finding_id, kind, title, sha256, prev_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("ev_v1_null", eng.id, duplicate.id, "file", "Legacy v1 null receipt", v1NullHash, "GENESIS", ts1);

      // Legacy v1 row with explicit hash_version = 1 linked to duplicate via finding_id
      const ts2 = "2026-01-01T00:01:00.000Z";
      const v1ExplicitHash = digest([
        v1NullHash, "ev_v1_one", eng.id, duplicate.id, "", "command_output", "Legacy v1 explicit receipt",
        "", "", "", "", "", "", ts2,
      ]);
      db.query(
        `INSERT INTO evidence (id, engagement_id, finding_id, kind, title, sha256, prev_hash, created_at, hash_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("ev_v1_one", eng.id, duplicate.id, "command_output", "Legacy v1 explicit receipt", v1ExplicitHash, v1NullHash, ts2, 1);

      // Modern v2 rows on canonical and duplicate
      const v2Canonical = stores.addEvidence(eng.id, {
        findingId: canonical.id,
        kind: "http_exchange",
        title: "Canonical v2 capture",
        source: "http",
        rawRequest: "GET /v1/orders/101 HTTP/1.1",
      });
      const v2Duplicate = stores.addEvidence(eng.id, {
        findingId: duplicate.id,
        kind: "caido_request",
        title: "Duplicate v2 capture",
        source: "caido",
        caidoRequestId: "caido-202",
      });

      const rawEvidenceBefore = db
        .query("SELECT * FROM evidence WHERE engagement_id = ? ORDER BY rowid ASC")
        .all(eng.id);

      expect(stores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 4 });

      // Validation errors must throw FindingMergeError without mutating anything
      expect(() => mergeDuplicateFinding(stores, eng.id, canonical.id, canonical.id, "Alice")).toThrow(
        FindingMergeError,
      );
      expect(() => mergeDuplicateFinding(stores, eng.id, canonical.id, "fnd_missing", "Alice")).toThrow(
        FindingMergeError,
      );

      const merged = mergeDuplicateFinding(stores, eng.id, canonical.id, duplicate.id, "Alice Operator");

      expect(merged.canonical.evidenceIds).toEqual([
        v2Canonical.id,
        v2Duplicate.id,
        "ev_v1_null",
        "ev_v1_one",
      ]);
      expect(merged.canonical.assetIds).toEqual(["ast_1", "ast_2"]);
      expect(merged.canonical.tags).toEqual(["idor", "api", "authorization"]);
      expect(merged.canonical.references).toEqual([
        "https://owasp.org/API-Security/",
        "https://cwe.mitre.org/data/definitions/639.html",
      ]);
      expect(merged.canonical.reviewState).toBe("approved");

      expect(merged.duplicate.status).toBe("duplicate");
      expect(merged.duplicate.reviewState).toBe("rejected");
      expect(merged.duplicate.reviewedBy).toBe("Alice Operator");
      expect(Date.parse(merged.duplicate.reviewedAt!)).toBeGreaterThan(0);
      expect(merged.duplicate.reviewRationale).toBe(`Merged into #${canonical.number} (${canonical.title})`);

      const rawEvidenceAfter = db
        .query("SELECT * FROM evidence WHERE engagement_id = ? ORDER BY rowid ASC")
        .all(eng.id);
      expect(rawEvidenceAfter).toEqual(rawEvidenceBefore);
      expect(stores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 4 });
      expect(findCandidateDuplicates(stores.listFindings(eng.id))).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Finding deduplication & merge REST API", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagementId: string;
  let otherEngagementId: string;
  let sessionToken: string;
  let operatorToken: string;
  let viewerToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-dedup-api-test-"));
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
    engagementId = srv.stores.createEngagement({
      name: "Dedup API Test",
      workdir: tmpDir,
      scope: { target: "dedup.test", inScope: ["dedup.test"], outOfScope: [], mode: "strict" },
    }).id;
    otherEngagementId = srv.stores.createEngagement({
      name: "Other Engagement",
      workdir: tmpDir,
      scope: { target: "other.test", inScope: ["other.test"], outOfScope: [], mode: "strict" },
    }).id;

    await srv.sessionManager.createSession({
      engagementId,
      title: "Dedup session",
      customCommand: { command: process.env.NODE || "node", args: [mockScriptPath] },
    });
    for (let attempt = 0; attempt < 100 && !existsSync(tokenPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sessionToken = readFileSync(tokenPath, "utf8");
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Dedup Operator", role: "operator" }).rawToken;
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Dedup Viewer", role: "viewer" }).rawToken;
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

  test("serves duplicate groups to all roles, blocks viewer/session merge with 403, merges with WS broadcasts, and keeps evidence & reports intact", async () => {
    const f1Res = await api(`/api/engagements/${engagementId}/findings`, operatorToken, {
      method: "POST",
      body: JSON.stringify({
        title: "SSRF in webhook preview endpoint",
        severity: "high",
        cwe: "CWE-918",
        endpoint: "https://app.dedup.test/api/webhooks/preview?url=http://127.0.0.1",
        tags: ["ssrf"],
        references: ["https://cwe.mitre.org/data/definitions/918.html"],
      }),
    });
    expect(f1Res.status).toBe(201);
    const canonical = ((await f1Res.json()) as { finding: Finding }).finding;

    const f2Res = await api(`/api/engagements/${engagementId}/findings`, sessionToken, {
      method: "POST",
      body: JSON.stringify({
        title: "Webhook preview SSRF allows internal fetch",
        severity: "medium",
        cwe: "CWE-918",
        endpoint: "POST /api/webhooks/preview/",
        tags: ["ssrf", "network"],
        references: ["https://owasp.org/Top10/A10_2021-Server-Side_Request_Forgery_%28SSRF%29/"],
      }),
    });
    expect(f2Res.status).toBe(201);
    const duplicate = ((await f2Res.json()) as { finding: Finding }).finding;

    const otherFindingRes = await api(`/api/engagements/${otherEngagementId}/findings`, operatorToken, {
      method: "POST",
      body: JSON.stringify({ title: "Cross-engagement finding" }),
    });
    const otherFinding = ((await otherFindingRes.json()) as { finding: Finding }).finding;

    const ev1Res = await api(`/api/engagements/${engagementId}/evidence`, operatorToken, {
      method: "POST",
      body: JSON.stringify({
        findingId: canonical.id,
        kind: "http_exchange",
        title: "Canonical SSRF receipt",
        rawRequest: "POST /api/webhooks/preview HTTP/1.1",
      }),
    });
    expect(ev1Res.status).toBe(201);
    const ev1 = ((await ev1Res.json()) as { evidence: { id: string } }).evidence;

    const ev2Res = await api(`/api/engagements/${engagementId}/evidence`, sessionToken, {
      method: "POST",
      body: JSON.stringify({
        findingId: duplicate.id,
        kind: "command_output",
        title: "Duplicate SSRF agent receipt",
        content: "synthetic-ssrf-response-body",
      }),
    });
    expect(ev2Res.status).toBe(201);
    const ev2 = ((await ev2Res.json()) as { evidence: { id: string } }).evidence;

    // GET /findings/duplicates is readable by viewer, session, operator, and admin
    for (const token of [viewerToken, sessionToken, operatorToken, srv.config.authToken]) {
      const dupRes = await api(`/api/engagements/${engagementId}/findings/duplicates`, token);
      expect(dupRes.status).toBe(200);
      const { groups } = (await dupRes.json()) as { groups: DuplicateGroup[] };
      expect(groups).toHaveLength(1);
      expect(groups[0]!.canonicalId).toBe(canonical.id);
      expect(groups[0]!.candidates.map((c) => c.findingId)).toEqual([duplicate.id]);
    }

    // Viewer and session tokens receive 403 on merge
    const viewerMerge = await api(`/api/engagements/${engagementId}/findings/${canonical.id}/merge`, viewerToken, {
      method: "POST",
      body: JSON.stringify({ duplicateId: duplicate.id }),
    });
    expect(viewerMerge.status).toBe(403);

    const sessionMerge = await api(`/api/engagements/${engagementId}/findings/${canonical.id}/merge`, sessionToken, {
      method: "POST",
      body: JSON.stringify({ duplicateId: duplicate.id }),
    });
    expect(sessionMerge.status).toBe(403);

    // Bad input and cross-engagement validation
    const missingBody = await api(`/api/engagements/${engagementId}/findings/${canonical.id}/merge`, operatorToken, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(missingBody.status).toBe(400);

    const selfMerge = await api(`/api/engagements/${engagementId}/findings/${canonical.id}/merge`, operatorToken, {
      method: "POST",
      body: JSON.stringify({ duplicateId: canonical.id }),
    });
    expect(selfMerge.status).toBe(400);

    const crossEngMerge = await api(`/api/engagements/${engagementId}/findings/${canonical.id}/merge`, operatorToken, {
      method: "POST",
      body: JSON.stringify({ duplicateId: otherFinding.id }),
    });
    expect(crossEngMerge.status).toBe(404);

    // Subscribe to WebSocket to assert both finding.upserted events fire on merge
    const ws = new WebSocket(`${srv.url.replace("http://", "ws://")}/ws?token=${srv.config.authToken}`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (event) => reject(event);
    });
    const received = new Map<string, Finding>();
    const waitForBoth = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for merged finding broadcasts")), 2_000);
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data)) as { type: string; finding?: Finding };
        if (msg.type === "finding.upserted" && msg.finding) {
          if (msg.finding.id === canonical.id || msg.finding.id === duplicate.id) {
            received.set(msg.finding.id, msg.finding);
            if (received.size === 2) {
              clearTimeout(timeout);
              resolve();
            }
          }
        }
      };
    });

    const mergeRes = await api(`/api/engagements/${engagementId}/findings/${canonical.id}/merge`, operatorToken, {
      method: "POST",
      body: JSON.stringify({ duplicateId: duplicate.id }),
    });
    expect(mergeRes.status).toBe(200);
    const mergedPayload = (await mergeRes.json()) as { canonical: Finding; duplicate: Finding };

    expect(mergedPayload.canonical.evidenceIds).toEqual([ev1.id, ev2.id]);
    expect(mergedPayload.canonical.tags).toEqual(["ssrf", "network"]);
    expect(mergedPayload.duplicate.status).toBe("duplicate");
    expect(mergedPayload.duplicate.reviewState).toBe("rejected");
    expect(mergedPayload.duplicate.reviewedBy).toBe("Dedup Operator");
    expect(mergedPayload.duplicate.reviewRationale).toBe(`Merged into #${canonical.number} (${canonical.title})`);

    await waitForBoth;
    ws.close();
    expect(received.get(canonical.id)?.evidenceIds).toEqual([ev1.id, ev2.id]);
    expect(received.get(duplicate.id)?.status).toBe("duplicate");

    // Evidence chain stays valid and duplicate groups are cleared
    const evCheckRes = await api(`/api/engagements/${engagementId}/evidence`, viewerToken);
    expect(evCheckRes.status).toBe(200);
    const evCheck = (await evCheckRes.json()) as { chainValid: boolean; evidence: unknown[] };
    expect(evCheck.chainValid).toBe(true);
    expect(evCheck.evidence).toHaveLength(2);

    const postMergeDupRes = await api(`/api/engagements/${engagementId}/findings/duplicates`, operatorToken);
    expect(postMergeDupRes.status).toBe(200);
    expect(((await postMergeDupRes.json()) as { groups: DuplicateGroup[] }).groups).toEqual([]);

    // JSON report keeps canonical finding with both receipts while omitting rejected duplicate
    const reportRes = await api(`/api/engagements/${engagementId}/report?format=json`, operatorToken);
    expect(reportRes.status).toBe(200);
    const reportWrapper = (await reportRes.json()) as { content: string };
    const report = JSON.parse(reportWrapper.content) as {
      findings: Array<Finding & { receiptCitations: Array<{ id: string }> }>;
      evidence: Array<{ id: string }>;
      chainValid: boolean;
    };
    expect(report.chainValid).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.id).toBe(canonical.id);
    expect(report.findings[0]!.receiptCitations.map((r) => r.id)).toEqual([ev1.id, ev2.id]);
    expect(report.evidence.map((e) => e.id)).toEqual([ev1.id, ev2.id]);
  });
});
