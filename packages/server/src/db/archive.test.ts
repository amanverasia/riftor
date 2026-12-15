import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engagement } from "@riftor/contracts";
import { openDatabase } from "./database.ts";
import { exportEngagementArchive, importEngagementArchive, verifyArchiveEvidenceChain, type EngagementArchive } from "./archive.ts";
import { seedSampleEngagement } from "./sampleEngagement.ts";
import { computeEvidenceSha256 } from "./evidenceChain.ts";
import { RiftorStores } from "./stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

describe("Engagement archive export and import", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let sampleEngagement: Engagement;
  let operatorToken: string;
  let scopedOperatorToken: string;
  let viewerToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-archive-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, host: "127.0.0.1", port: 0, authToken: "archive-admin-token" });

    const sample = seedSampleEngagement(srv.stores);
    sampleEngagement = sample.engagement;

    // Insert a legacy v1 row at the tail/start? Test mixed v1+v2 explicitly in a separate engagement too.
    srv.stores.addNote(sampleEngagement.id, "Archive transfer note", "Operator (Master)");
    const ses = srv.stores.createSessionRecord({
      engagementId: sampleEngagement.id,
      machineId: "mch_local",
      provider: "omp",
      role: "recon",
      title: "Archive Session",
      workdir: tmpDir,
    });
    srv.stores.appendSessionMessage({
      sessionId: ses.id,
      role: "assistant",
      kind: "text",
      content: "Recorded synthetic endpoint check.",
    });
    srv.stores.addOrchestrationEvent({
      engagementId: sampleEngagement.id,
      kind: "delegate",
      fromSessionId: ses.id,
      label: "Archive test delegation",
    });

    operatorToken = srv.stores.tokens.createAccessToken({ label: "Unscoped Op", role: "operator" }).rawToken;
    scopedOperatorToken = srv.stores.tokens.createAccessToken({
      label: "Scoped Op",
      role: "operator",
      engagementId: sampleEngagement.id,
    }).rawToken;
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Archive Viewer", role: "viewer" }).rawToken;
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("preserves mixed v1+v2 SHA-256 chain verbatim on cross-instance import", () => {
    const srcDir = mkdtempSync(join(tmpdir(), "riftor-archive-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "riftor-archive-dst-"));
    const srcStores = new RiftorStores(openDatabase(":memory:"), srcDir);
    const dstStores = new RiftorStores(openDatabase(":memory:"), dstDir);

    try {
      const eng = srcStores.createEngagement({
        name: "Mixed Chain Archive",
        scope: { target: "mixed.test", inScope: ["mixed.test"], outOfScope: [], mode: "strict" },
        budgetUsd: 25,
      });
      const f = srcStores.addFinding(eng.id, { title: "Mixed chain finding", severity: "high" }).finding;

      const v1Created = "2026-01-01T00:00:00.000Z";
      const v1Sha = computeEvidenceSha256("GENESIS", {
        id: "ev_v1row",
        engagementId: eng.id,
        findingId: f.id,
        kind: "http_exchange",
        title: "Legacy v1 receipt",
        rawRequest: "GET / HTTP/1.1",
        rawResponse: "200 OK",
        hashVersion: 1,
        createdAt: v1Created,
      });
      srcStores.db
        .query(
          `INSERT INTO evidence (id, engagement_id, finding_id, kind, title, raw_request, raw_response, sha256, prev_hash, created_at, hash_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .run("ev_v1row", eng.id, f.id, "http_exchange", "Legacy v1 receipt", "GET / HTTP/1.1", "200 OK", v1Sha, "GENESIS", v1Created);

      const v2Ev = srcStores.addEvidence(eng.id, {
        findingId: f.id,
        kind: "command_output",
        title: "Modern v2 receipt",
        rawResponse: "verified",
        source: "agent",
      });
      expect(srcStores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 2 });

      const archive = exportEngagementArchive(srcStores, eng.id);
      expect(archive.chainValid).toBe(true);
      expect(archive.evidence).toHaveLength(2);
      expect(verifyArchiveEvidenceChain(archive.evidence)).toEqual({ valid: true, count: 2 });

      const imported = importEngagementArchive(dstStores, archive);
      expect(imported.remapped).toBe(false);
      expect(imported.chainValid).toBe(true);
      expect(imported.engagement.id).toBe(eng.id);
      expect(imported.engagement.budgetUsd).toBe(25);
      expect(dstStores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 2 });
      const dstEv = dstStores.listEvidence(eng.id);
      expect(dstEv[0]!.sha256).toBe(v1Sha);
      expect(dstEv[1]!.sha256).toBe(v2Ev.sha256);
    } finally {
      srcStores.db.close();
      dstStores.db.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    }
  });

  test("same-instance re-import remaps IDs/slug cleanly and keeps original untouched", async () => {
    const exportRes = await fetch(`${srv.url}/api/engagements/${sampleEngagement.id}/archive`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(exportRes.status).toBe(200);
    const archive = (await exportRes.json()) as EngagementArchive;
    expect(archive.format).toBe("riftor.engagement.archive");
    expect(archive.chainValid).toBe(true);
    expect(archive.evidence).toHaveLength(5);

    const importRes = await fetch(`${srv.url}/api/engagements/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${operatorToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(archive),
    });
    expect(importRes.status).toBe(201);
    const imported = (await importRes.json()) as {
      engagement: Engagement;
      remapped: boolean;
      chainValid: boolean;
      importedCounts: Record<string, number>;
    };
    expect(imported.remapped).toBe(true);
    expect(imported.chainValid).toBe(true);
    expect(imported.engagement.id).not.toBe(sampleEngagement.id);
    expect(imported.engagement.slug).not.toBe(sampleEngagement.slug);
    expect(imported.importedCounts.findings).toBe(archive.findings.length);
    expect(imported.importedCounts.evidence).toBe(5);
    expect(imported.importedCounts.sessionMessages).toBe(archive.sessionMessages.length);

    expect(srv.stores.verifyEvidenceChain(sampleEngagement.id)).toEqual({ valid: true, count: 5 });
    expect(srv.stores.verifyEvidenceChain(imported.engagement.id)).toEqual({ valid: true, count: 5 });

    const newFindings = srv.stores.listFindings(imported.engagement.id);
    const newEvidenceIds = new Set(srv.stores.listEvidence(imported.engagement.id).map((e) => e.id));
    expect(newFindings.some((f) => f.evidenceIds.some((eid) => newEvidenceIds.has(eid)))).toBe(true);
  });

  test("rejects tampered archives and enforces RBAC on export and import", async () => {
    const archive = exportEngagementArchive(srv.stores, sampleEngagement.id);
    const tampered: EngagementArchive = {
      ...archive,
      evidence: archive.evidence.map((ev, i) => (i === 0 ? { ...ev, rawResponse: "TAMPERED" } : ev)),
    };

    const badImport = await fetch(`${srv.url}/api/engagements/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${operatorToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(tampered),
    });
    expect(badImport.status).toBe(400);
    expect((await badImport.json() as { error: string }).error).toContain("chain verification failed");

    const viewerExport = await fetch(`${srv.url}/api/engagements/${sampleEngagement.id}/archive`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerExport.status).toBe(403);

    const viewerImport = await fetch(`${srv.url}/api/engagements/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(archive),
    });
    expect(viewerImport.status).toBe(403);

    const scopedImport = await fetch(`${srv.url}/api/engagements/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${scopedOperatorToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(archive),
    });
    expect(scopedImport.status).toBe(403);
  });
});
