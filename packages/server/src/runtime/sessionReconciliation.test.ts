import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import { migrateSchema } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { SessionManager, type SessionTurnResult } from "./sessionManager.ts";

describe("node session reconciliation glue", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "riftor-reconcile-test-"));
  const db = new Database(":memory:");
  migrateSchema(db);
  const stores = new RiftorStores(db, tmpDir);
  const wsHub = { broadcast: () => {} } as unknown as WsHub;
  const config = { dataDir: tmpDir, port: 0 } as unknown as RiftorConfig;
  const sm = new SessionManager(stores, wsHub, config);

  const engagement = stores.createEngagement({
    name: "Reconcile Engagement",
    scope: { target: "reconcile.test", inScope: ["reconcile.test"], outOfScope: [], mode: "strict" },
  });
  const machine = stores.addMachine({ name: "reconcile-node", kind: "remote_daemon" });

  function newSession(title: string) {
    return stores.createSessionRecord({
      engagementId: engagement.id,
      machineId: machine.id,
      provider: "pi",
      role: "red_teamer",
      title,
      workdir: "/tmp",
    });
  }

  function adoptRuntime(sessionId: string): void {
    const rt = { kind: "remote_node", machineId: machine.id, lastTurnError: null, lastCompletedResult: null };
    (sm as unknown as { runtimes: Map<string, unknown> }).runtimes.set(sessionId, rt);
  }

  function waitForTurn(sessionId: string): SessionTurnResult[] {
    const results: SessionTurnResult[] = [];
    sm.onSessionIdle(sessionId, (result) => results.push(result));
    return results;
  }

  function reconcile(result: {
    machineId: string;
    reattachedSessionIds: string[];
    lostSessionIds: string[];
  }) {
    (sm as unknown as { handleSessionsReconciled: (r: typeof result) => void }).handleSessionsReconciled(result);
  }

  afterAll(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("lost sessions are torn down, their approvals expired, and idle waiters released", () => {
    const session = newSession("Lost session");
    adoptRuntime(session.id);
    const results = waitForTurn(session.id);
    const approval = stores.createApproval({
      engagementId: engagement.id,
      sessionId: session.id,
      machineId: machine.id,
      kind: "out_of_scope",
      title: "Gate",
      message: "Pending on a lost session",
    });

    reconcile({ machineId: machine.id, reattachedSessionIds: [], lostSessionIds: [session.id] });

    expect(results).toEqual([{ ok: false, error: "the agent is no longer running on its node" }]);
    expect((sm as unknown as { runtimes: Map<string, unknown> }).runtimes.has(session.id)).toBe(false);
    expect(stores.getApproval(approval.id)?.status).toBe("expired");
  });

  test("a waiter doesn't need a runtime if the node may still be running the session, as after a restart", () => {
    const session = newSession("Not back yet");
    stores.updateSessionState(session.id, { status: "working", connectionWarning: "machine_offline" });
    const lost = waitForTurn(session.id);
    expect(lost).toEqual([]);
    reconcile({ machineId: machine.id, reattachedSessionIds: [], lostSessionIds: [session.id] });
    expect(lost).toHaveLength(1);

    const stopped = waitForTurn(session.id);
    sm.stopSession(session.id);
    expect(stopped).toEqual([{ ok: false, error: "the session was stopped" }]);
    expect(waitForTurn(session.id)).toEqual([{ ok: false, error: "the session was stopped" }]);
  });

  test("reattached sessions are re-adopted so incoming frames are accepted", () => {
    const session = newSession("Reattached session");
    (sm as unknown as { retiredRuntimeSessions: Set<string> }).retiredRuntimeSessions.add(session.id);

    reconcile({ machineId: machine.id, reattachedSessionIds: [session.id], lostSessionIds: [] });

    expect((sm as unknown as { runtimes: Map<string, unknown> }).runtimes.has(session.id)).toBe(true);
    expect((sm as unknown as { retiredRuntimeSessions: Set<string> }).retiredRuntimeSessions.has(session.id)).toBe(false);
  });

  test("an older node also reports when an agent has stopped, but goes on by itself", () => {
    const session = newSession("Goes on");
    adoptRuntime(session.id);
    stores.updateSessionState(session.id, { status: "working" });
    const results = waitForTurn(session.id);
    const report = (frame: object) => (sm as unknown as { handlePiFrame(id: string, frame: object): void }).handlePiFrame(session.id, frame);
    for (const more of [{ willRetry: true }, { yielded: false }]) report({ type: "agent_end", ...more });
    expect(results).toEqual([]);
    expect(stores.getSession(session.id)?.status).toBe("working");
    report({ type: "agent_end", willRetry: false });
    expect(results).toEqual([{ ok: true }]);
  });

  test("reattached terminal sessions are not re-adopted", () => {
    const session = newSession("Settled session");
    stores.updateSessionState(session.id, { status: "settled" });

    reconcile({ machineId: machine.id, reattachedSessionIds: [session.id], lostSessionIds: [] });

    expect((sm as unknown as { runtimes: Map<string, unknown> }).runtimes.has(session.id)).toBe(false);
  });
});
