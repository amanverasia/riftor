import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlToNodeFrame, MachineCapabilities, NodeSessionStartSpec } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { ApprovalDeliveryError } from "./approvalErrors.ts";
import { SessionManager } from "./sessionManager.ts";
import type { PiRpcClient } from "./piRpcClient.ts";

const LOCAL_CAPS: MachineCapabilities = {
  hostname: "local-test",
  os: "darwin",
  isKali: false,
  providers: { omp: "omp" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

const REMOTE_CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux/x64",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: ["nmap"],
  wordlists: [],
  caidoDetected: false,
};

const MOCK_AGENT_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "ui_confirm_1",
      method: "confirm",
      title: "Approve probe?",
      message: "Allow probe to example.test?"
    }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "UI response: " + JSON.stringify({ confirmed: msg.confirmed, value: msg.value, cancelled: msg.cancelled }) }] }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createMockNodeSocket(tokenId: string, label: string, onStartSpec?: (spec: NodeSessionStartSpec) => void) {
  const sent: string[] = [];
  let hubRef: NodeHub | null = null;
  const ws = {
    data: { kind: "node", tokenId, label } as ServerWsData,
    send: (msg: string) => {
      sent.push(msg);
      const frame = JSON.parse(msg) as ControlToNodeFrame;
      if (frame.type === "ctrl.session.start" && hubRef) {
        onStartSpec?.(frame.spec);
        const hub = hubRef;
        queueMicrotask(() => {
          hub.handleMessage(
            ws as unknown as ServerWebSocket<ServerWsData>,
            JSON.stringify({
              type: "node.session.started",
              requestId: frame.requestId,
              sessionId: frame.spec.sessionId,
              ok: true,
            }),
          );
        });
      }
    },
    close: () => {},
  };
  return {
    ws: ws as unknown as ServerWebSocket<ServerWsData>,
    sent,
    bindHub: (hub: NodeHub) => {
      hubRef = hub;
    },
  };
}

describe("Approval dispatch failures", () => {
  let tmpDir: string;
  let workDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let engagementId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-approval-dispatch-test-"));
    workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    wsHub = new WsHub();
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);

    const eng = stores.createEngagement({
      name: "Approval Dispatch Failure",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function launchMockSession(title: string) {
    return await sessionManager.createSession({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title,
      workdir: workDir,
      customCommand: { command: process.execPath, args: ["-e", MOCK_AGENT_SCRIPT] },
    });
  }

  async function raiseUiApproval(sessionId: string) {
    await sessionManager.sendPrompt(sessionId, "probe target");
    await waitForCondition(() => stores.listApprovals("pending").some((a) => a.sessionId === sessionId));
    return stores.listApprovals("pending").find((a) => a.sessionId === sessionId)!;
  }

  test("delivers an approval to a live agent and resumes the session", async () => {
    const ses = await launchMockSession("Live approval");
    const apr = await raiseUiApproval(ses.id);
    expect(stores.getSession(ses.id)?.status).toBe("blocked");

    const resolved = sessionManager.resolveApproval(apr.id, { approved: true });
    expect(resolved.status).toBe("approved");
    expect(stores.getSession(ses.id)?.status).toBe("working");

    await waitForCondition(() => stores.getSession(ses.id)?.status === "idle");
    const messages = stores.listSessionMessages(ses.id);
    expect(messages.some((m) => m.role === "assistant" && m.content.includes('"confirmed":true'))).toBe(true);
  });

  test("a missing runtime fails the approval clearly instead of stranding the session", async () => {
    const ses = await launchMockSession("Dead runtime approval");
    const apr = await raiseUiApproval(ses.id);
    (sessionManager as unknown as { runtimes: Map<string, unknown> }).runtimes.delete(ses.id);

    expect(() => sessionManager.resolveApproval(apr.id, { approved: true })).toThrow(
      /could not be delivered to the agent/,
    );

    const failed = stores.getApproval(apr.id)!;
    expect(failed.status).toBe("expired");
    expect(failed.decisionNote).toContain("Delivery to agent failed");
    expect(stores.getSession(ses.id)).toMatchObject({
      status: "error", statusDetail: expect.stringContaining("Approval could not be delivered"),
    });
  });

  test("a closed RPC stdin fails the approval and unblocks the session", async () => {
    const ses = await launchMockSession("Closed stdin approval");
    const apr = await raiseUiApproval(ses.id);

    const internals = sessionManager as unknown as {
      runtimes: Map<string, { piClient?: PiRpcClient }>;
    };
    internals.runtimes.get(ses.id)?.piClient?.stop();

    expect(() => sessionManager.resolveApproval(apr.id, { approved: true })).toThrow(
      /could not be delivered to the agent/,
    );

    const failed = stores.getApproval(apr.id)!;
    expect(failed.status).toBe("expired");
    const after = stores.getSession(ses.id)!;
    expect(after.status).toBe("error");
    expect(after.statusDetail).toContain("Approval could not be delivered");
  });

  test("an offline node keeps the approval pending so it succeeds after reconnect", async () => {
    const tokenId = stores.tokens.createNodeToken({ label: "kali-node" }).record.id;
    const sock = createMockNodeSocket(tokenId, "kali-node");
    sock.bindHub(nodeHub);
    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({ type: "node.hello", payload: { name: "kali-node", capabilities: REMOTE_CAPS } }),
    );
    const welcome = JSON.parse(sock.sent[0]!) as { machineId: string };

    const ses = await sessionManager.createSession({
      engagementId,
      machineId: welcome.machineId,
      provider: "omp",
      role: "tester",
      title: "Remote approval",
    });

    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.session.ui_request",
        sessionId: ses.id,
        request: {
          type: "extension_ui_request",
          id: "ui_remote_1",
          method: "confirm",
          title: "Approve remote probe?",
          message: "Allow remote probe?",
        },
      }),
    );
    const apr = stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;
    expect(apr).toBeDefined();
    expect(stores.getSession(ses.id)?.status).toBe("blocked");

    nodeHub.handleClose(sock.ws);

    expect(() => sessionManager.resolveApproval(apr.id, { approved: true })).toThrow(/still pending/);
    expect(stores.getApproval(apr.id)?.status).toBe("pending");

    const reconnected = createMockNodeSocket(tokenId, "kali-node");
    reconnected.bindHub(nodeHub);
    nodeHub.handleMessage(
      reconnected.ws,
      JSON.stringify({
        type: "node.hello",
        payload: { machineId: welcome.machineId, name: "kali-node", capabilities: REMOTE_CAPS },
      }),
    );

    const resolved = sessionManager.resolveApproval(apr.id, { approved: true });
    expect(resolved.status).toBe("approved");
    expect(stores.getSession(ses.id)?.status).toBe("working");
    const delivered = reconnected.sent
      .map((m) => JSON.parse(m) as ControlToNodeFrame)
      .find((f) => f.type === "ctrl.session.ui_response");
    expect(delivered).toMatchObject({
      type: "ctrl.session.ui_response",
      sessionId: ses.id,
      rpcRequestId: "ui_remote_1",
      confirmed: true,
    });
  });

  test("local PiRpcClient write failure while open expires the approval and unblocks the session", async () => {
    const ses = await launchMockSession("Broken pipe approval");
    const apr = await raiseUiApproval(ses.id);

    const internals = sessionManager as unknown as {
      runtimes: Map<string, { piClient?: PiRpcClient }>;
    };
    const piClient = internals.runtimes.get(ses.id)!.piClient!;
    expect(piClient.isClosed).toBe(false);
    piClient.sendRaw = () => {
      throw new Error("EPIPE: broken pipe");
    };

    let caught: unknown;
    try {
      sessionManager.resolveApproval(apr.id, { approved: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApprovalDeliveryError);
    expect(caught).toMatchObject({
      statusCode: 409,
      retryable: false,
      approval: { id: apr.id, status: "expired" },
    });

    expect(stores.getApproval(apr.id)?.status).toBe("expired");
    const after = stores.getSession(ses.id)!;
    expect(after.status).toBe("error");
    expect(after.statusDetail).toContain("EPIPE: broken pipe");
  });

  test("a half-closed remote socket (send returns 0) keeps the approval pending until reconnect", async () => {
    const tokenId = stores.tokens.createNodeToken({ label: "kali-half-closed" }).record.id;
    const sock = createMockNodeSocket(tokenId, "kali-half-closed");
    sock.bindHub(nodeHub);
    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({ type: "node.hello", payload: { name: "kali-half-closed", capabilities: REMOTE_CAPS } }),
    );
    const welcome = JSON.parse(sock.sent[0]!) as { machineId: string };

    const ses = await sessionManager.createSession({
      engagementId,
      machineId: welcome.machineId,
      provider: "omp",
      role: "tester",
      title: "Half-closed remote approval",
    });

    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.session.ui_request",
        sessionId: ses.id,
        request: {
          type: "extension_ui_request",
          id: "ui_half_closed_1",
          method: "confirm",
          title: "Approve probe?",
          message: "Allow probe?",
        },
      }),
    );
    const apr = stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;

    // Bun's ServerWebSocket.send() returns 0 instead of throwing when already closed.
    (sock.ws as unknown as { send: (msg: string) => number }).send = () => 0;

    let caught: unknown;
    try {
      sessionManager.resolveApproval(apr.id, { approved: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApprovalDeliveryError);
    expect(caught).toMatchObject({
      statusCode: 503,
      retryable: true,
      approval: { id: apr.id, status: "pending" },
    });
    expect(stores.getApproval(apr.id)?.status).toBe("pending");
    expect(stores.getSession(ses.id)?.status).toBe("blocked");

    const reconnected = createMockNodeSocket(tokenId, "kali-half-closed");
    reconnected.bindHub(nodeHub);
    nodeHub.handleMessage(
      reconnected.ws,
      JSON.stringify({
        type: "node.hello",
        payload: { machineId: welcome.machineId, name: "kali-half-closed", capabilities: REMOTE_CAPS },
      }),
    );

    const resolved = sessionManager.resolveApproval(apr.id, { approved: true });
    expect(resolved.status).toBe("approved");
    expect(stores.getSession(ses.id)?.status).toBe("working");
    const delivered = reconnected.sent
      .map((m) => JSON.parse(m) as ControlToNodeFrame)
      .find((f) => f.type === "ctrl.session.ui_response");
    expect(delivered).toMatchObject({
      type: "ctrl.session.ui_response",
      sessionId: ses.id,
      rpcRequestId: "ui_half_closed_1",
      confirmed: true,
    });
  });

  test("allowHostForEngagement does not add host to scope when approval dispatch fails", async () => {
    const tokenId = stores.tokens.createNodeToken({ label: "kali-scope-fail" }).record.id;
    const sock = createMockNodeSocket(tokenId, "kali-scope-fail");
    sock.bindHub(nodeHub);
    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({ type: "node.hello", payload: { name: "kali-scope-fail", capabilities: REMOTE_CAPS } }),
    );
    const welcome = JSON.parse(sock.sent[0]!) as { machineId: string };

    const remoteSes = await sessionManager.createSession({
      engagementId,
      machineId: welcome.machineId,
      provider: "omp",
      role: "tester",
      title: "Remote scope approval",
    });

    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.session.ui_request",
        sessionId: remoteSes.id,
        request: {
          type: "extension_ui_request",
          id: "ui_scope_remote_1",
          method: "confirm",
          title: "Out-of-scope target",
          message: "Unlisted host: extra.test — allow?",
        },
      }),
    );
    const remoteApr = stores.listApprovals("pending").find((a) => a.sessionId === remoteSes.id)!;
    nodeHub.handleClose(sock.ws);

    expect(() =>
      sessionManager.resolveApproval(remoteApr.id, { approved: true, allowHostForEngagement: true }),
    ).toThrow(ApprovalDeliveryError);
    expect(stores.getEngagement(engagementId)?.scope.inScope).not.toContain("extra.test");

    const localSes = await launchMockSession("Dead scope approval");
    const internals = sessionManager as unknown as {
      handleUiRequest: (
        sessionId: string,
        req: { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string },
      ) => void;
    };
    internals.handleUiRequest(localSes.id, {
      type: "extension_ui_request",
      id: "ui_scope_local_1",
      method: "confirm",
      title: "Out-of-scope target",
      message: "Unlisted host: deadhost.test — allow?",
    });
    const localApr = stores.listApprovals("pending").find((a) => a.sessionId === localSes.id)!;
    sessionManager.stopSession(localSes.id);

    expect(() =>
      sessionManager.resolveApproval(localApr.id, { approved: true, allowHostForEngagement: true }),
    ).toThrow(ApprovalDeliveryError);
    expect(stores.getEngagement(engagementId)?.scope.inScope).not.toContain("deadhost.test");
  });
});
