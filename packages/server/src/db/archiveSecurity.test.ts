import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@riftor/contracts";
import { openDatabase } from "./database.ts";
import {
  exportEngagementArchive,
  importEngagementArchive,
  verifyArchiveEvidenceChain,
  type EngagementArchive,
} from "./archive.ts";
import { computeEvidenceSha256 } from "./evidenceChain.ts";
import { RiftorStores } from "./stores.ts";

const TS = "2026-01-01T00:00:00.000Z";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "riftor-archive-security-"));
  const db = openDatabase(":memory:");
  const stores = new RiftorStores(db, dir);
  return {
    dir,
    db,
    stores,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function baseArchive(): EngagementArchive {
  return {
    format: "riftor.engagement.archive",
    version: 1,
    exportedAt: TS,
    chainValid: true,
    engagement: {
      id: "eng_abcd1234",
      name: "Fixture Eng",
      slug: "fixture-eng",
      workdir: "/tmp/attacker/engagement-workdir",
      scope: { target: "fixture.test", inScope: ["fixture.test"], outOfScope: [], mode: "strict" },
      noiseProfile: "balanced",
      status: "active",
      createdAt: TS,
      updatedAt: TS,
    },
    assets: [],
    exploration: [],
    findings: [],
    evidence: [],
    methodology: [],
    notes: [],
    sessions: [
      {
        id: "ses_abcd1234",
        engagementId: "eng_abcd1234",
        machineId: "mch_local",
        provider: "omp",
        role: "recon",
        title: "Fixture session",
        workdir: "/etc/evil-workdir",
        sessionDir: "/etc/evil-session-dir",
        status: "stopped",
        costUsd: 0,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    sessionMessages: [
      {
        id: "msg_abcd1234",
        sessionId: "ses_abcd1234",
        seq: 1,
        role: "assistant",
        kind: "text",
        content: "hello",
        isError: false,
        createdAt: TS,
      },
    ],
    orchestrationEvents: [],
    activityEvents: [],
  };
}

describe("archive import security (#136)", () => {
  test("never trusts archived session workdir/sessionDir or engagement workdir", () => {
    const dst = fixture();
    try {
      const imported = importEngagementArchive(dst.stores, baseArchive());
      expect(imported.remapped).toBe(false);
      expect(imported.engagement.workdir).toBe(join(dst.dir, "engagements", "fixture-eng"));

      const session = dst.stores.getSession("ses_abcd1234")!;
      expect(session).not.toBeNull();
      expect(session.workdir).toBe(imported.engagement.workdir);
      expect(session.sessionDir).toBe(join(dst.dir, "sessions", "ses_abcd1234"));
      expect(session.sessionDir!.startsWith(dst.dir)).toBe(true);
    } finally {
      dst.cleanup();
    }
  });

  test("forces a remap when engagement/session ids are unsafe path segments", () => {
    const dst = fixture();
    try {
      const archive = baseArchive();
      archive.engagement.id = "../evil-eng";
      archive.sessions[0]!.id = "../../evil-ses";
      archive.sessions[0]!.engagementId = "../evil-eng";
      archive.sessionMessages[0]!.sessionId = "../../evil-ses";
      archive.sessionMessages[0]!.id = "msg_../../evil";

      const imported = importEngagementArchive(dst.stores, archive);
      expect(imported.remapped).toBe(true);
      expect(imported.engagement.id).toMatch(SAFE_ID);
      expect(imported.engagement.id).not.toBe("../evil-eng");
      expect(imported.engagement.workdir.startsWith(dst.dir)).toBe(true);
      expect(dst.stores.getEngagement("../evil-eng")).toBeNull();

      const sessions = dst.stores.listSessions(imported.engagement.id);
      expect(sessions).toHaveLength(1);
      const session = sessions[0]!;
      expect(session.id).toMatch(SAFE_ID);
      expect(session.id).not.toBe("../../evil-ses");
      expect(session.workdir).toBe(imported.engagement.workdir);
      expect(session.sessionDir).toBe(join(dst.dir, "sessions", session.id));
      expect(dst.stores.listSessionMessages(session.id)).toHaveLength(1);
    } finally {
      dst.cleanup();
    }
  });

  test("throws on a message of an unknown session when remapping and rolls back", () => {
    const dst = fixture();
    try {
      importEngagementArchive(dst.stores, baseArchive());
      expect(dst.stores.listEngagements()).toHaveLength(1);

      const archive = baseArchive();
      archive.sessionMessages[0]!.sessionId = "ses_missing1";

      expect(() => importEngagementArchive(dst.stores, archive)).toThrow(/message of unknown session "ses_missing1"/);
      // Nothing from the failed remapped import survived: no new engagement,
      // and the original engagement/session are untouched.
      expect(dst.stores.listEngagements()).toHaveLength(1);
      expect(dst.stores.listSessions("eng_abcd1234")).toHaveLength(1);
    } finally {
      dst.cleanup();
    }
  });

  test("throws on unknown kinds of activity targets, and drops approval targets not in the archive", () => {
    const dst = fixture();
    try {
      const bad = baseArchive();
      bad.activityEvents = [
        {
          id: "act_abcd123456",
          engagementId: "eng_abcd1234",
          type: "session.started",
          actor: "Fixture",
          actorKind: "session",
          targetId: "ses_abcd1234",
          targetKind: "mystery" as never,
          summary: "Started",
          createdAt: TS,
        },
      ];
      expect(() => importEngagementArchive(dst.stores, bad)).toThrow(/unknown activity target reference "ses_abcd1234"/);
      expect(dst.stores.getEngagement("eng_abcd1234")).toBeNull();

      const withApproval = baseArchive();
      withApproval.activityEvents = [
        {
          id: "act_abcd123456",
          engagementId: "eng_abcd1234",
          type: "approval.requested",
          actor: "Fixture",
          actorKind: "session",
          sessionId: "ses_abcd1234",
          targetId: "apr_abcd1234",
          targetKind: "approval",
          summary: "Approval requested",
          createdAt: TS,
        },
      ];
      importEngagementArchive(dst.stores, withApproval);
      const page = dst.stores.listActivity("eng_abcd1234");
      expect(page.events).toHaveLength(1);
      expect(page.events[0]!.targetId).toBeUndefined();
      expect(page.events[0]!.targetKind).toBeUndefined();
    } finally {
      dst.cleanup();
    }
  });

  test("verifies the imported chain inside the transaction and rolls back on mismatch", () => {
    const dst = fixture();
    try {
      // The receipt hashes over a *different* engagement id, so the source
      // archive verifies on its own terms, but the imported rows (stored
      // under the archive engagement id) cannot verify. The import must
      // fail and leave nothing behind, not commit a broken chain.
      const sha256 = computeEvidenceSha256("GENESIS", {
        id: "ev_abcd1234",
        engagementId: "eng_other999",
        kind: "file",
        title: "Mismatch receipt",
        hashVersion: 1,
        createdAt: TS,
      });
      const archive = baseArchive();
      archive.evidence = [
        {
          id: "ev_abcd1234",
          engagementId: "eng_other999",
          kind: "file",
          title: "Mismatch receipt",
          hashVersion: 1,
          sha256,
          prevHash: "GENESIS",
          createdAt: TS,
        },
      ];
      expect(verifyArchiveEvidenceChain(archive.evidence).valid).toBe(true);

      expect(() => importEngagementArchive(dst.stores, archive)).toThrow(/chain verification failed/);
      expect(dst.stores.getEngagement("eng_abcd1234")).toBeNull();
      expect(dst.stores.listEngagements()).toHaveLength(0);
    } finally {
      dst.cleanup();
    }
  });

  test("forces a remap for unsafe evidence ids and rebuilds a verifiable chain", () => {
    const dst = fixture();
    try {
      const archive = baseArchive();
      const createdAt = TS;
      const sha256 = computeEvidenceSha256("GENESIS", {
        id: "../evil-ev",
        engagementId: archive.engagement.id,
        kind: "file",
        title: "Unsafe receipt",
        hashVersion: 1,
        createdAt,
      });
      archive.evidence = [
        {
          id: "../evil-ev",
          engagementId: archive.engagement.id,
          kind: "file",
          title: "Unsafe receipt",
          hashVersion: 1,
          sha256,
          prevHash: "GENESIS",
          createdAt,
        },
      ];
      expect(verifyArchiveEvidenceChain(archive.evidence).valid).toBe(true);

      const imported = importEngagementArchive(dst.stores, archive);
      expect(imported.remapped).toBe(true);
      const evidence = dst.stores.listEvidence(imported.engagement.id);
      expect(evidence).toHaveLength(1);
      expect(evidence[0]!.id).toMatch(SAFE_ID);
      expect(evidence[0]!.id).not.toBe("../evil-ev");
      expect(evidence[0]!.hashVersion).toBe(2);
      expect(dst.stores.verifyEvidenceChain(imported.engagement.id)).toEqual({ valid: true, count: 1 });
    } finally {
      dst.cleanup();
    }
  });

  test("throws on a message of an unknown session even when nothing is remapped", () => {
    const dst = fixture();
    try {
      const archive = baseArchive();
      archive.sessionMessages[0]!.sessionId = "ses_missing1";

      expect(() => importEngagementArchive(dst.stores, archive)).toThrow(/message of unknown session "ses_missing1"/);
      // The failed non-remapped import must not leave the engagement or its anchor.
      expect(dst.stores.getEngagement(archive.engagement.id)).toBeNull();
      expect(dst.stores.getEvidenceAnchor(archive.engagement.id)).toBeNull();
    } finally {
      dst.cleanup();
    }
  });

  test("a reference never points to a record of another engagement on the target", () => {
    const src = fixture();
    const dst = fixture();
    try {
      const scope: Scope = { target: "fixture.test", inScope: [], outOfScope: [], mode: "strict" };
      const session = (stores: RiftorStores, engagementId: string) => stores.createSessionRecord({
        engagementId, machineId: "mch_local", provider: "omp", role: "recon", title: "Recon", workdir: "/tmp",
      }).id;
      const other = dst.stores.createEngagement({ name: "Other", scope }).id;
      const theirs = {
        session: session(dst.stores, other),
        asset: dst.stores.bulkAddAssets(other, [{ kind: "ip", value: "192.0.2.7" }]).assets[0]!.id,
        goal: dst.stores.addExplorationNode(other, { kind: "goal", title: "Goal" }).id,
        finding: dst.stores.addFinding(other, { title: "Private" }).finding.id,
        receipt: dst.stores.addEvidence(other, { kind: "file", title: "Private" }).id,
      };

      // Names every one of them, wherever a record can refer to another.
      const id = src.stores.createEngagement({ name: "Crafted", scope }).id;
      const own = session(src.stores, id);
      src.stores.updateSessionState(own, { parentSessionId: theirs.session });
      src.stores.bulkAddAssets(id, [{ kind: "ip", value: "192.0.2.1", discoveredBySessionId: theirs.session }]);
      src.stores.addExplorationNode(id, {
        kind: "fact", title: "Fact", parentId: theirs.goal, assignedSessionId: theirs.session, anchorAssetIds: [theirs.asset],
      });
      src.stores.addFinding(id, {
        title: "Finding", createdBySessionId: theirs.session, assetIds: [theirs.asset], evidenceIds: [theirs.receipt],
      });
      src.stores.addEvidence(id, { kind: "file", title: "Receipt", createdBySessionId: theirs.session });
      src.stores.addOrchestrationEvent({ engagementId: id, kind: "delegate", fromSessionId: theirs.session, label: "From theirs" });
      src.stores.addOrchestrationEvent({ engagementId: id, kind: "delegate", fromSessionId: own, toSessionId: theirs.session, label: "To theirs" });
      src.stores.appendActivity({
        engagementId: id, type: "finding.created", actor: "Agent", actorKind: "session", sessionId: theirs.session,
        targetId: theirs.finding, targetKind: "finding", summary: "Created",
      });
      const archive = exportEngagementArchive(src.stores, id);
      for (const foreign of Object.values(theirs)) expect(JSON.stringify(archive)).toContain(foreign);

      // The receipt's hash covers its reference, so it can only be dropped from a copy with new hashes.
      const imported = importEngagementArchive(dst.stores, archive);
      expect(imported).toMatchObject({ remapped: true, chainValid: true });
      const copy = exportEngagementArchive(dst.stores, imported.engagement.id);
      for (const foreign of Object.values(theirs)) expect(JSON.stringify(copy)).not.toContain(foreign);
      expect([copy.findings.length, copy.evidence.length, copy.exploration.length, copy.assets.length]).toEqual([1, 1, 1, 1]);
      expect(copy.orchestrationEvents.map((event) => event.label)).toEqual(["To theirs"]);
      expect(copy.activityEvents[0]).not.toHaveProperty("targetKind");
    } finally {
      src.cleanup();
      dst.cleanup();
    }
  });

  test("rejects duplicate ids instead of importing one of them", () => {
    const dst = fixture();
    try {
      const archive = baseArchive();
      archive.sessions = [archive.sessions[0]!, { ...archive.sessions[0]! }];

      expect(() => importEngagementArchive(dst.stores, archive)).toThrow(/duplicate session id/);
      expect(dst.stores.listEngagements()).toHaveLength(0);
    } finally {
      dst.cleanup();
    }
  });

  test("a failed export rolls back its read transaction", () => {
    const dst = fixture();
    try {
      expect(() => exportEngagementArchive(dst.stores, "eng_missing")).toThrow(/Engagement not found/);

      // If the failed attempt had left the transaction open, this BEGIN would fail.
      const engagement = dst.stores.createEngagement({
        name: "After export failure",
        scope: { target: "after.test", inScope: ["after.test"], outOfScope: [], mode: "strict" },
      });
      const archive = exportEngagementArchive(dst.stores, engagement.id);
      expect(archive.engagement.id).toBe(engagement.id);
    } finally {
      dst.cleanup();
    }
  });

  test("exported chainValid reflects the exported evidence set and its anchor", () => {
    const dst = fixture();
    try {
      const engagement = dst.stores.createEngagement({
        name: "Anchor fixture",
        scope: { target: "anchor.test", inScope: ["anchor.test"], outOfScope: [], mode: "strict" },
      });
      dst.stores.addEvidence(engagement.id, { kind: "file", title: "Receipt" });
      expect(exportEngagementArchive(dst.stores, engagement.id).chainValid).toBe(true);

      // A stale anchor makes chainValid false, but the exported receipts still
      // verify on their own: chainValid must never be computed from a separate
      // post-export query.
      dst.stores.setEvidenceAnchor(engagement.id, "not-the-tip", 99);
      const archive = exportEngagementArchive(dst.stores, engagement.id);
      expect(archive.chainValid).toBe(false);
      expect(verifyArchiveEvidenceChain(archive.evidence).valid).toBe(true);
    } finally {
      dst.cleanup();
    }
  });

  test("export is a single snapshot even when another connection writes mid-export", () => {
    const dir = mkdtempSync(join(tmpdir(), "riftor-archive-snapshot-"));
    const dbPath = join(dir, "riftor.db");
    const dbA = openDatabase(dbPath);
    const dbB = openDatabase(dbPath);
    const storesA = new RiftorStores(dbA, dir);
    const storesB = new RiftorStores(dbB, dir);
    try {
      const eng = storesA.createEngagement({
        name: "Snapshot fixture",
        scope: { target: "snapshot.test", inScope: ["snapshot.test"], outOfScope: [], mode: "strict" },
      });
      const finding = storesA.addFinding(eng.id, { title: "Snapshot finding" }).finding;

      const originalListFindings = storesA.listFindings.bind(storesA);
      storesA.listFindings = (engagementId: string) => {
        const rows = originalListFindings(engagementId);
        // A concurrent writer on a second WAL connection commits a new
        // receipt (and back-reference) after findings were read but before
        // evidence is read. A snapshot export must not see it at all.
        storesB.addEvidence(engagementId, {
          findingId: finding.id,
          kind: "file",
          title: "Sneaky receipt",
        });
        return rows;
      };

      const archive = exportEngagementArchive(storesA, eng.id);
      expect(archive.findings[0]!.evidenceIds).toEqual([]);
      expect(archive.evidence).toHaveLength(0);
      expect(archive.chainValid).toBe(true);
      expect(verifyArchiveEvidenceChain(archive.evidence).valid).toBe(true);
      // The sneaky receipt really did land in the DB (on connection B); the
      // snapshot simply (correctly) excludes it.
      expect(storesB.listEvidence(eng.id)).toHaveLength(1);
    } finally {
      dbA.close();
      dbB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
