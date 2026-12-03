import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSchema, openDatabase } from "./database.ts";
import { RiftorStores } from "./stores.ts";

test("verifies the legacy tuple and the exact versioned provenance tuple in one chain", () => {
  const directory = mkdtempSync(join(tmpdir(), "riftor-evidence-chain-"));
  const db = openDatabase(":memory:");
  try {
    migrateSchema(db);
    const stores = new RiftorStores(db, directory);
    const engagement = stores.createEngagement({
      name: "Hash fixture",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const timestamp = "2026-01-01T00:00:00.000Z";
    const digest = (fields: Array<string | number>) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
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
  }
});
