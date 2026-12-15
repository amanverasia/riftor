import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Engagement } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { exportEngagementArchive, importEngagementArchive } from "./archive.ts";

// Earlier versions saved whatever JSON a request had in these fields.
const dir = tempDirectory("stored-lists");
let srv: RiftorServerHandle;
let eng: Engagement;

beforeAll(async () => {
  srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
  eng = srv.stores.createEngagement({
    name: "Old data",
    scope: { target: "acme.test", inScope: ["*.acme.test"], outOfScope: [], mode: "strict" },
  });
  const { finding } = srv.stores.addFinding(eng.id, { title: "Old finding" });
  srv.stores.db
    .query("UPDATE findings SET steps_json = ?, tags_json = ?, references_json = ?, evidence_ids_json = ? WHERE id = ?")
    .run('"Open the page"', '["xss", null, 7]', '{"url":"https://acme.test/advisory"}', "null", finding.id);
});

afterAll(() => {
  srv.stop();
  dir.remove();
});

test("a finding saved with other JSON than lists reads as lists, without losing anything", () => {
  expect(srv.stores.listFindings(eng.id)[0]).toMatchObject({
    steps: ["Open the page"],
    tags: ["xss", "7"],
    references: ['{"url":"https://acme.test/advisory"}'],
    evidenceIds: [],
  });
});

test.each(["markdown", "hackerone", "json", "sarif", "html", "pdf"])("such a finding no longer breaks the %s report", async (format) => {
  const res = await fetch(`${srv.url}/api/engagements/${eng.id}/report?format=${format}&reviewFilter=all`, {
    headers: { Authorization: `Bearer ${srv.config.authToken}` },
  });
  expect(res.status).toBe(200);
  const { content } = (await res.json()) as { content: string };
  if (format !== "pdf" && format !== "sarif") expect(content).toContain("Open the page");
});

test("new evidence is still linked to it, and it can be archived and imported again", () => {
  const { id, number } = srv.stores.listFindings(eng.id)[0]!;
  const receipt = srv.stores.addEvidence(eng.id, { findingId: id, kind: "file", title: "Receipt" });
  expect(srv.stores.getFinding(id, eng.id)?.evidenceIds).toEqual([receipt.id]);
  const copy = importEngagementArchive(srv.stores, exportEngagementArchive(srv.stores, eng.id)).engagement;
  expect(srv.stores.listFindings(copy.id)[0]).toMatchObject({ number, steps: ["Open the page"], tags: ["xss", "7"] });
});

test("a stored scope keeps its exclusions and counts as strict unless it says flexible", () => {
  const stored = (scope: unknown) => {
    srv.stores.db.query("UPDATE engagements SET scope_json = ? WHERE id = ?").run(JSON.stringify(scope), eng.id);
    return srv.stores.getEngagement(eng.id)!.scope;
  };
  expect(stored({ target: "acme.test", inScope: ["*.acme.test"], outOfScope: "billing.acme.test", mode: "Strict", notes: "n" }))
    .toEqual({ target: "acme.test", inScope: ["*.acme.test"], outOfScope: ["billing.acme.test"], mode: "strict", notes: "n" });
  expect(stored({ target: "acme.test" })).toEqual({ target: "acme.test", inScope: [], outOfScope: [], mode: "strict" });
  expect(stored({ target: "acme.test", mode: "flexible" }).mode).toBe("flexible");
});
