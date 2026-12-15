import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityPage, ApprovalRequest, Engagement } from "@riftor/contracts";
import { migrateSchema } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

const LEGACY_APPROVALS_SCHEMA = `
  CREATE TABLE engagements (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active',
    scope_json TEXT NOT NULL,
    noise_profile TEXT NOT NULL DEFAULT 'balanced',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    engagement_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    options_json TEXT,
    rpc_request_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    decision_note TEXT,
    response_value_json TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
`;

describe("Approval actor attribution", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagement: Engagement;
  let sessionId: string;
  let operatorToken: string;
  let viewerToken: string;
  let sessionToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-approval-attr-test-"));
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
    engagement = srv.stores.createEngagement({
      name: "Approval Attribution Engagement",
      scope: { target: "approvals.test", inScope: ["approvals.test"], outOfScope: [], mode: "strict" },
    });

    operatorToken = srv.stores.tokens.createAccessToken({
      label: "Gate Operator",
      role: "operator",
      engagementId: engagement.id,
    }).rawToken;
    viewerToken = srv.stores.tokens.createAccessToken({
      label: "Gate Viewer",
      role: "viewer",
      engagementId: engagement.id,
    }).rawToken;

    const session = await srv.sessionManager.createSession({
      engagementId: engagement.id,
      title: "Approval attribution session",
      customCommand: { command: process.env.NODE || "node", args: [mockScriptPath] },
    });
    sessionId = session.id;
    for (let attempt = 0; attempt < 100 && !existsSync(tokenPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sessionToken = readFileSync(tokenPath, "utf8");
  });

  afterAll(() => {
    srv.sessionManager.stopSession(sessionId);
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, init: RequestInit = {}, token = srv.config.authToken) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  }

  test("idempotently migrates approvals table to add resolved_by", () => {
    const db = new Database(":memory:");
    db.exec(LEGACY_APPROVALS_SCHEMA);
    db.query(
      `INSERT INTO engagements (id, name, slug, scope_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("eng_legacy", "Legacy", "legacy", "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    db.query(
      `INSERT INTO approvals (id, engagement_id, session_id, machine_id, kind, title, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("apr_legacy", "eng_legacy", "ses_legacy", "mch_local", "out_of_scope", "Legacy gate", "msg", "2026-01-01T00:00:00Z");

    migrateSchema(db);
    migrateSchema(db);

    const cols = db.query("PRAGMA table_info(approvals)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "resolved_by")).toBe(true);

    const stores = new RiftorStores(db, tmpDir);
    expect(stores.getApproval("apr_legacy")?.resolvedBy).toBeUndefined();
    const resolved = stores.resolveApproval("apr_legacy", "approved", "checked", undefined, "Migrated Op");
    expect(resolved?.resolvedBy).toBe("Migrated Op");
    db.close();
  });

  test("attributes master token approvals to Operator (Master) in approval and activity", async () => {
    const apr = srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: "ses_master",
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Run masscan on approvals.test?",
      message: "masscan approvals.test",
    });

    const res = await api(`/api/approvals/${apr.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ approved: true, note: "Looks fine" }),
    });
    expect(res.status).toBe(200);
    const { approval } = (await res.json()) as { approval: ApprovalRequest };
    expect(approval.resolvedBy).toBe("Operator (Master)");

    const actRes = await api(`/api/engagements/${engagement.id}/activity?type=approval.resolved`);
    const page = (await actRes.json()) as ActivityPage;
    const ev = page.events.find((e) => e.targetId === apr.id);
    expect(ev).toBeDefined();
    expect(ev!.actor).toBe("Operator (Master)");
    expect(ev!.actorKind).toBe("operator");
  });

  test("attributes scoped operator approvals to principal label and ignores forged resolvedBy", async () => {
    const apr = srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: "ses_op",
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "Allow extra.approvals.test?",
      message: "curl https://extra.approvals.test",
    });

    const res = await api(
      `/api/approvals/${apr.id}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ approved: false, note: "Out of scope", resolvedBy: "Spoofed" }),
      },
      operatorToken,
    );
    expect(res.status).toBe(200);
    const { approval } = (await res.json()) as { approval: ApprovalRequest };
    expect(approval.resolvedBy).toBe("Gate Operator");

    const actRes = await api(`/api/engagements/${engagement.id}/activity?type=approval.resolved`);
    const page = (await actRes.json()) as ActivityPage;
    const ev = page.events.find((e) => e.targetId === apr.id);
    expect(ev).toBeDefined();
    expect(ev!.actor).toBe("Gate Operator");
    expect(ev!.actorKind).toBe("operator");
  });

  test("attributes expired approvals to Riftor and falls back to Operator when resolvedBy is absent", async () => {
    const expired = srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: "ses_exp",
      machineId: "mch_local",
      kind: "agent_confirm",
      title: "Expired prompt",
      message: "confirm?",
    });
    const resolvedExpired = srv.stores.resolveApproval(expired.id, "expired")!;
    srv.wsHub.broadcast({ type: "approval.resolved", approval: resolvedExpired });

    const fallback = srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: "ses_fb",
      machineId: "mch_local",
      kind: "agent_confirm",
      title: "Legacy broadcast prompt",
      message: "confirm?",
    });
    srv.wsHub.broadcast({ type: "approval.resolved", approval: { ...fallback, status: "approved" } });

    const actRes = await api(`/api/engagements/${engagement.id}/activity?type=approval.resolved`);
    const page = (await actRes.json()) as ActivityPage;
    expect(page.events.find((e) => e.targetId === expired.id)).toMatchObject({
      actor: "Riftor",
      actorKind: "system",
    });
    expect(page.events.find((e) => e.targetId === fallback.id)).toMatchObject({
      actor: "Operator",
      actorKind: "operator",
    });
  });

  test("rejects approval resolution from viewer and session tokens with 403", async () => {
    const apr = srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: "ses_rbac",
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "RBAC gate",
      message: "curl https://other.test",
    });

    const viewerRes = await api(
      `/api/approvals/${apr.id}/resolve`,
      { method: "POST", body: JSON.stringify({ approved: true }) },
      viewerToken,
    );
    expect(viewerRes.status).toBe(403);

    const sessionRes = await api(
      `/api/approvals/${apr.id}/resolve`,
      { method: "POST", body: JSON.stringify({ approved: true }) },
      sessionToken,
    );
    expect(sessionRes.status).toBe(403);
    expect(srv.stores.getApproval(apr.id)?.status).toBe("pending");
  });
});
