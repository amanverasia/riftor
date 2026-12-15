import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities, ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { startRiftorNodeDaemon, type NodeDaemonHandle } from "./nodeDaemon.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

function makeMockOmpShim(statsResponse: Record<string, unknown>): string {
  const statsJson = JSON.stringify(statsResponse);
  return `#!${process.execPath}
const readline = require("readline");
const STATS_RESPONSE = ${statsJson};
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { provider: "mock", id: "mock-remote" }, thinkingLevel: "medium" },
    }) + "\\n");
  } else if (msg.type === "get_session_stats") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_session_stats",
      ...STATS_RESPONSE,
    }) + "\\n");
  } else if (msg.type === "prompt" || msg.type === "steer") {
    const tag = msg.type === "steer" ? "STEER:" : "PROMPT:";
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: tag + msg.message }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

const TEST_CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: ["nmap"],
  wordlists: [],
  caidoDetected: false,
};

function createMockNodeSocket(tokenId: string, label: string, machineId?: string) {
  const sent: string[] = [];
  const ws = {
    data: { kind: "node", tokenId, label, machineId } as ServerWsData,
    send: (msg: string) => {
      sent.push(msg);
    },
    close: () => {},
  };
  return { ws: ws as unknown as ServerWebSocket<ServerWsData>, sent };
}

function connectMockNode(
  nodeHub: NodeHub,
  tokenId: string,
  machineId?: string,
  activeSessionIds?: string[],
) {
  const sock = createMockNodeSocket(tokenId, "kali-node", machineId);
  nodeHub.handleMessage(
    sock.ws,
    JSON.stringify({
      type: "node.hello",
      payload: {
        machineId,
        name: "kali-node",
        capabilities: TEST_CAPS,
        ...(activeSessionIds ? { activeSessionIds } : {}),
      },
    }),
  );
  const welcome = JSON.parse(sock.sent[0]!) as { type: string; machineId: string };
  return { ...sock, machineId: welcome.machineId };
}

describe("Remote node session stats", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        fn();
      } catch {
        // best-effort cleanup
      }
    }
  });

  async function startRemoteEnv(statsResponse: Record<string, unknown>) {
    const tmpDir = mkdtempSync(join(tmpdir(), "riftor-remote-stats-test-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const dataDir = join(tmpDir, "control-plane");
    const nodeWorkdir = join(tmpDir, "node-daemon");
    const remoteWorkdir = join(tmpDir, "remote-work");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(nodeWorkdir, { recursive: true });
    mkdirSync(remoteWorkdir, { recursive: true });

    const mockOmpPath = join(tmpDir, "mock-omp.cjs");
    writeFileSync(mockOmpPath, makeMockOmpShim(statsResponse), "utf8");
    chmodSync(mockOmpPath, 0o755);

    const srv: RiftorServerHandle = await startRiftorServer({ dataDir, port: 0, host: "127.0.0.1" });
    cleanups.push(() => srv.stop());

    const { rawToken } = srv.stores.tokens.createNodeToken({ label: "stats-node" });
    const daemon: NodeDaemonHandle = await startRiftorNodeDaemon({
      controlPlaneUrl: srv.url,
      token: rawToken,
      name: "stats-node",
      workdir: nodeWorkdir,
      heartbeatMs: 5_000,
    });
    cleanups.push(() => daemon.stop());

    const nodeMachineId = await daemon.waitConnected(10_000);
    const remoteMachine = srv.stores.getMachine(nodeMachineId)!;
    srv.stores.updateMachineProbe(nodeMachineId, "online", {
      ...remoteMachine.capabilities,
      providers: { ...remoteMachine.capabilities.providers, omp: mockOmpPath },
    });

    return { srv, daemon, nodeMachineId, remoteWorkdir };
  }

  test("forwards remote get_session_stats over /ws/node and triggers budget enforcement", async () => {
    const { srv, nodeMachineId, remoteWorkdir } = await startRemoteEnv({
      success: true,
      data: {
        tokens: { input: 1500, output: 400, cacheRead: 200, cacheWrite: 0, total: 2100 },
        cost: 1.4,
      },
    });

    const broadcasts: ServerWsEvent[] = [];
    const origBroadcast = srv.wsHub.broadcast.bind(srv.wsHub);
    srv.wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };

    const eng = srv.stores.createEngagement({
      name: "Remote Budgeted Engagement",
      budgetUsd: 1.0,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });

    const session = await srv.sessionManager.createSession({
      engagementId: eng.id,
      machineId: nodeMachineId,
      provider: "omp",
      role: "operator",
      title: "Remote Stats Session",
      workdir: remoteWorkdir,
    });

    await srv.sessionManager.sendPrompt(session.id, "Turn 1");
    await waitForCondition(
      () =>
        srv.stores.listSessionMessages(session.id).some((m) => m.role === "assistant" && m.content === "PROMPT:Turn 1") &&
        srv.stores.getSession(session.id)?.status === "idle" &&
        srv.stores.getSession(session.id)?.costUsd === 1.4,
    );

    expect(
      broadcasts.some((ev) => ev.type === "session.updated" && ev.session.id === session.id && ev.session.costUsd === 1.4),
    ).toBe(true);

    await srv.sessionManager.sendPrompt(session.id, "Turn 2");
    const blocked = srv.stores.getSession(session.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.errorCategory).toBe("approval_blocked");

    const gate = srv.stores.listApprovals("pending").find((a) => a.sessionId === session.id && a.kind === "budget_limit");
    expect(gate).toBeDefined();
    expect(gate?.details.pendingPrompt).toBe("Turn 2");
    expect(srv.stores.listSessionMessages(session.id).some((m) => m.content.includes("Turn 2"))).toBe(false);

    await expect(srv.nodeHub.getRemoteSessionStats(nodeMachineId, "ses_missing")).rejects.toThrow(
      "is not active on node",
    );
  }, 15_000);

  test("ignores failed remote get_session_stats responses", async () => {
    const { srv, nodeMachineId, remoteWorkdir } = await startRemoteEnv({
      success: false,
      error: "stats unavailable",
      data: { cost: 99 },
    });

    const eng = srv.stores.createEngagement({
      name: "Remote Failed Stats Engagement",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });

    const session = await srv.sessionManager.createSession({
      engagementId: eng.id,
      machineId: nodeMachineId,
      provider: "omp",
      role: "operator",
      title: "Remote Failed Stats Session",
      workdir: remoteWorkdir,
    });

    await srv.sessionManager.sendPrompt(session.id, "Turn 1");
    await waitForCondition(
      () =>
        srv.stores.listSessionMessages(session.id).some((m) => m.role === "assistant" && m.content === "PROMPT:Turn 1") &&
        srv.stores.getSession(session.id)?.status === "idle",
    );
    await new Promise((r) => setTimeout(r, 150));

    expect(srv.stores.getSession(session.id)?.costUsd).toBe(0);
  }, 15_000);

  test("older node daemon ignoring ctrl.session.stats leaves turn idle and times out cleanly", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "riftor-remote-legacy-test-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    const stores = new RiftorStores(db, tmpDir);
    cleanups.push(() => stores.db.close());

    const wsHub = new WsHub();
    const nodeHub = new NodeHub(stores, wsHub, config);
    const sessionManager = new SessionManager(stores, wsHub, config, nodeHub);
    cleanups.push(() => {
      sessionManager.shutdown();
      nodeHub.disconnectAll();
    });

    const eng = stores.createEngagement({
      name: "Legacy Node Test",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const tokenId = stores.tokens.createNodeToken({ label: "kali-node" }).record.id;
    const sock1 = connectMockNode(nodeHub, tokenId);

    const session = stores.createSessionRecord({
      engagementId: eng.id,
      machineId: sock1.machineId,
      provider: "omp",
      role: "recon",
      title: "Reattached Remote Session",
      workdir: "/tmp/eng",
    });
    stores.updateSessionState(session.id, { status: "working" });

    // Reconnect with activeSessionIds so SessionManager attaches a `remote_node` runtime.
    const sock2 = connectMockNode(nodeHub, tokenId, sock1.machineId, [session.id]);

    nodeHub.handleMessage(
      sock2.ws,
      JSON.stringify({
        type: "node.session.frame",
        sessionId: session.id,
        frame: { type: "agent_end", messages: [] },
      }),
    );

    const statsFrames = sock2.sent
      .map((raw) => JSON.parse(raw) as { type: string; sessionId?: string })
      .filter((frame) => frame.type === "ctrl.session.stats");
    expect(statsFrames.some((f) => f.sessionId === session.id)).toBe(true);

    await expect(nodeHub.getRemoteSessionStats(sock2.machineId, session.id, 40)).rejects.toThrow("Node RPC timeout");

    const finished = stores.getSession(session.id);
    expect(finished?.status).toBe("idle");
    expect(finished?.costUsd).toBe(0);
  });
});
