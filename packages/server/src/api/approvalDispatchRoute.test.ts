import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest, ControlToNodeFrame, Engagement, MachineCapabilities, NodeSessionStartSpec } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import type { ServerWsData } from "./wsHub.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import type { NodeHub } from "../runtime/nodeHub.ts";

const REMOTE_CAPS: MachineCapabilities = {
  hostname: "kali-route-test",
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
      id: "ui_route_1",
      method: "confirm",
      title: "Out-of-scope target",
      message: "Unlisted host: extra.test — allow?"
    }) + "\\n");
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

describe("POST /api/approvals/:id/resolve dispatch failure responses", () => {
  let tmpDir: string;
  let workDir: string;
  let srv: RiftorServerHandle;
  let engagement: Engagement;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-approval-route-test-"));
    workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1", telemetry: false });
    engagement = srv.stores.createEngagement({
      name: "Approval Route Test",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
  });

  afterEach(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function resolveRoute(approvalId: string, body: Record<string, unknown>) {
    const res = await fetch(`${srv.url}/api/approvals/${approvalId}/resolve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.config.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const payload = (await res.json()) as {
      error?: string;
      retryable?: boolean;
      approval?: ApprovalRequest;
    };
    return { status: res.status, payload };
  }

  test("returns 503 with retryable pending approval when remote node is offline, then 200 after reconnect", async () => {
    const tokenId = srv.stores.tokens.createNodeToken({ label: "kali-route" }).record.id;
    const sock = createMockNodeSocket(tokenId, "kali-route");
    sock.bindHub(srv.nodeHub);
    srv.nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({ type: "node.hello", payload: { name: "kali-route", capabilities: REMOTE_CAPS } }),
    );
    const welcome = JSON.parse(sock.sent[0]!) as { machineId: string };

    const ses = await srv.sessionManager.createSession({
      engagementId: engagement.id,
      machineId: welcome.machineId,
      provider: "omp",
      role: "tester",
      title: "Remote route approval",
    });

    srv.nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.session.ui_request",
        sessionId: ses.id,
        request: {
          type: "extension_ui_request",
          id: "ui_route_remote_1",
          method: "confirm",
          title: "Out-of-scope target",
          message: "Unlisted host: extra.test — allow?",
        },
      }),
    );
    const apr = srv.stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;
    expect(apr).toBeDefined();

    srv.nodeHub.handleClose(sock.ws);

    const failRes = await resolveRoute(apr.id, { approved: true, allowHostForEngagement: true });
    expect(failRes.status).toBe(503);
    expect(failRes.payload.retryable).toBe(true);
    expect(failRes.payload.error).toContain("still pending");
    expect(failRes.payload.approval).toMatchObject({ id: apr.id, status: "pending" });
    expect(srv.stores.getApproval(apr.id)?.status).toBe("pending");
    expect(srv.stores.getSession(ses.id)?.status).toBe("blocked");
    expect(srv.stores.getEngagement(engagement.id)?.scope.inScope).not.toContain("extra.test");

    const reconnected = createMockNodeSocket(tokenId, "kali-route");
    reconnected.bindHub(srv.nodeHub);
    srv.nodeHub.handleMessage(
      reconnected.ws,
      JSON.stringify({
        type: "node.hello",
        payload: { machineId: welcome.machineId, name: "kali-route", capabilities: REMOTE_CAPS },
      }),
    );

    const okRes = await resolveRoute(apr.id, { approved: true, allowHostForEngagement: true });
    expect(okRes.status).toBe(200);
    expect(okRes.payload.approval).toMatchObject({ id: apr.id, status: "approved" });
    expect(srv.stores.getSession(ses.id)?.status).toBe("working");
    expect(srv.stores.getEngagement(engagement.id)?.scope.inScope).toContain("extra.test");
  });

  test("returns 409 with expired approval and unblocks session when local runtime stdin is closed", async () => {
    const ses = await srv.sessionManager.createSession({
      engagementId: engagement.id,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Closed stdin route approval",
      workdir: workDir,
      customCommand: { command: process.execPath, args: ["-e", MOCK_AGENT_SCRIPT] },
    });

    await srv.sessionManager.sendPrompt(ses.id, "probe target");
    await waitForCondition(() => srv.stores.listApprovals("pending").some((a) => a.sessionId === ses.id));
    const apr = srv.stores.listApprovals("pending").find((a) => a.sessionId === ses.id)!;

    // Only the connection, because an approval is closed as soon as the process itself ends.
    const internals = srv.sessionManager as unknown as { runtimes: Map<string, { piClient: { closed: boolean } }> };
    internals.runtimes.get(ses.id)!.piClient.closed = true;

    const failRes = await resolveRoute(apr.id, { approved: true, allowHostForEngagement: true });
    expect(failRes.status).toBe(409);
    expect(failRes.payload.retryable).toBe(false);
    expect(failRes.payload.error).toContain("could not be delivered");
    expect(failRes.payload.approval).toMatchObject({ id: apr.id, status: "expired" });
    expect(srv.stores.getApproval(apr.id)?.status).toBe("expired");
    expect(srv.stores.getSession(ses.id)?.status).toBe("error");
    expect(srv.stores.getEngagement(engagement.id)?.scope.inScope).not.toContain("extra.test");
  });
});
