import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

/**
 * #138: a control-plane restart must not orphan sessions that are still
 * running on remote nodes. Startup leaves them waiting; the node's hello
 * reattaches the ones it still runs and retires the rest.
 */

const CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

function nodeSocket(tokenId: string) {
  const sent: string[] = [];
  const ws = {
    data: { kind: "node", tokenId, label: "kali-node" } as ServerWsData,
    send: (msg: string) => sent.push(msg),
    close: () => {},
  } as unknown as ServerWebSocket<ServerWsData>;
  return { ws, sent };
}

function hello(nodeHub: NodeHub, tokenId: string, machineId?: string, activeSessionIds?: string[]) {
  const sock = nodeSocket(tokenId);
  nodeHub.handleMessage(
    sock.ws,
    JSON.stringify({
      type: "node.hello",
      payload: { machineId, name: "kali-node", capabilities: CAPS, ...(activeSessionIds ? { activeSessionIds } : {}) },
    }),
  );
  const welcome = JSON.parse(sock.sent[0]!) as { machineId: string };
  return { ...sock, machineId: welcome.machineId };
}

describe("remote sessions survive a control-plane restart (#138)", () => {
  let tmpDir: string;
  let config: ReturnType<typeof loadConfig>;
  let stores: RiftorStores;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let engagementId: string;
  let tokenId: string;
  let machineId: string;

  /** Boot a control plane on the existing DB the way `startRiftorServer` does. */
  function boot(graceMs = 40) {
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    const waiting = stores.reconcileStaleOnStartup();
    const wsHub = new WsHub();
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub, { nodeDisconnectGraceMs: graceMs });
    sessionManager.awaitRemoteNodesAfterRestart(waiting);
    return waiting;
  }

  function shutdown() {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-restart-reattach-"));
    config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    boot();
    engagementId = stores.createEngagement({
      name: "Restart Reattach",
      scope: { target: "example.com", inScope: ["*.example.com"], outOfScope: [], mode: "strict" },
    }).id;
    tokenId = stores.tokens.createNodeToken({ label: "kali-node" }).record.id;
    machineId = hello(nodeHub, tokenId).machineId;
  });

  afterEach(() => {
    shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function remoteSession(title: string, status: "working" | "blocked" | "idle") {
    const ses = stores.createSessionRecord({ engagementId, machineId, provider: "omp", role: "recon", title, workdir: "/tmp/eng" });
    stores.updateSessionState(ses.id, { status });
    return ses.id;
  }

  test("startup keeps remote sessions and their approvals; local sessions still stop", () => {
    const remoteWorking = remoteSession("Remote working", "working");
    const remoteBlocked = remoteSession("Remote blocked", "blocked");
    const approval = stores.createApproval({
      engagementId,
      sessionId: remoteBlocked,
      machineId,
      kind: "out_of_scope",
      title: "Approve probe",
      message: "Host outside strict scope",
    });
    const local = stores.createSessionRecord({ engagementId, machineId: "mch_local", provider: "omp", role: "recon", title: "Local", workdir: "/tmp/eng" });
    stores.updateSessionState(local.id, { status: "working" });
    const idle = stores.createSessionRecord({ engagementId, machineId: "mch_local", provider: "omp", role: "recon", title: "Idle", workdir: "/tmp/eng" });
    stores.updateSessionState(idle.id, { status: "idle" });
    const localApproval = stores.createApproval({
      engagementId,
      sessionId: local.id,
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "Local approval",
      message: "m",
    });

    shutdown();
    const waiting = boot(10_000);

    expect(waiting).toEqual([machineId]);
    expect(stores.getSession(remoteWorking)!.status).toBe("working");
    expect(stores.getSession(remoteWorking)!.connectionWarning).toBe("machine_offline");
    expect(stores.getSession(remoteBlocked)!.status).toBe("blocked");
    expect(stores.getApproval(approval.id)!.status).toBe("pending");
    // Their agents ended with the server, whether they were working or not. Only these can be resumed.
    expect([local.id, idle.id].map((id) => stores.getSession(id)!.status)).toEqual(["stopped", "stopped"]);
    expect(stores.getApproval(localApproval.id)!.status).toBe("expired");
  });

  test("node hello reattaches the sessions it still runs and retires the rest", () => {
    const alive = remoteSession("Still running", "working");
    const gone = remoteSession("Gone", "blocked");
    const goneApproval = stores.createApproval({
      engagementId,
      sessionId: gone,
      machineId,
      kind: "out_of_scope",
      title: "Approve probe",
      message: "m",
    });

    shutdown();
    boot(10_000);
    const node = hello(nodeHub, tokenId, machineId, [alive]);

    const reattached = stores.getSession(alive)!;
    expect(reattached.status).toBe("working");
    expect(reattached.connectionWarning).toBeUndefined();
    expect(reattached.errorCategory).toBeUndefined();

    const lost = stores.getSession(gone)!;
    expect(lost.status).toBe("error");
    expect(lost.errorCategory).toBe("machine_offline");
    expect(stores.getApproval(goneApproval.id)!.status).toBe("expired");

    // Frames for the reattached session are accepted again (not dropped as
    // foreign): an exit frame from its own node now reaches the runtime.
    nodeHub.handleMessage(node.ws, JSON.stringify({ type: "node.session.exit", sessionId: alive, code: 0 }));
    expect(stores.getSession(alive)!.status).not.toBe("working");
  });

  test("escalates waiting sessions when the node does not return within the grace window", async () => {
    const waitingSession = remoteSession("Waiting", "working");
    shutdown();
    boot(30);
    expect(stores.getSession(waitingSession)!.status).toBe("working");
    await new Promise((r) => setTimeout(r, 80));
    const escalated = stores.getSession(waitingSession)!;
    expect(escalated.status).toBe("blocked");
    expect(escalated.connectionWarning).toBe("machine_offline");
    expect(escalated.errorCategory).toBe("machine_offline");
  });
});
