import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { migrateSchema, openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";

const LEGACY_FINDINGS_SCHEMA = `
  CREATE TABLE findings (
    id TEXT PRIMARY KEY,
    engagement_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    severity TEXT NOT NULL,
    confidence TEXT NOT NULL DEFAULT 'medium',
    status TEXT NOT NULL DEFAULT 'open',
    description TEXT NOT NULL DEFAULT '',
    endpoint TEXT,
    steps_json TEXT NOT NULL DEFAULT '[]',
    impact TEXT NOT NULL DEFAULT '',
    remediation TEXT,
    cvss TEXT,
    cwe TEXT,
    references_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    asset_ids_json TEXT NOT NULL DEFAULT '[]',
    evidence_ids_json TEXT NOT NULL DEFAULT '[]',
    created_by_session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

describe("Finding human review workflow", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagementId: string;
  let sessionId: string;
  let sessionToken: string;
  let operatorToken: string;
  let viewerToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-finding-review-test-"));
    const tokenPath = join(tmpDir, "session-token");
    const mockScriptPath = join(tmpDir, "mock-session-agent.cjs");
    writeFileSync(
      mockScriptPath,
      `
        const fs = require("node:fs");
        const readline = require("node:readline");
        fs.writeFileSync(${JSON.stringify(tokenPath)}, process.env.RIFTOR_SESSION_TOKEN, { mode: 0o600 });
        process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.type === "get_state") {
            process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
          }
        });
      `,
      { mode: 0o600 },
    );

    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const engagement = srv.stores.createEngagement({
      name: "Finding Review Test",
      scope: { target: "review.test", inScope: ["review.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = engagement.id;
    const session = await srv.sessionManager.createSession({
      engagementId,
      title: "Finding review test session",
      customCommand: { command: process.env.NODE || "node", args: [mockScriptPath] },
    });
    sessionId = session.id;
    for (let attempt = 0; attempt < 100 && !existsSync(tokenPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sessionToken = readFileSync(tokenPath, "utf8");
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Review Operator", role: "operator" }).rawToken;
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Review Viewer", role: "viewer" }).rawToken;
  }, 20_000);

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, token: string, init: RequestInit = {}) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  async function createFinding(token: string, body: Record<string, unknown>) {
    const response = await api(`/api/engagements/${engagementId}/findings`, token, {
      method: "POST",
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { finding: Finding }).finding;
  }

  test("defaults agent findings to needs_review and blocks session self-approval on POST and PATCH", async () => {
    const finding = await createFinding(sessionToken, { title: "Agent submitted finding" });
    expect(finding.reviewState).toBe("needs_review");
    expect(finding.createdBySessionId).toBe(sessionId);
    expect(finding.reviewedBy).toBeUndefined();
    expect(finding.reviewedAt).toBeUndefined();

    const forgedPostResponse = await api(`/api/engagements/${engagementId}/findings`, sessionToken, {
      method: "POST",
      body: JSON.stringify({
        title: "Agent approval attempt",
        reviewState: "approved",
        reviewedBy: "Forged Human",
        reviewedAt: "1970-01-01T00:00:00.000Z",
        reviewRationale: "Self approval",
      }),
    });
    expect(forgedPostResponse.status).toBe(201);
    const submitted = ((await forgedPostResponse.json()) as { finding: Finding }).finding;
    expect(submitted.reviewState).toBe("needs_review");
    expect(submitted.reviewRationale).toBeUndefined();
    expect(submitted.reviewedBy).toBeUndefined();
    expect(submitted.reviewedAt).toBeUndefined();

    const patchResponse = await api(`/api/engagements/${engagementId}/findings/${finding.id}`, sessionToken, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: "approved", reviewRationale: "Self approval" }),
    });
    expect(patchResponse.status).toBe(403);
    expect(srv.stores.listFindings(engagementId).find((item) => item.id === finding.id)?.reviewState).toBe(
      "needs_review",
    );

    const statusResponse = await api(`/api/engagements/${engagementId}/findings/${finding.id}`, sessionToken, {
      method: "PATCH",
      body: JSON.stringify({
        status: "confirmed",
        reviewedBy: "Forged Human",
        reviewedAt: "1970-01-01T00:00:00.000Z",
      }),
    });
    expect(statusResponse.status).toBe(200);
    const statusFinding = ((await statusResponse.json()) as { finding: Finding }).finding;
    expect(statusFinding.status).toBe("confirmed");
    expect(statusFinding.reviewState).toBe("needs_review");
    expect(statusFinding.reviewedBy).toBeUndefined();
    expect(statusFinding.reviewedAt).toBeUndefined();

    const reviewedByHuman = await createFinding(operatorToken, { title: "Human attribution protection target" });
    const forgedAttributionResponse = await api(
      `/api/engagements/${engagementId}/findings/${reviewedByHuman.id}`,
      sessionToken,
      {
        method: "PATCH",
        body: JSON.stringify({
          status: "fixed",
          reviewedBy: "Session Forgery",
          reviewedAt: "1970-01-01T00:00:00.000Z",
        }),
      },
    );
    // #137: a session token may not modify an approved, operator-created finding at
    // all, so the forged attribution/status PATCH is rejected outright and the
    // stored finding (including its human attribution) is unchanged.
    expect(forgedAttributionResponse.status).toBe(403);
    const forgedAttribution = srv.stores.getFinding(reviewedByHuman.id, engagementId)!;
    expect(forgedAttribution.status).toBe(reviewedByHuman.status);
    expect(forgedAttribution.reviewState).toBe("approved");
    expect(forgedAttribution.reviewedBy).toBe("Review Operator");
    expect(forgedAttribution.reviewedAt).toBe(reviewedByHuman.reviewedAt);
  });

  test("treats principal-created findings with session provenance as agent-created", async () => {
    const finding = await createFinding(operatorToken, {
      title: "Operator relayed agent finding",
      createdBySessionId: sessionId,
      reviewedBy: "Forged Human",
      reviewedAt: "1970-01-01T00:00:00.000Z",
    });
    expect(finding.reviewState).toBe("needs_review");
    expect(finding.createdBySessionId).toBe(sessionId);
    expect(finding.reviewedBy).toBeUndefined();
    expect(finding.reviewedAt).toBeUndefined();

    const forgedPostResponse = await api(`/api/engagements/${engagementId}/findings`, operatorToken, {
      method: "POST",
      body: JSON.stringify({
        title: "Provenance approval attempt",
        createdBySessionId: sessionId,
        reviewState: "approved",
      }),
    });
    expect(forgedPostResponse.status).toBe(201);
    expect(((await forgedPostResponse.json()) as { finding: Finding }).finding.reviewState).toBe("needs_review");
  });

  test("defaults human-created findings to approved with server-side attribution", async () => {
    const requestedAt = Date.now();
    const finding = await createFinding(operatorToken, {
      title: "Human documented finding",
      reviewedBy: "Forged Human",
      reviewedAt: "1970-01-01T00:00:00.000Z",
    });
    expect(finding.reviewState).toBe("approved");
    expect(finding.reviewedBy).toBe("Review Operator");
    expect(Date.parse(finding.reviewedAt!)).toBeGreaterThanOrEqual(requestedAt);
    expect(finding.createdBySessionId).toBeUndefined();
  });

  test("keeps review independent of remediation status and broadcasts review updates", async () => {
    const finding = await createFinding(operatorToken, {
      title: "Review and remediation lifecycle",
      reviewState: "rejected",
      reviewRationale: "Initial rationale",
    });
    expect(finding.reviewState).toBe("rejected");
    expect(finding.reviewedBy).toBe("Review Operator");

    const ws = new WebSocket(`${srv.url.replace("http://", "ws://")}/ws?token=${srv.config.authToken}`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (event) => reject(event);
    });
    const reviewEvent = new Promise<Finding>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for finding.upserted")), 2_000);
      ws.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as { type: string; finding?: Finding };
        if (message.type === "finding.upserted" && message.finding?.id === finding.id) {
          clearTimeout(timeout);
          resolve(message.finding);
        }
      };
    });

    const beforeReview = Date.now();
    const reviewResponse = await api(`/api/engagements/${engagementId}/findings/${finding.id}`, operatorToken, {
      method: "PATCH",
      body: JSON.stringify({
        reviewState: "needs_more_evidence",
        reviewRationale: "Please attach the application response",
        status: "confirmed",
        reviewedBy: "Forged Human",
        reviewedAt: "1970-01-01T00:00:00.000Z",
      }),
    });
    expect(reviewResponse.status).toBe(200);
    const reviewed = ((await reviewResponse.json()) as { finding: Finding }).finding;
    expect(reviewed.reviewState).toBe("needs_more_evidence");
    expect(reviewed.reviewRationale).toBe("Please attach the application response");
    expect(reviewed.reviewedBy).toBe("Review Operator");
    expect(Date.parse(reviewed.reviewedAt!)).toBeGreaterThanOrEqual(beforeReview);
    expect(reviewed.status).toBe("confirmed");
    expect((await reviewEvent).reviewState).toBe("needs_more_evidence");
    ws.close();

    const statusResponse = await api(`/api/engagements/${engagementId}/findings/${finding.id}`, operatorToken, {
      method: "PATCH",
      body: JSON.stringify({ status: "fixed" }),
    });
    const fixed = ((await statusResponse.json()) as { finding: Finding }).finding;
    expect(fixed.status).toBe("fixed");
    expect(fixed.reviewState).toBe(reviewed.reviewState);
    expect(fixed.reviewRationale).toBe(reviewed.reviewRationale);
    expect(fixed.reviewedBy).toBe(reviewed.reviewedBy);
    expect(fixed.reviewedAt).toBe(reviewed.reviewedAt);
  });

  test("preserves approved and operator-created findings against session edits and evidence links", async () => {
    const patch = (findingId: string, token: string, body: Record<string, unknown>) =>
      api(`/api/engagements/${engagementId}/findings/${findingId}`, token, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    const approved = await createFinding(operatorToken, {
      title: "Approved content target",
      severity: "medium",
      reviewRationale: "Reproduced by hand",
    });
    expect(approved.reviewState).toBe("approved");

    // #137: session tokens may not modify approved findings at all (previously a
    // session PATCH could rewrite an approved finding and send it back to review).
    const sameValue = await patch(approved.id, sessionToken, { severity: "medium", tags: ["retested"] });
    expect(sameValue.status).toBe(403);
    const afterSameValue = srv.stores.getFinding(approved.id, engagementId)!;
    expect(afterSameValue.reviewState).toBe("approved");
    expect(afterSameValue.tags).toEqual([]);

    const edited = await patch(approved.id, sessionToken, { severity: "critical", description: "Agent rewrite" });
    expect(edited.status).toBe(403);
    const afterEdit = srv.stores.getFinding(approved.id, engagementId)!;
    expect(afterEdit.severity).toBe("medium");
    expect(afterEdit.reviewState).toBe("approved");
    expect(afterEdit.reviewedBy).toBe("Review Operator");

    const humanApproved = await createFinding(operatorToken, { title: "Human edit target" });
    const humanEdit = await patch(humanApproved.id, operatorToken, { severity: "high" });
    expect(((await humanEdit.json()) as { finding: Finding }).finding.reviewState).toBe("approved");

    const rejected = await createFinding(operatorToken, { title: "Rejected target", reviewState: "rejected" });
    const rejectedEdit = await patch(rejected.id, sessionToken, { description: "Agent retry" });
    expect(rejectedEdit.status).toBe(403);
    const afterRejectedEdit = srv.stores.getFinding(rejected.id, engagementId)!;
    expect(afterRejectedEdit.reviewState).toBe("rejected");
    expect(afterRejectedEdit.description).toBe("");

    const evidenceTarget = await createFinding(operatorToken, { title: "Evidence target" });
    const evidence = await api(`/api/engagements/${engagementId}/evidence`, sessionToken, {
      method: "POST",
      body: JSON.stringify({ kind: "command_output", title: "Agent follow-up receipt", findingId: evidenceTarget.id, content: "fixture" }),
    });
    expect(evidence.status).toBe(403);
    const afterEvidence = srv.stores.getFinding(evidenceTarget.id, engagementId)!;
    expect(afterEvidence.reviewState).toBe("approved");
    expect(afterEvidence.evidenceIds).toEqual([]);
  });

  test("records session evidence as agent evidence and drops stale rationales", async () => {
    const evidence = await api(`/api/engagements/${engagementId}/evidence`, sessionToken, {
      method: "POST",
      body: JSON.stringify({ kind: "command_output", title: "Agent receipt claiming manual", source: "manual", content: "fixture" }),
    });
    expect(evidence.status).toBe(201);
    expect(((await evidence.json()) as { evidence: { source: string } }).evidence.source).toBe("agent");
    const manual = await api(`/api/engagements/${engagementId}/evidence`, operatorToken, {
      method: "POST",
      body: JSON.stringify({ kind: "command_output", title: "Operator Caido export", source: "caido", content: "fixture" }),
    });
    expect(((await manual.json()) as { evidence: { source: string } }).evidence.source).toBe("caido");

    const finding = await createFinding(operatorToken, { title: "Rationale target", reviewRationale: "Looks valid" });
    const path = `/api/engagements/${engagementId}/findings/${finding.id}`;
    const rejected = await api(path, operatorToken, { method: "PATCH", body: JSON.stringify({ reviewState: "rejected" }) });
    const rejectedFinding = ((await rejected.json()) as { finding: Finding }).finding;
    expect(rejectedFinding.reviewState).toBe("rejected");
    expect(rejectedFinding.reviewRationale).toBeUndefined();
    const same = await api(path, operatorToken, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: "rejected", reviewRationale: "Out of scope host" }),
    });
    expect(((await same.json()) as { finding: Finding }).finding.reviewRationale).toBe("Out of scope host");
    const unchanged = await api(path, operatorToken, { method: "PATCH", body: JSON.stringify({ reviewState: "rejected" }) });
    expect(((await unchanged.json()) as { finding: Finding }).finding.reviewRationale).toBe("Out of scope host");
  });

  test("rejects invalid human review states and protects the rationale", async () => {
    const finding = await createFinding(operatorToken, {
      title: "Protected rationale",
      reviewRationale: "Reviewed by an operator",
    });
    const path = `/api/engagements/${engagementId}/findings/${finding.id}`;
    const invalid = await api(path, operatorToken, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: "unknown" }),
    });
    const sessionEdit = await api(path, sessionToken, {
      method: "PATCH",
      body: JSON.stringify({ reviewRationale: "Spoofed rationale" }),
    });
    expect(invalid.status).toBe(400);
    expect(sessionEdit.status).toBe(403);
    expect(srv.stores.listFindings(engagementId).find((item) => item.id === finding.id)).toEqual(finding);
  });

  test("returns 403 for viewer finding creation and review updates", async () => {
    const finding = await createFinding(operatorToken, { title: "Viewer protection target" });
    const postResponse = await api(`/api/engagements/${engagementId}/findings`, viewerToken, {
      method: "POST",
      body: JSON.stringify({ title: "Viewer mutation attempt", reviewState: "approved" }),
    });
    expect(postResponse.status).toBe(403);

    const patchResponse = await api(`/api/engagements/${engagementId}/findings/${finding.id}`, viewerToken, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: "rejected", reviewRationale: "Viewer mutation attempt" }),
    });
    expect(patchResponse.status).toBe(403);
    expect(srv.stores.listFindings(engagementId).find((item) => item.id === finding.id)?.reviewState).toBe("approved");
  });

  test("migrates legacy findings idempotently and preserves safe defaults for store callers", () => {
    const legacyPath = join(tmpDir, "legacy-findings.db");
    const legacy = new Database(legacyPath, { create: true });
    legacy.exec(LEGACY_FINDINGS_SCHEMA);
    legacy
      .query(
        `INSERT INTO findings (id, engagement_id, number, title, severity, confidence, status, description, steps_json, impact, references_json, tags_json, asset_ids_json, evidence_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "fnd_legacy",
        "eng_legacy",
        1,
        "Legacy finding",
        "medium",
        "medium",
        "open",
        "Created before review workflow",
        "[]",
        "Historical impact",
        "[]",
        "[]",
        "[]",
        "[]",
        "2025-01-01T00:00:00.000Z",
        "2025-01-01T00:00:00.000Z",
      );
    legacy.close();

    const db = openDatabase(legacyPath);
    migrateSchema(db);
    const stores = new RiftorStores(db, tmpDir);
    const migrated = stores.listFindings("eng_legacy")[0]!;
    expect(migrated.reviewState).toBe("needs_review");
    expect(migrated.reviewRationale).toBeUndefined();
    expect(migrated.reviewedBy).toBeUndefined();
    expect(migrated.reviewedAt).toBeUndefined();

    const columns = db.query("PRAGMA table_info(findings)").all() as Array<{ name: string; notnull: number; dflt_value: string | null }>;
    expect(columns.filter((column) => column.name === "review_state")).toHaveLength(1);
    expect(columns.find((column) => column.name === "review_state")?.dflt_value).toBe("'needs_review'");
    for (const name of ["review_rationale", "reviewed_by", "reviewed_at"]) {
      expect(columns.find((column) => column.name === name)?.notnull).toBe(0);
    }

    const storeFinding = stores.addFinding("eng_legacy", { title: "Existing store caller" }).finding;
    expect(storeFinding.reviewState).toBe("needs_review");
    db.close();
  });
});
