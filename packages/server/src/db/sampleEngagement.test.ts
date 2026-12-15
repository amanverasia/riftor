import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_METHODOLOGY_ITEMS, type Engagement } from "@riftor/contracts";
import { createHttpHandler } from "../api/routes.ts";
import type { RouteDeps } from "../api/routes/context.ts";
import type { WsHub } from "../api/wsHub.ts";
import { openDatabase } from "./database.ts";
import {
  SAMPLE_ENGAGEMENT_NAME,
  SAMPLE_JWT,
  seedSampleEngagement,
} from "./sampleEngagement.ts";
import { RiftorStores } from "./stores.ts";

const FAKE_BEARER = "rft_fake_bearer_token_1234567890";
const FAKE_COOKIE = "riftor_sample_cookie_9f8e7d6c";
const FAKE_API_KEY = "sk_test_fake_riftor_key_0001";
const FAKE_POC_PATH = "/Users/sample-operator/engagements/acme/poc.py";

function temporaryStores(): { db: Database; stores: RiftorStores; tmpDir: string } {
  const tmpDir = mkdtempSync(join(tmpdir(), "riftor-sample-test-"));
  const db = openDatabase(join(tmpDir, "test.db"));
  return { db, stores: new RiftorStores(db, tmpDir), tmpDir };
}

function closeTemporaryStores(db: Database, tmpDir: string): void {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
}

describe("seedSampleEngagement", () => {
  let db: Database;
  let stores: RiftorStores;
  let tmpDir: string;

  beforeEach(() => {
    ({ db, stores, tmpDir } = temporaryStores());
  });

  afterEach(() => {
    closeTemporaryStores(db, tmpDir);
  });

  test("seeds inert synthetic graph, findings, evidence, methodology, exploration, and notes", () => {
    const unrelated = stores.createEngagement({
      name: "Unrelated fixture",
      scope: { target: "unrelated.test", inScope: ["unrelated.test"], outOfScope: [], mode: "strict" },
    });
    const unrelatedBefore = stores.getSnapshot(unrelated.id);
    const result = seedSampleEngagement(stores);

    expect(result.engagement.name).toBe(SAMPLE_ENGAGEMENT_NAME);
    expect(result.engagement.scope).toEqual({
      target: "*.acme-sample.test",
      platform: "Synthetic fixture",
      inScope: ["*.acme-sample.test"],
      outOfScope: ["payments.acme-sample.test", "*.internal.acme-sample.test"],
      mode: "strict",
      notes: expect.stringContaining("SYNTHETIC FIXTURE"),
    });
    expect(result.engagement.noiseProfile).toBe("quiet");
    expect(stores.listEngagements()).toHaveLength(2);
    expect(stores.getSnapshot(unrelated.id)).toEqual(unrelatedBefore);

    expect(result.assets).toHaveLength(7);
    expect(new Set(result.assets.map((asset) => asset.kind))).toEqual(
      new Set(["root_domain", "subdomain", "app", "endpoint"]),
    );
    for (const status of ["tested", "in_progress", "untested"]) {
      expect(result.assets.some((asset) => asset.coverageStatus === status)).toBe(true);
    }
    expect(result.assets.find((asset) => asset.value === "payments.acme-sample.test")?.coverageStatus).toBe(
      "out_of_scope",
    );
    expect(result.assets.every((asset) => asset.engagementId === result.engagement.id)).toBe(true);
    expect(result.assets.filter((asset) => asset.kind !== "root_domain").every((asset) => asset.parentAssetId)).toBe(true);
    const serializedAssets = JSON.stringify(result.assets);
    expect(serializedAssets).not.toMatch(/(?:^|[^\w.-])(?:\d{1,3}\.){3}\d{1,3}(?:[^\d]|$)/);
    expect(serializedAssets).toContain(".test");

    const methodology = stores.listMethodology(result.engagement.id);
    expect(methodology).toHaveLength(DEFAULT_METHODOLOGY_ITEMS.length);
    const checked = methodology.filter((item) => item.checked);
    expect(checked).toHaveLength(8);
    expect(checked.every((item) => item.notes && item.notes.length > 15)).toBe(true);
    expect(methodology.filter((item) => !item.checked).length).toBeGreaterThan(0);
    expect(checked.map((item) => item.name)).toContain("IDOR (horizontal privilege escalation)");

    expect(result.findings).toHaveLength(4);
    expect(result.findings.map((finding) => finding.reviewState)).toEqual([
      "approved", "needs_more_evidence", "needs_review", "rejected",
    ]);
    expect(result.findings.map((finding) => finding.severity)).toEqual(["critical", "high", "medium", "low"]);
    expect(new Set(result.findings.map((finding) => finding.status))).toEqual(
      new Set(["confirmed", "open", "fixed", "duplicate"]),
    );
    for (const finding of result.findings) {
      expect(finding.tags).toContain("synthetic");
      expect(finding.tags).toContain("sample-only");
      expect(finding.description).toContain("No target was contacted");
      expect(finding.assetIds).toHaveLength(1);
      expect(result.assets.some((asset) => asset.id === finding.assetIds[0])).toBe(true);
      expect(finding.steps.join(" ")).toContain(FAKE_BEARER);
    }

    expect(result.evidence).toHaveLength(5);
    expect(new Set(result.evidence.map((evidence) => evidence.kind))).toEqual(
      new Set(["http_exchange", "caido_request", "poc_script"]),
    );
    for (const evidence of result.evidence) {
      expect(evidence.findingId).toBeDefined();
      expect(evidence.engagementId).toBe(result.engagement.id);
      expect(evidence.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    const idor = result.findings.find((finding) => finding.severity === "critical")!;
    const comparison = stores.listEvidence(result.engagement.id).filter((evidence) => evidence.findingId === idor.id);
    expect(comparison).toHaveLength(3);
    expect(comparison.filter((evidence) => evidence.kind === "http_exchange")).toHaveLength(2);
    expect(idor.evidenceIds).toEqual(comparison.map((evidence) => evidence.id));
    const baseline = comparison.find((evidence) => evidence.title.includes("baseline"))!;
    const accountB = comparison.find((evidence) => evidence.title.includes("comparison —"))!;
    expect(baseline.rawRequest).toContain("X-Sample-Account: account-a");
    expect(accountB.rawRequest).toContain("X-Sample-Account: account-b");
    expect(baseline.rawResponse).toContain('"owner":"account-a"');
    expect(accountB.rawResponse).toContain('"viewer":"account-b"');
    expect(stores.listFindings(result.engagement.id).find((finding) => finding.id === idor.id)?.evidenceIds).toEqual(
      idor.evidenceIds,
    );

    const inertArtifact = comparison.find((evidence) => evidence.kind === "poc_script")!;
    expect(inertArtifact.filePath).toBe(FAKE_POC_PATH);
    expect(inertArtifact.rawResponse).toContain("INERT SAMPLE ARTIFACT");
    expect(inertArtifact.rawResponse).not.toContain("import requests");
    expect(inertArtifact.rawResponse).not.toContain("requests.get(");
    expect(inertArtifact.rawResponse).not.toContain("subprocess");
    expect(inertArtifact.rawResponse).not.toContain("os.system");

    const fakeValues = [FAKE_BEARER, FAKE_COOKIE, FAKE_API_KEY, SAMPLE_JWT, FAKE_POC_PATH];
    const findingText = JSON.stringify(stores.listFindings(result.engagement.id));
    const evidenceText = JSON.stringify(stores.listEvidence(result.engagement.id));
    for (const fake of fakeValues) {
      expect(findingText).toContain(fake);
      expect(evidenceText).toContain(fake);
    }
    expect(baseline.rawRequest).toContain(FAKE_BEARER);
    expect(baseline.curlCommand).toContain(FAKE_BEARER);
    expect(baseline.curlCommand).toContain(FAKE_COOKIE);
    expect(stores.listEvidence(result.engagement.id).some((evidence) => evidence.caidoRequestId === "sample-caido-acme-0001")).toBe(true);

    const exploration = stores.listExploration(result.engagement.id);
    expect(exploration).toHaveLength(3);
    expect(new Set(exploration.map((node) => node.kind))).toEqual(new Set(["goal", "fact", "finding"]));
    expect(exploration.every((node) => node.anchorAssetIds.length > 0)).toBe(true);
    const notes = stores.listNotes(result.engagement.id);
    expect(notes).toHaveLength(3);
    expect(notes.every((note) => note.author === "sample-seeder")).toBe(true);
    expect(stores.getSnapshot(result.engagement.id)?.evidence).toHaveLength(5);
  });

  test("allocates a distinct slug on repeat and leaves prior engagements unchanged", () => {
    const unrelated = stores.createEngagement({
      name: "Another record",
      scope: { target: "another.test", inScope: ["another.test"], outOfScope: [], mode: "strict" },
    });
    const first = seedSampleEngagement(stores);
    const before = stores.getSnapshot(first.engagement.id);
    const unrelatedBefore = stores.getSnapshot(unrelated.id);
    const second = seedSampleEngagement(stores);

    expect(second.engagement.id).not.toBe(first.engagement.id);
    expect(second.engagement.slug).toBe(first.engagement.slug + "-2");
    expect(stores.listEngagements()).toHaveLength(3);
    expect(stores.getSnapshot(first.engagement.id)).toEqual(before);
    expect(stores.getSnapshot(unrelated.id)).toEqual(unrelatedBefore);
    expect(second.assets).toHaveLength(7);
    expect(second.findings).toHaveLength(4);
    expect(second.evidence).toHaveLength(5);
    expect(stores.verifyEvidenceChain(first.engagement.id)).toEqual({ valid: true, count: 5 });
  });
});

describe("POST /api/engagements/sample", () => {
  let db: Database;
  let stores: RiftorStores;
  let tmpDir: string;
  let handleRequest: ReturnType<typeof createHttpHandler>;
  const events: Array<{ type: string }> = [];
  const config: RouteDeps["config"] = {
    dataDir: "",
    dbPath: "",
    host: "127.0.0.1",
    port: 0,
    bindMode: "loopback",
    authToken: "test-only-admin-token-not-a-secret",
    extensionBundlePath: "",
    webDistPath: "",
  };

  beforeEach(() => {
    ({ db, stores, tmpDir } = temporaryStores());
    config.dataDir = tmpDir;
    config.dbPath = join(tmpDir, "test.db");
    const wsHub = {
      broadcast(event: { type: string }) {
        events.push(event);
      },
    } as unknown as WsHub;
    handleRequest = createHttpHandler({
      config,
      stores,
      wsHub,
      sessionManager: {
        verifySessionToken: () => ({
          sessionId: "session-fixture",
          engagementId: "eng_forbidden_fixture",
          machineId: "machine-fixture",
        }),
      },
      orchestrator: {},
      mcpServer: {},
      caido: {},
    } as unknown as RouteDeps);
  });

  afterEach(() => {
    events.length = 0;
    closeTemporaryStores(db, tmpDir);
  });

  function api(path: string, token = config.authToken, init: RequestInit = {}): Promise<Response> {
    return handleRequest(
      new Request(`http://127.0.0.1${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      }),
    );
  }

  test("seeds separate fixtures on repeat and serves snapshot and report formats", async () => {
    const unauthenticated = await handleRequest(new Request("http://127.0.0.1/api/engagements/sample", { method: "POST" }));
    expect(unauthenticated.status).toBe(401);
    const unrelated = stores.createEngagement({
      name: "Unrelated report fixture",
      scope: { target: "unrelated.test", inScope: ["unrelated.test"], outOfScope: [], mode: "strict" },
    });
    stores.addFinding(unrelated.id, { title: "Unrelated report must remain empty", severity: "info" });

    const first = await api("/api/engagements/sample", config.authToken, { method: "POST" });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { engagement: Engagement };
    expect(firstBody.engagement.name).toBe(SAMPLE_ENGAGEMENT_NAME);
    const id = firstBody.engagement.id;

    const repeated = await api("/api/engagements/sample", config.authToken, { method: "POST" });
    expect(repeated.status).toBe(201);
    const repeatedBody = (await repeated.json()) as { engagement: Engagement };
    expect(repeatedBody.engagement.id).not.toBe(id);
    expect(repeatedBody.engagement.slug).toBe(firstBody.engagement.slug + "-2");
    expect(stores.listEngagements()).toHaveLength(3);
    expect(events.filter((event) => event.type === "engagement.updated")).toHaveLength(2);

    const listResponse = await api("/api/engagements");
    expect(listResponse.status).toBe(200);
    expect(((await listResponse.json()) as { engagements: Engagement[] }).engagements).toHaveLength(3);

    const snapshotResponse = await api(`/api/engagements/${id}/snapshot`);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = (await snapshotResponse.json()) as {
      assets: unknown[];
      findings: unknown[];
      evidence: unknown[];
      exploration: unknown[];
      methodology: unknown[];
      notes: unknown[];
    };
    expect(snapshot.assets).toHaveLength(7);
    expect(snapshot.findings).toHaveLength(4);
    expect(snapshot.evidence).toHaveLength(5);
    expect(snapshot.exploration).toHaveLength(3);
    expect(snapshot.methodology).toHaveLength(DEFAULT_METHODOLOGY_ITEMS.length);
    expect(snapshot.notes).toHaveLength(3);

    const evidenceResponse = await api(`/api/engagements/${id}/evidence`);
    const evidenceBody = (await evidenceResponse.json()) as { chainValid: boolean; evidence: unknown[] };
    expect(evidenceBody.chainValid).toBe(true);
    expect(evidenceBody.evidence).toHaveLength(5);
    expect(stores.verifyEvidenceChain(id)).toEqual({ valid: true, count: 5 });

    const markdownResponse = await api(`/api/engagements/${id}/report?format=markdown`);
    const markdown = ((await markdownResponse.json()) as { content: string }).content;
    expect(markdown).toContain("Total findings: **3**");
    expect(markdown).toContain("| Critical | 1 |");
    expect(markdown).toContain("| High | 1 |");
    expect(markdown).toContain("| Medium | 1 |");
    expect(markdown).toContain("| Low | 0 |");
    expect(markdown).toContain("**Steps to Reproduce**");
    expect(markdown).toContain("**Evidence**");

    const jsonResponse = await api(`/api/engagements/${id}/report?format=json`);
    const report = JSON.parse(((await jsonResponse.json()) as { content: string }).content) as {
      engagement: Engagement;
      findings: unknown[];
      evidence: unknown[];
    };
    expect(report.engagement.id).toBe(id);
    expect(report.findings).toHaveLength(3);
    expect(report.evidence).toHaveLength(5);

    const hackerOneResponse = await api(`/api/engagements/${id}/report?format=hackerone`);
    const hackerOne = ((await hackerOneResponse.json()) as { content: string }).content;
    expect(hackerOne).toContain("Synthetic IDOR");
    expect(hackerOne).toContain("missing browser security headers");
    expect(hackerOne).toContain("long-lived sample session token");
    expect(hackerOne).not.toContain("verbose error detail");

    const sarifResponse = await api(`/api/engagements/${id}/report?format=sarif`);
    const sarif = JSON.parse(((await sarifResponse.json()) as { content: string }).content) as {
      version: string;
      runs: Array<{ tool: { driver: { rules: unknown[] } }; results: unknown[] }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]?.tool.driver.rules).toHaveLength(3);
    expect(sarif.runs[0]?.results).toHaveLength(3);

    const unrelatedReportResponse = await api(`/api/engagements/${unrelated.id}/report?format=json`);
    const unrelatedReport = JSON.parse(((await unrelatedReportResponse.json()) as { content: string }).content) as {
      findings: unknown[];
      evidence: unknown[];
    };
    expect(unrelatedReport.findings).toHaveLength(1);
    expect(unrelatedReport.evidence).toHaveLength(0);
    expect(JSON.stringify(unrelatedReport)).not.toContain(SAMPLE_ENGAGEMENT_NAME);
  });

  test("denies viewers and engagement-scoped operators without seeding", async () => {
    const viewer = stores.tokens.createAccessToken({ label: "sample-viewer", role: "viewer" });
    const viewerResponse = await api("/api/engagements/sample", viewer.rawToken, { method: "POST" });
    expect(viewerResponse.status).toBe(403);
    expect(await viewerResponse.json()).toEqual({ error: "Forbidden: viewer token is read-only" });

    const scoped = stores.tokens.createAccessToken({
      label: "scoped-sample-operator",
      role: "operator",
      engagementId: "eng_some_other_fixture",
    });
    const scopedResponse = await api("/api/engagements/sample", scoped.rawToken, { method: "POST" });
    expect(scopedResponse.status).toBe(403);
    expect(await scopedResponse.json()).toEqual({ error: "Forbidden: install-wide action requires an unscoped token" });

    const sessionResponse = await api("/api/engagements/sample", "session-fixture-token", { method: "POST" });
    expect(sessionResponse.status).toBe(403);
    expect(await sessionResponse.json()).toEqual({ error: "Forbidden: install-wide action requires an unscoped token" });

    expect(stores.listEngagements()).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});
