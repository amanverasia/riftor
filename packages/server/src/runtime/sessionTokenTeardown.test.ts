import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { SessionManager } from "./sessionManager.ts";

describe("session token revocation without a live runtime (#330)", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let sessionManager: SessionManager;
  let engagementId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-session-token-test-"));
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    stores = new RiftorStores(openDatabase(config.dbPath), tmpDir);
    sessionManager = new SessionManager(stores, new WsHub(), config);
    engagementId = stores.createEngagement({
      name: "Token Teardown",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    }).id;
  });

  afterEach(() => {
    sessionManager.shutdown();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function sessionWithToken(token: string): string {
    const session = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Token session",
      workdir: tmpDir,
    });
    stores.updateSessionState(session.id, { status: "idle" });
    stores.tokens.saveSessionToken(session.id, token);
    return session.id;
  }

  test("restart -> cache -> stop without runtime revokes the token", () => {
    const token = "synthetic-session-token-stop";
    const sessionId = sessionWithToken(token);
    // First use after a restart caches the persisted token; no runtime exists.
    expect(sessionManager.verifySessionToken(token)?.sessionId).toBe(sessionId);
    sessionManager.stopSession(sessionId);
    expect(sessionManager.verifySessionToken(token)).toBeNull();
    expect(stores.tokens.findTokenSession(token)).toBeNull();
  });

  test("archive without runtime revokes the token", () => {
    const token = "synthetic-session-token-archive";
    const sessionId = sessionWithToken(token);
    expect(sessionManager.verifySessionToken(token)?.sessionId).toBe(sessionId);
    sessionManager.archiveSession(sessionId);
    expect(sessionManager.verifySessionToken(token)).toBeNull();
    expect(stores.tokens.findTokenSession(token)).toBeNull();
  });

  test("cached token is rechecked: terminal status evicts it", () => {
    const token = "synthetic-session-token-terminal";
    const sessionId = sessionWithToken(token);
    expect(sessionManager.verifySessionToken(token)?.sessionId).toBe(sessionId);
    stores.updateSessionState(sessionId, { status: "stopped" });
    expect(sessionManager.verifySessionToken(token)).toBeNull();
  });

  test("cached token is rechecked: DB revocation evicts it", () => {
    const token = "synthetic-session-token-revoked";
    const sessionId = sessionWithToken(token);
    expect(sessionManager.verifySessionToken(token)?.sessionId).toBe(sessionId);
    stores.tokens.deleteSessionToken(sessionId);
    expect(sessionManager.verifySessionToken(token)).toBeNull();
  });
});
