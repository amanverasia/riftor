import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tempDirectory } from "../test/tempDirectory.ts";
import { openDatabase } from "./database.ts";
import type { RunningScan } from "./scanStore.ts";
import { RiftorStores } from "./stores.ts";

// Issue #339: one corrupt running_scans row must not brick startup. It is
// quarantined, its goal is visibly halted, and the valid scans still list.

let dir: ReturnType<typeof tempDirectory>;
let stores: RiftorStores;
let engagementId: string;

beforeEach(() => {
  dir = tempDirectory("scan-store");
  stores = new RiftorStores(openDatabase(`${dir.path}/riftor.db`), dir.path);
  engagementId = stores.createEngagement({
    name: "Scans",
    scope: {
      target: "app.example.test",
      inScope: ["*.example.test"],
      outOfScope: [],
      mode: "strict",
    },
  }).id;
});

afterEach(() => {
  stores.db.close();
  dir.remove();
});

function goal(title: string) {
  return stores.addExplorationNode(engagementId, { kind: "goal", title, status: "in_progress" });
}

function validScan(goalId: string): RunningScan {
  return {
    engagementId,
    goalId,
    type: "baseline",
    target: "app.example.test",
    machineId: "mch_local",
    phase: "Recon",
    nodeId: goalId,
  };
}

function insertRaw(goalId: string, scanJson: string): void {
  stores.db
    .query("INSERT INTO running_scans (goal_id, scan_json) VALUES (?, ?)")
    .run(goalId, scanJson);
}

const nodeById = (id: string) =>
  stores.listExploration(engagementId).find((node) => node.id === id)!;
const quarantineRows = () =>
  stores.db
    .query("SELECT goal_id, scan_json, reason FROM running_scans_quarantine ORDER BY goal_id")
    .all() as Array<{
    goal_id: string;
    scan_json: string;
    reason: string;
  }>;

describe("ScanStore.list with corrupt rows", () => {
  test("quarantines unparseable and wrong-shape rows, halts their goals, and still lists the valid scan", () => {
    const good = goal("QUICK assessment on app.example.test");
    const unparseable = goal("BASELINE assessment on app.example.test");
    const wrongShape = goal("FULL assessment on app.example.test");
    const intent = stores.addExplorationNode(engagementId, {
      kind: "intent",
      title: "Endpoint & Vulnerability Testing on app.example.test",
      status: "in_progress",
      parentId: wrongShape.id,
    });
    stores.scans.save(validScan(good.id));
    insertRaw(unparseable.id, "{not json");
    insertRaw(wrongShape.id, "null");

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(stores.scans.list()).toEqual([validScan(good.id)]);
      // The log names each quarantined goal.
      const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain(unparseable.id);
      expect(logged).toContain(wrongShape.id);
    } finally {
      warn.mockRestore();
    }

    // Raw rows are kept in quarantine, not silently deleted; running_scans keeps only the valid one.
    expect(quarantineRows()).toEqual(
      [
        {
          goal_id: unparseable.id,
          scan_json: "{not json",
          reason: "stored scan JSON could not be parsed",
        },
        {
          goal_id: wrongShape.id,
          scan_json: "null",
          reason: "stored scan JSON did not match the expected shape",
        },
      ].sort((a, b) => a.goal_id.localeCompare(b.goal_id)),
    );
    expect(stores.db.query("SELECT goal_id FROM running_scans").all()).toEqual([
      { goal_id: good.id },
    ]);

    // Corrupt goals (and their phase intent) are visibly halted; the valid goal is untouched.
    for (const id of [unparseable.id, wrongShape.id, intent.id]) {
      expect(nodeById(id)).toMatchObject({
        status: "blocked",
        detail:
          "Scan halted: its stored data was corrupt, so it was quarantined instead of resumed",
      });
    }
    expect(nodeById(good.id).status).toBe("in_progress");

    // A second startup does not trip over the same rows again.
    expect(stores.scans.list()).toEqual([validScan(good.id)]);
    expect(quarantineRows()).toHaveLength(2);
  });

  test("a scan whose payload names a different goal is corrupt, not resumed under the wrong goal", () => {
    const row = goal("QUICK assessment on app.example.test");
    insertRaw(row.id, JSON.stringify(validScan("exp_someone_else")));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(stores.scans.list()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(quarantineRows()).toHaveLength(1);
    expect(nodeById(row.id).status).toBe("blocked");
  });

  test("valid scans with optional fields list unchanged", () => {
    const row = goal("FULL assessment on app.example.test");
    const scan: RunningScan = {
      ...validScan(row.id),
      type: "full",
      provider: "pi",
      model: "fixture/model",
      instructions: "Be quiet.",
      phase: "Testing",
      sessionId: "ses_1",
    };
    stores.scans.save(scan);
    expect(stores.scans.list()).toEqual([scan]);
    expect(quarantineRows()).toEqual([]);
  });
});
