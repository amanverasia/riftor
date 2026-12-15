import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Scope } from "@riftor/contracts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { exportEngagementArchive, importEngagementArchive } from "./archive.ts";
import { openDatabase } from "./database.ts";
import { RiftorStores } from "./stores.ts";

const SCOPE: Scope = { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" };

const cleanups: Array<() => void> = [];
let source: RiftorStores;
let engagementId: string;

function installation(): RiftorStores {
  const dir = tempDirectory("archive-deleted");
  const db = openDatabase(":memory:");
  cleanups.push(() => {
    db.close();
    dir.remove();
  });
  return new RiftorStores(db, dir.path);
}

beforeEach(() => {
  source = installation();
  engagementId = source.createEngagement({ name: "Acme", scope: SCOPE }).id;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Everything in which an imported engagement has to match the archive. Paths and the export time differ. */
function contents({ assets, exploration, findings, evidence, orchestrationEvents, activityEvents, sessions }: ReturnType<typeof exportEngagementArchive>) {
  return {
    assets, exploration, findings, evidence, orchestrationEvents, activityEvents,
    sessions: sessions.map(({ id, parentSessionId }) => ({ id, parentSessionId })),
  };
}

function session(parentSessionId?: string): string {
  return source.createSessionRecord({
    engagementId, machineId: "mch_local", provider: "omp", role: "recon", title: "Recon", workdir: "/tmp", parentSessionId,
  }).id;
}

test("a backup restores exactly after sessions and findings were deleted", () => {
  const deletedSession = session();
  session(deletedSession);
  const [asset] = source.bulkAddAssets(engagementId, [{ kind: "ip", value: "192.0.2.1", discoveredBySessionId: deletedSession }]).assets;
  source.addExplorationNode(engagementId, {
    kind: "goal", title: "Goal", assignedSessionId: deletedSession, anchorAssetIds: [asset!.id],
  });
  source.addFinding(engagementId, { title: "Kept", createdBySessionId: deletedSession });
  const deletedFinding = source.addFinding(engagementId, { title: "False positive" }).finding.id;
  source.addEvidence(engagementId, {
    kind: "file", title: "Receipt", findingId: deletedFinding, assetId: asset!.id, createdBySessionId: deletedSession,
  });
  source.addOrchestrationEvent({ engagementId, kind: "delegate", fromSessionId: deletedSession, label: "Delegated" });
  source.appendActivity({
    engagementId, type: "finding.created", actor: "Agent", actorKind: "session", sessionId: deletedSession,
    targetId: deletedFinding, targetKind: "finding", summary: "Created",
  });
  source.deleteSession(deletedSession);
  source.deleteFinding(deletedFinding, engagementId);

  const archive = exportEngagementArchive(source, engagementId);
  const elsewhere = installation();
  const restored = importEngagementArchive(elsewhere, JSON.parse(JSON.stringify(archive)));
  expect(restored).toMatchObject({ remapped: false, chainValid: true });
  expect(contents(exportEngagementArchive(elsewhere, engagementId))).toEqual(contents(archive));

  const copy = importEngagementArchive(source, archive);
  expect(copy).toMatchObject({ remapped: true, chainValid: true });
  expect(source.listFindings(copy.engagement.id)).toEqual([
    expect.objectContaining({ title: "Kept", createdBySessionId: deletedSession }),
  ]);
});

test("references that an agent made up don't get in the way either", () => {
  source.addExplorationNode(engagementId, {
    kind: "fact", title: "Fact", parentId: "the main goal", anchorAssetIds: ["www.acme.test", "ast_gone"],
  });
  source.addFinding(engagementId, { title: "Finding", assetIds: ["../../etc/passwd"], evidenceIds: ["see above"] });

  const target = installation();
  importEngagementArchive(target, exportEngagementArchive(source, engagementId));
  const [fact] = target.listExploration(engagementId);
  expect(fact).toMatchObject({ title: "Fact", anchorAssetIds: ["ast_gone"] });
  expect(fact).not.toHaveProperty("parentId");
  expect(target.listFindings(engagementId)[0]).toMatchObject({ assetIds: [], evidenceIds: [] });
});
