import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "@riftor/contracts";
import { inspectDatabase } from "../../../cli/src/doctor.ts";
import { migrateSchema, openDatabase } from "./database.ts";
import { findCandidateDuplicates } from "./findingDedup.ts";
import { seedSampleEngagement } from "./sampleEngagement.ts";
import { RiftorStores } from "./stores.ts";

function makeTempDb(): { dir: string; dbPath: string; db: Database; stores: RiftorStores; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "riftor-db-hardening-"));
  const dbPath = join(dir, "riftor.db");
  const db = openDatabase(dbPath);
  const stores = new RiftorStores(db, dir);
  return {
    dir,
    dbPath,
    db,
    stores,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function legacyDigest(fields: Array<string | number>): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function makeFindingFixture(idx: number, overrides: Partial<Finding> = {}): Finding {
  return {
    id: `fnd_${idx}`,
    engagementId: "eng_perf",
    number: idx,
    title: `Unique Finding ${idx}`,
    severity: "medium",
    confidence: "medium",
    status: "open",
    reviewState: "needs_review",
    description: "",
    steps: [],
    impact: "",
    references: [],
    tags: [],
    assetIds: [],
    evidenceIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("DB reliability & dedup hardening (#142-#146, #159)", () => {
  test("#142: secondary and unique indexes exist and query plans use them", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const indexRows = db
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexRows.map((r) => r.name));
      for (const expected of [
        "idx_activity_engagement_created",
        "idx_session_messages_session_seq",
        "idx_evidence_engagement",
        "idx_evidence_finding",
        "idx_findings_engagement_number",
        "idx_sessions_engagement_updated",
        "idx_approvals_engagement_created",
        "idx_approvals_status_created",
        "idx_assets_engagement_normalized",
        "idx_assets_engagement_created",
        "idx_notes_engagement_created",
        "idx_methodology_engagement",
        "idx_exploration_engagement",
        "idx_orchestration_engagement_created",
      ]) {
        expect(indexNames.has(expected)).toBe(true);
      }

      const planFor = (sql: string, ...params: string[]) =>
        (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(" ");

      expect(planFor("SELECT * FROM session_messages WHERE session_id = ? ORDER BY seq ASC", "s1")).toContain(
        "idx_session_messages_session_seq",
      );
      expect(planFor("SELECT * FROM evidence WHERE engagement_id = ?", "e1")).toContain("idx_evidence_engagement");
      expect(planFor("SELECT * FROM findings WHERE engagement_id = ? ORDER BY number ASC", "e1")).toContain(
        "idx_findings_engagement_number",
      );
      expect(planFor("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC", "pending")).toContain(
        "idx_approvals_status_created",
      );
      expect(planFor("SELECT id FROM assets WHERE engagement_id = ? AND normalized_value = ?", "e1", "a.test")).toContain(
        "idx_assets_engagement_normalized",
      );
    } finally {
      cleanup();
    }
  });

  test("#143: UNIQUE constraints, legacy duplicate repair, atomic numbering, and SQL duplicate probe", () => {
    const { db, stores, cleanup } = makeTempDb();
    try {
      const eng = stores.createEngagement({
        name: "Atomic Seq",
        scope: { target: "atomic.test", inScope: ["atomic.test"], outOfScope: [], mode: "strict" },
      });
      const ses = stores.createSessionRecord({
        engagementId: eng.id,
        machineId: "mch_local",
        provider: "omp",
        role: "recon",
        title: "Atomic session",
        workdir: "/tmp",
      });

      const m1 = stores.appendSessionMessage({ sessionId: ses.id, role: "user", kind: "text", content: "one" });
      const m2 = stores.appendSessionMessage({ sessionId: ses.id, role: "assistant", kind: "text", content: "two" });
      expect([m1.seq, m2.seq]).toEqual([1, 2]);
      expect(() =>
        db
          .query(
            "INSERT INTO session_messages (id, session_id, seq, role, kind, content, is_error, created_at) VALUES (?, ?, 1, 'user', 'text', 'dup', 0, ?)",
          )
          .run("msg_dup", ses.id, new Date().toISOString()),
      ).toThrow();

      const f1 = stores.addFinding(eng.id, {
        title: "SQL Injection in login",
        endpoint: "https://atomic.test/login",
      });
      expect(f1.finding.number).toBe(1);
      expect(f1.possibleDuplicates).toHaveLength(0);

      const f2 = stores.addFinding(eng.id, {
        title: "SQL injection bypass",
        endpoint: "https://atomic.test/login",
      });
      expect(f2.finding.number).toBe(2);
      expect(f2.possibleDuplicates.map((f) => f.id)).toEqual([f1.finding.id]);

      const f3 = stores.addFinding(eng.id, {
        title: "  sql injection in login  ",
        endpoint: "https://atomic.test/other",
      });
      expect(f3.finding.number).toBe(3);
      expect(f3.possibleDuplicates.map((f) => f.id)).toEqual([f1.finding.id]);

      expect(() =>
        db
          .query(
            "INSERT INTO findings (id, engagement_id, number, title, severity, created_at, updated_at) VALUES ('fnd_dup', ?, 1, 'dup', 'low', '2026-01-01', '2026-01-01')",
          )
          .run(eng.id),
      ).toThrow();

      // Simulate upgrading a legacy dirty database with duplicate seq/number pairs.
      db.exec("DROP INDEX idx_session_messages_session_seq; DROP INDEX idx_findings_engagement_number;");
      db.query(
        "INSERT INTO session_messages (id, session_id, seq, role, kind, content, is_error, created_at) VALUES ('msg_legacy_dup', ?, 2, 'user', 'text', 'dup', 0, '2026-01-01')",
      ).run(ses.id);
      db.query(
        "INSERT INTO findings (id, engagement_id, number, title, severity, created_at, updated_at) VALUES ('fnd_legacy_dup', ?, 2, 'Legacy dup', 'low', '2026-01-01', '2026-01-01')",
      ).run(eng.id);

      migrateSchema(db);
      const msgs = stores.listSessionMessages(ses.id);
      expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3]);
      const findings = stores.listFindings(eng.id);
      expect(findings.map((f) => f.number)).toEqual([1, 2, 3, 4]);
    } finally {
      cleanup();
    }
  });

  test("#144: evidence chain verification caches O(1), increments on append, avoids writes, and works read-only", () => {
    const { dir, dbPath, db, stores, cleanup } = makeTempDb();
    try {
      const eng = stores.createEngagement({
        name: "Cached Chain",
        scope: { target: "chain.test", inScope: ["chain.test"], outOfScope: [], mode: "strict" },
      });
      stores.addEvidence(eng.id, { kind: "http_exchange", title: "One", rawResponse: "one" });
      stores.addEvidence(eng.id, { kind: "http_exchange", title: "Two", rawResponse: "two" });

      expect(stores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 2 });

      // Appending uses incremental cache verification.
      const three = stores.addEvidence(eng.id, { kind: "http_exchange", title: "Three", rawResponse: "three" });
      expect(stores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 3 });

      // Cross-connection mutation must invalidate cache via PRAGMA data_version.
      const otherConn = openDatabase(dbPath);
      try {
        otherConn.query("UPDATE evidence SET title = 'tampered' WHERE id = ?").run(three.id);
      } finally {
        otherConn.close();
      }
      expect(stores.verifyEvidenceChain(eng.id)).toEqual({ valid: false, count: 3, brokenAtId: three.id });

      // Legacy engagement without anchor row can be verified read-only (no write on read).
      const engLegacy = stores.createEngagement({
        name: "Legacy ReadOnly",
        scope: { target: "ro.test", inScope: ["ro.test"], outOfScope: [], mode: "strict" },
      });
      const ts = "2026-01-01T00:00:00.000Z";
      const h1 = legacyDigest(["GENESIS", "ev_ro_1", engLegacy.id, "", "", "file", "RO", "", "", "", "", "", "", ts]);
      db.query(
        "INSERT INTO evidence (id, engagement_id, kind, title, sha256, prev_hash, created_at) VALUES ('ev_ro_1', ?, 'file', 'RO', ?, 'GENESIS', ?)",
      ).run(engLegacy.id, h1, ts);
      expect(stores.getEvidenceAnchor(engLegacy.id)).toBeNull();

      const roDb = new Database(dbPath, { readonly: true });
      try {
        const roStores = new RiftorStores(roDb, dir);
        expect(roStores.verifyEvidenceChain(engLegacy.id)).toEqual({ valid: true, count: 1 });
      } finally {
        roDb.close();
      }
      // Read-only verify never created an anchor.
      expect(stores.getEvidenceAnchor(engLegacy.id)).toBeNull();

      // Doctor succeeds on un-anchored legacy DB AND even when anchors table is absent.
      db.exec("DROP TABLE evidence_chain_anchors");
      db.query("DELETE FROM evidence WHERE id = ?").run(three.id);
      // Restore valid 2-row chain for eng and 1-row chain for engLegacy, then drop anchors table.
      const checks = inspectDatabase(dbPath, dir);
      const evCheck = checks.find((c) => c.id === "evidence");
      expect(evCheck?.level).toBe("pass");
    } finally {
      cleanup();
    }
  });

  test("#145: busy_timeout, synchronous=NORMAL, and 60s throttling of token last_used_at", () => {
    const { db, stores, cleanup } = makeTempDb();
    try {
      const timeoutRow = db.query("PRAGMA busy_timeout").get() as Record<string, unknown>;
      expect(Number(Object.values(timeoutRow)[0])).toBe(5000);
      const syncRow = db.query("PRAGMA synchronous").get() as Record<string, unknown>;
      expect(Number(Object.values(syncRow)[0])).toBe(1);

      const access = stores.tokens.createAccessToken({ label: "Viewer poll", role: "viewer" });
      expect(stores.tokens.verifyAccessToken(access.rawToken)?.tokenId).toBe(access.record.id);
      const firstAccessRow = db
        .query("SELECT last_used_at FROM access_tokens WHERE id = ?")
        .get(access.record.id) as { last_used_at: string | null };
      expect(firstAccessRow.last_used_at).toBeTruthy();

      const sentinel = "2026-01-01T00:00:00.000Z";
      db.query("UPDATE access_tokens SET last_used_at = ? WHERE id = ?").run(sentinel, access.record.id);
      expect(stores.tokens.verifyAccessToken(access.rawToken)?.tokenId).toBe(access.record.id);
      const secondAccessRow = db
        .query("SELECT last_used_at FROM access_tokens WHERE id = ?")
        .get(access.record.id) as { last_used_at: string | null };
      // Immediate second verification within 60s must not write to SQLite.
      expect(secondAccessRow.last_used_at).toBe(sentinel);

      const node = stores.tokens.createNodeToken({ label: "Node poll" });
      expect(stores.tokens.verifyNodeToken(node.rawToken)?.tokenId).toBe(node.record.id);
      db.query("UPDATE node_tokens SET last_used_at = ? WHERE id = ?").run(sentinel, node.record.id);
      expect(stores.tokens.verifyNodeToken(node.rawToken)?.tokenId).toBe(node.record.id);
      const secondNodeRow = db
        .query("SELECT last_used_at FROM node_tokens WHERE id = ?")
        .get(node.record.id) as { last_used_at: string | null };
      expect(secondNodeRow.last_used_at).toBe(sentinel);
    } finally {
      cleanup();
    }
  });

  test("#146: createEngagement, bulkAddAssets, and seedSampleEngagement roll back atomically on failure", () => {
    const { db, stores, cleanup } = makeTempDb();
    try {
      const okEng = stores.createEngagement({
        name: "Atomic Bulk",
        scope: { target: "bulk.test", inScope: ["bulk.test"], outOfScope: [], mode: "strict" },
      });
      const bulk = stores.bulkAddAssets(okEng.id, [
        { kind: "subdomain", value: "api.bulk.test", parentValue: "bulk.test" },
        { kind: "subdomain", value: "api.bulk.test", parentValue: "bulk.test" },
        { kind: "endpoint", value: "https://api.bulk.test/v1", parentValue: "api.bulk.test" },
      ]);
      expect(bulk.createdCount).toBe(2);
      expect(bulk.assets).toHaveLength(3);
      expect(bulk.assets[2]!.parentAssetId).toBe(bulk.assets[0]!.id);

      // Trigger failure midway through engagement creation leaves zero partial rows.
      db.exec(`
        CREATE TEMP TRIGGER abort_second_asset BEFORE INSERT ON main.assets
        WHEN NEW.normalized_value = 'fail.bulk.test'
        BEGIN
          SELECT RAISE(ABORT, 'injected asset failure');
        END;
      `);
      expect(() =>
        stores.createEngagement({
          name: "Should Rollback",
          scope: {
            target: "fail.bulk.test",
            inScope: ["ok.bulk.test", "fail.bulk.test"],
            outOfScope: [],
            mode: "strict",
          },
        }),
      ).toThrow(/injected asset failure/);
      expect(stores.listEngagements().map((e) => e.name)).toEqual(["Atomic Bulk"]);
      expect(stores.listAssets(okEng.id).some((a) => a.normalizedValue === "ok.bulk.test")).toBe(false);
      db.exec("DROP TRIGGER abort_second_asset;");

      // Trigger failure late in seedSampleEngagement rolls back the entire sample engagement.
      db.exec(`
        CREATE TEMP TRIGGER abort_sample_note BEFORE INSERT ON main.notes
        BEGIN
          SELECT RAISE(ABORT, 'injected sample failure');
        END;
      `);
      expect(() => seedSampleEngagement(stores)).toThrow(/injected sample failure/);
      expect(stores.listEngagements().map((e) => e.name)).toEqual(["Atomic Bulk"]);
    } finally {
      cleanup();
    }
  });

  test("#159: bucketed finding dedup handles endpoint/path/CWE/title duplicates accurately and fast at 1,000 findings", () => {
    const dupCases: Finding[] = [
      makeFindingFixture(1, {
        id: "f1",
        title: "IDOR exposes customer orders",
        endpoint: "https://app.example.test/api/v1/orders/101",
        cwe: "CWE-639",
        severity: "high",
      }),
      makeFindingFixture(2, {
        id: "f2",
        title: "Customer orders leaked via IDOR",
        endpoint: "/api/v1/orders/999",
        cwe: "639",
        severity: "medium",
      }),
      makeFindingFixture(3, {
        id: "f3",
        title: "Cross-site scripting in profile bio",
        endpoint: "https://a.example.test/a",
      }),
      makeFindingFixture(4, {
        id: "f4",
        title: "Cross-site scripting in profile bio",
        endpoint: "https://b.example.test/b",
      }),
      makeFindingFixture(5, {
        id: "f5",
        title: "Missing Content Security Policy header on login",
        endpoint: "https://auth.example.test/login",
      }),
      makeFindingFixture(6, {
        id: "f6",
        title: "Missing Content Security Policy header on signup",
        endpoint: "https://auth.example.test/signup",
      }),
    ];

    const groups = findCandidateDuplicates(dupCases);
    expect(groups).toHaveLength(3);
    expect(groups.some((g) => g.canonicalId === "f1" && g.candidates.some((c) => c.findingId === "f2"))).toBe(true);
    expect(groups.some((g) => g.canonicalId === "f3" && g.candidates.some((c) => c.findingId === "f4"))).toBe(true);
    expect(groups.some((g) => g.canonicalId === "f5" && g.candidates.some((c) => c.findingId === "f6"))).toBe(true);

    const large: Finding[] = Array.from({ length: 1_000 }, (_, i) =>
      makeFindingFixture(i + 1, {
        title: `Distinct alpha${i} beta${i} gamma${i}`,
        endpoint: `https://svc-${i}.example.test/v1/item-${i}`,
        cwe: `CWE-${100 + (i % 50)}`,
      }),
    );
    large[10] = makeFindingFixture(11, {
      id: "fnd_pair_a",
      title: "Bucketed SSRF fetch vulnerability",
      endpoint: "https://ssrf.example.test/proxy",
      cwe: "CWE-918",
      severity: "critical",
    });
    large[555] = makeFindingFixture(556, {
      id: "fnd_pair_b",
      title: "Bucketed SSRF fetch vulnerability",
      endpoint: "https://ssrf.example.test/proxy",
      cwe: "CWE-918",
      severity: "high",
    });

    const t0 = performance.now();
    const perfGroups = findCandidateDuplicates(large);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(500);
    expect(perfGroups).toHaveLength(1);
    expect(perfGroups[0]!.canonicalId).toBe("fnd_pair_a");
    expect(perfGroups[0]!.candidates.map((c) => c.findingId)).toEqual(["fnd_pair_b"]);
  });
});
