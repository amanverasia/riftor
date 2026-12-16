import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./database.ts";
import { RiftorStores } from "./stores.ts";

describe("RiftorStores & Evidence Hash Chain", () => {
  let tmpDir: string;
  let stores: RiftorStores;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-store-test-"));
    const db = openDatabase(join(tmpDir, "test.db"));
    stores = new RiftorStores(db, tmpDir);
  });

  afterEach(() => {
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("a new engagement doesn't get the folder of a deleted one with the same name", () => {
    const create = (workdir?: string) => stores.createEngagement({
      name: "Acme", workdir, scope: { target: "acme.test", inScope: [], outOfScope: [], mode: "strict" },
    }, { skipScaffold: true });
    const old = create();
    expect(old.workdir).toBe(join(tmpDir, "engagements", "acme"));
    mkdirSync(old.workdir, { recursive: true });
    writeFileSync(join(old.workdir, "report.md"), "Confidential");
    stores.deleteEngagement(old.id);

    const next = create();
    expect(next).toMatchObject({ slug: "acme-2", workdir: join(tmpDir, "engagements", "acme-2") });
    // A folder that someone chose is used in any case.
    stores.deleteEngagement(next.id);
    expect(create(old.workdir)).toMatchObject({ slug: "acme", workdir: old.workdir });
  });

  test("seeds methodology, scaffolds workdir, and tracks assets/exploration/findings", () => {
    const eng = stores.createEngagement({
      name: "Acme Bug Bounty",
      scope: {
        target: "acme.example.com",
        platform: "HackerOne",
        inScope: ["*.acme.example.com", "10.0.0.0/24"],
        outOfScope: ["payments.acme.example.com"],
        mode: "strict",
      },
    });

    expect(eng.slug).toBe("acme-bug-bounty");
    const meth = stores.listMethodology(eng.id);
    expect(meth.length).toBeGreaterThanOrEqual(66);

    // Assets dedup
    const bulk1 = stores.bulkAddAssets(eng.id, [
      { kind: "subdomain", value: "api.acme.example.com", parentValue: "acme.example.com" },
      { kind: "subdomain", value: "API.ACME.EXAMPLE.COM" },
    ]);
    expect(bulk1.createdCount).toBe(1);
    const assets = stores.listAssets(eng.id);
    const apiAsset = assets.find((a) => a.normalizedValue === "api.acme.example.com");
    expect(apiAsset).toBeDefined();

    // Exploration graph
    const goal = stores.addExplorationNode(eng.id, {
      kind: "goal",
      title: "Assess API auth",
      anchorAssetIds: [apiAsset!.id],
    });
    expect(goal.status).toBe("open");
    const proven = stores.updateExplorationNode(goal.id, { status: "proven", detail: "IDOR verified" });
    expect(proven?.status).toBe("proven");

    // Findings & dedup detection
    const f1 = stores.addFinding(eng.id, {
      title: "IDOR in User Profile",
      severity: "high",
      endpoint: "https://api.acme.example.com/v1/users/2",
      steps: ["Send GET as user 1"],
      impact: "Read PII",
    });
    expect(f1.finding.number).toBe(1);
    expect(f1.possibleDuplicates.length).toBe(0);

    const f2 = stores.addFinding(eng.id, {
      title: "IDOR in User Profile",
      severity: "high",
      endpoint: "https://api.acme.example.com/v1/users/2",
    });
    expect(f2.possibleDuplicates.length).toBe(1);
  });

  test("maintains tamper-evident SHA-256 evidence chain", () => {
    const eng = stores.createEngagement({
      name: "Chain Test",
      scope: { target: "target.local", inScope: ["target.local"], outOfScope: [], mode: "strict" },
    });
    const f = stores.addFinding(eng.id, { title: "XSS", severity: "medium" }).finding;

    const e1 = stores.addEvidence(eng.id, {
      findingId: f.id,
      kind: "http_exchange",
      title: "GET reflection",
      rawRequest: "GET /?q=test HTTP/1.1",
      rawResponse: "HTTP/1.1 200 OK\n\n<script>alert(1)</script>",
    });
    const e2 = stores.addEvidence(eng.id, {
      findingId: f.id,
      kind: "poc_script",
      title: "PoC curl",
      filename: "poc.sh",
      content: "curl https://target.local/?q=test",
    });

    expect(e1.prevHash).toBe("GENESIS");
    expect(e2.prevHash).toBe(e1.sha256);
    expect(stores.verifyEvidenceChain(eng.id)).toEqual({ valid: true, count: 2 });

    // Simulate tampering directly in SQLite
    stores.db.query("UPDATE evidence SET raw_response = 'tampered' WHERE id = ?").run(e1.id);
    const check = stores.verifyEvidenceChain(eng.id);
    expect(check.valid).toBe(false);
    expect(check.brokenAtId).toBe(e1.id);
  });
});
