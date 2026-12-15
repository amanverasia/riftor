import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { Engagement } from "@riftor/contracts";
import { migrateSchema, openDatabase } from "./database.ts";
import { exportEngagementArchive, importEngagementArchive } from "./archive.ts";
import { RiftorStores } from "./stores.ts";

function fixture(): { db: Database; stores: RiftorStores; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "riftor-evidence-chain-"));
  const db = openDatabase(":memory:");
  return { db, stores: new RiftorStores(db, dir), dir };
}

function newEngagement(stores: RiftorStores, name = "Hash fixture"): Engagement {
  return stores.createEngagement({
    name,
    scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
  });
}

function digest(fields: Array<string | number>): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

test("verifies the legacy tuple and the exact versioned provenance tuple in one chain", () => {
  const { db, stores, dir } = fixture();
  try {
    const engagement = newEngagement(stores);
    const timestamp = "2026-01-01T00:00:00.000Z";
    const legacyHash = digest([
      "GENESIS", "ev_legacy", engagement.id, "", "", "file", "Legacy receipt",
      "", "", "", "", "", "", timestamp,
    ]);
    db.query(
      `INSERT INTO evidence (id, engagement_id, kind, title, sha256, prev_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("ev_legacy", engagement.id, "file", "Legacy receipt", legacyHash, "GENESIS", timestamp);

    const receipt = stores.addEvidence(engagement.id, {
      kind: "http_exchange", title: "Synthetic receipt", source: "agent",
      createdBySessionId: "session_fixture", machineId: "machine_fixture",
    });
    expect(receipt.hashVersion).toBe(2);
    expect(receipt.prevHash).toBe(legacyHash);
    expect(receipt.sha256).toBe(digest([
      legacyHash, receipt.id, engagement.id, "", "", receipt.kind, receipt.title,
      "", "", "", "", "", "", receipt.createdAt, 2, "session_fixture", "machine_fixture", "agent",
    ]));
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 2 });
    db.run("UPDATE evidence SET hash_version = 1 WHERE id = ?", ["ev_legacy"]);
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 2 });

    db.run("UPDATE evidence SET machine_id = ? WHERE id = ?", ["edited", receipt.id]);
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({
      valid: false, count: 2, brokenAtId: receipt.id,
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("anchored tip detects truncation of the newest receipt and whole-chain deletion", () => {
  const { db, stores, dir } = fixture();
  try {
    const engagement = newEngagement(stores);
    stores.addEvidence(engagement.id, { kind: "file", title: "First receipt" });
    const second = stores.addEvidence(engagement.id, { kind: "file", title: "Second receipt" });

    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 2 });
    expect(stores.getEvidenceAnchor(engagement.id)).toMatchObject({ tipHash: second.sha256, count: 2 });

    // Deleting only the newest receipt leaves a valid-looking chain...
    db.query("DELETE FROM evidence WHERE id = ?").run(second.id);
    const truncated = stores.verifyEvidenceChain(engagement.id);
    expect(truncated.valid).toBe(false);
    expect(truncated.count).toBe(1);

    // ...and appending after truncation does not heal the anchor.
    stores.addEvidence(engagement.id, { kind: "file", title: "Third receipt" });
    expect(stores.verifyEvidenceChain(engagement.id).valid).toBe(false);

    // Deleting the whole chain is detected too.
    db.query("DELETE FROM evidence WHERE engagement_id = ?").run(engagement.id);
    const wiped = stores.verifyEvidenceChain(engagement.id);
    expect(wiped.valid).toBe(false);
    expect(wiped.count).toBe(0);
    expect(stores.getEvidenceAnchor(engagement.id)?.count).toBe(3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstraps a missing anchor on first verify for legacy databases, then detects truncation", () => {
  const { db, stores, dir } = fixture();
  try {
    const engagement = newEngagement(stores);
    const ts1 = "2026-01-01T00:00:00.000Z";
    const h1 = digest(["GENESIS", "ev_legacy_1", engagement.id, "", "", "file", "Legacy one", "", "", "", "", "", "", ts1]);
    db.query(
      `INSERT INTO evidence (id, engagement_id, kind, title, sha256, prev_hash, created_at)
       VALUES (?, ?, 'file', 'Legacy one', ?, 'GENESIS', ?)`,
    ).run("ev_legacy_1", engagement.id, h1, ts1);
    const ts2 = "2026-01-01T00:01:00.000Z";
    const h2 = digest([h1, "ev_legacy_2", engagement.id, "", "", "file", "Legacy two", "", "", "", "", "", "", ts2]);
    db.query(
      `INSERT INTO evidence (id, engagement_id, kind, title, sha256, prev_hash, created_at)
       VALUES (?, ?, 'file', 'Legacy two', ?, ?, ?)`,
    ).run("ev_legacy_2", engagement.id, h2, h1, ts2);

    expect(stores.getEvidenceAnchor(engagement.id)).toBeNull();
    // Documented bootstrap: migration bootstraps anchors for existing receipts
    // without mutating on read paths. Truncation before this point cannot be
    // detected retroactively; everything after it is anchored.
    expect(migrateSchema(db)).toBeUndefined();
    expect(stores.getEvidenceAnchor(engagement.id)).toMatchObject({ tipHash: h2, count: 2 });
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 2 });
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 2 });

    db.query("DELETE FROM evidence WHERE id = 'ev_legacy_2'").run();
    expect(stores.verifyEvidenceChain(engagement.id).valid).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("documents that legacy v1 provenance fields are not authenticated by the v1 tuple", () => {
  const { db, stores, dir } = fixture();
  try {
    const engagement = newEngagement(stores);
    const timestamp = "2026-01-01T00:00:00.000Z";
    const legacyHash = digest([
      "GENESIS", "ev_legacy", engagement.id, "", "", "file", "Legacy receipt",
      "", "", "", "", "", "", timestamp,
    ]);
    db.query(
      `INSERT INTO evidence (id, engagement_id, kind, title, sha256, prev_hash, created_at)
       VALUES (?, ?, 'file', 'Legacy receipt', ?, 'GENESIS', ?)`,
    ).run("ev_legacy", engagement.id, legacyHash, timestamp);
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 1 });

    // hash_version is not part of the v1 tuple, so a v1/NULL row verifies
    // without hashing provenance. Attaching or editing it on legacy rows is a
    // documented limitation; new receipts are always v2 and cover it.
    db.run(
      `UPDATE evidence
       SET hash_version = 1, created_by_session_id = 'session_attached', machine_id = 'machine_attached', source = 'agent'
       WHERE id = 'ev_legacy'`,
    );
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 1 });

    // Fields that are part of the legacy tuple stay protected.
    db.run("UPDATE evidence SET title = 'edited' WHERE id = 'ev_legacy'");
    expect(stores.verifyEvidenceChain(engagement.id).valid).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive round-trip rebuilds the anchor and keeps truncation detectable", () => {
  const src = fixture();
  const dst = fixture();
  try {
    const engagement = newEngagement(src.stores, "Archive fixture");
    src.stores.addEvidence(engagement.id, {
      kind: "http_exchange", title: "One", rawResponse: "one", source: "agent",
    });
    src.stores.addEvidence(engagement.id, { kind: "command_output", title: "Two", rawResponse: "two" });

    const archive = exportEngagementArchive(src.stores, engagement.id);
    expect(archive.chainValid).toBe(true);

    const imported = importEngagementArchive(dst.stores, archive);
    expect(imported.remapped).toBe(false);
    expect(imported.chainValid).toBe(true);
    expect(dst.stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 2 });
    expect(dst.stores.getEvidenceAnchor(engagement.id)?.count).toBe(2);

    dst.db.query("DELETE FROM evidence WHERE engagement_id = ?").run(engagement.id);
    expect(dst.stores.verifyEvidenceChain(engagement.id).valid).toBe(false);
  } finally {
    src.db.close();
    dst.db.close();
    rmSync(src.dir, { recursive: true, force: true });
    rmSync(dst.dir, { recursive: true, force: true });
  }
});

test("migrateSchema re-runs are idempotent and preserve existing anchors", () => {
  const { db, stores, dir } = fixture();
  try {
    const engagement = newEngagement(stores);
    stores.addEvidence(engagement.id, { kind: "file", title: "Receipt" });
    const anchor = stores.getEvidenceAnchor(engagement.id);
    expect(anchor?.count).toBe(1);

    migrateSchema(db);
    migrateSchema(db);

    expect(stores.getEvidenceAnchor(engagement.id)).toEqual(anchor!);
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 1 });

    // Simulate a database created before the anchor table existed: re-running
    // the migration recreates it and bootstraps anchors for existing rows.
    db.exec("DROP TABLE evidence_chain_anchors");
    migrateSchema(db);
    expect(stores.getEvidenceAnchor(engagement.id)?.count).toBe(1);
    expect(stores.verifyEvidenceChain(engagement.id)).toEqual({ valid: true, count: 1 });
    expect(stores.getEvidenceAnchor(engagement.id)?.count).toBe(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
