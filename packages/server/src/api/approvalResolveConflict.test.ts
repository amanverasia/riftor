import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "@riftor/contracts";
import { WsHub } from "./wsHub.ts";
import { loadConfig } from "../config.ts";
import { migrateSchema, openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { ApprovalDeliveryError } from "../runtime/approvalErrors.ts";
import { SessionManager } from "../runtime/sessionManager.ts";

describe("stores.resolveApproval pending guard", () => {
  test("second resolve returns null and leaves the first decision untouched", () => {
    const db = new Database(":memory:");
    migrateSchema(db);
    const stores = new RiftorStores(db, join(tmpdir(), "riftor-resolve-guard-test"));
    const eng = stores.createEngagement({
      name: "Resolve Guard",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const approval = stores.createApproval({
      engagementId: eng.id,
      sessionId: "ses_guard",
      machineId: "mch_local",
      kind: "agent_confirm",
      title: "Confirm?",
      message: "confirm?",
    });

    const first = stores.resolveApproval(approval.id, "approved", "first note", "first-value", "Alice");
    expect(first?.status).toBe("approved");
    expect(first?.decisionNote).toBe("first note");
    expect(first?.responseValue).toBe("first-value");
    expect(first?.resolvedBy).toBe("Alice");
    const firstResolvedAt = first?.resolvedAt;

    // Re-resolving must not overwrite status/note/response/reviewer (and must
    // not null response_value_json).
    const second = stores.resolveApproval(approval.id, "denied", "second note", undefined, "Bob");
    expect(second).toBeNull();

    const stored = stores.getApproval(approval.id)!;
    expect(stored.status).toBe("approved");
    expect(stored.decisionNote).toBe("first note");
    expect(stored.responseValue).toBe("first-value");
    expect(stored.resolvedBy).toBe("Alice");
    expect(stored.resolvedAt).toBe(firstResolvedAt);

    // Expiry racing after a decision likewise changes nothing.
    expect(stores.resolveApproval(approval.id, "expired", "too late")).toBeNull();
    expect(stores.getApproval(approval.id)?.status).toBe("approved");

    // Unknown ids also report "no change".
    expect(stores.resolveApproval("apr_missing", "approved")).toBeNull();
    db.close();
  });
});

describe("SessionManager.resolveApproval conflict", () => {
  test("resolving an already-resolved approval throws 409 without overwriting it", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "riftor-resolve-conflict-test-"));
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    const stores = new RiftorStores(db, tmpDir);
    const wsHub = new WsHub();
    const sessionManager = new SessionManager(stores, wsHub, config);
    try {
      const eng = stores.createEngagement({
        name: "Conflict",
        scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
      });
      const approval = stores.createApproval({
        engagementId: eng.id,
        sessionId: "ses_conflict",
        machineId: "mch_local",
        kind: "out_of_scope",
        title: "Allow?",
        message: "allow?",
      });

      const resolved = sessionManager.resolveApproval(approval.id, {
        approved: true,
        value: "v1",
        note: "ok",
        resolvedBy: "Alice",
      });
      expect(resolved.status).toBe("approved");

      let caught: unknown;
      try {
        sessionManager.resolveApproval(approval.id, { approved: false, note: "changed", resolvedBy: "Bob" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApprovalDeliveryError);
      expect((caught as ApprovalDeliveryError).statusCode).toBe(409);
      expect((caught as ApprovalDeliveryError).approval?.status).toBe("approved");

      const stored = stores.getApproval(approval.id)!;
      expect(stored.status).toBe("approved");
      expect(stored.decisionNote).toBe("ok");
      expect(stored.responseValue).toBe("v1");
      expect(stored.resolvedBy).toBe("Alice");
    } finally {
      sessionManager.shutdown();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/approvals/:id/resolve conflict (integration)", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-resolve-route-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1", telemetry: false });
  }, 30_000);

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function resolveRoute(approvalId: string, body: Record<string, unknown>) {
    const res = await fetch(`${srv.url}/api/approvals/${approvalId}/resolve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => ({}))) as { error?: string; approval?: ApprovalRequest };
    return { status: res.status, payload };
  }

  test("concurrent resolutions commit one decision and return 409 for the other", async () => {
    const eng = srv.stores.createEngagement({
      name: "Route Conflict",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const approval = srv.stores.createApproval({
      engagementId: eng.id,
      sessionId: "ses_route_conflict",
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "Allow host?",
      message: "allow?",
    });

    const decisions = [
      { approved: true, value: "keep-me", note: "approved note" },
      { approved: false, value: "deny-value", note: "denied note" },
    ];
    const results = await Promise.all(decisions.map((decision) => resolveRoute(approval.id, decision)));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.payload.error).toContain("already resolved");

    const winner = decisions[results.findIndex((result) => result.status === 200)]!;
    const stored = srv.stores.getApproval(approval.id)!;
    expect(stored.status).toBe(winner.approved ? "approved" : "denied");
    expect(stored.decisionNote).toBe(winner.note);
    expect(stored.responseValue).toBe(winner.value);
  });
});
