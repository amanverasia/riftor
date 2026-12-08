import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ControlToNodeFrame,
  MachineCapabilities,
  NodeSessionStartSpec,
  ServerWsEvent,
} from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { WsHub, type ServerWsData } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

const REMOTE_CAPS: MachineCapabilities = {
  hostname: "kali-node",
  os: "linux/x64",
  isKali: true,
  providers: { omp: "/usr/bin/omp" },
  tools: ["nmap", "httpx"],
  wordlists: [],
  caidoDetected: false,
};

function createMockNodeSocket(
  tokenId: string,
  label: string,
  onStartSpec?: (spec: NodeSessionStartSpec) => void,
) {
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
              model: "anthropic/claude-sonnet-4-5",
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

describe("Scope Addition Validation & Remote Session Env Isolation", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let broadcasts: ServerWsEvent[];
  let engagementId: string;
  let remoteMachineId: string;
  let startedSpecs: NodeSessionStartSpec[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-scope-env-test-"));
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    wsHub = new WsHub();
    broadcasts = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };

    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);

    const eng = stores.createEngagement({
      name: "Scope & Env Isolation Test",
      scope: {
        target: "example.test",
        inScope: ["example.test"],
        outOfScope: ["api.example.test"],
        mode: "strict",
      },
    });
    engagementId = eng.id;

    startedSpecs = [];
    const tokenId = stores.createNodeToken({ label: "kali-node" }).record.id;
    const sock = createMockNodeSocket(tokenId, "kali-node", (spec) => {
      startedSpecs.push(spec);
    });
    sock.bindHub(nodeHub);
    nodeHub.handleMessage(
      sock.ws,
      JSON.stringify({
        type: "node.hello",
        payload: {
          name: "kali-node",
          capabilities: REMOTE_CAPS,
        },
      }),
    );
    const welcome = JSON.parse(sock.sent[0]!) as { type: string; machineId: string };
    remoteMachineId = welcome.machineId;
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("resolveApproval adds normalized valid destinations and removes matching outOfScope entries", () => {
    const ses = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Tester",
      workdir: tmpDir,
    });

    const validHosts = [
      { raw: "api.example.test", expected: "api.example.test" },
      { raw: "sub.example.test:443:10.0.0.2", expected: "sub.example.test" },
      { raw: "10.0.0.5", expected: "10.0.0.5" },
      { raw: "2001:db8::1", expected: "2001:db8::1" },
    ];

    for (const { raw } of validHosts) {
      const approval = stores.createApproval({
        engagementId,
        sessionId: ses.id,
        machineId: "mch_local",
        kind: "out_of_scope",
        title: `Allow ${raw}`,
        message: `Unlisted host: ${raw}`,
        details: { host: raw },
      });

      broadcasts.length = 0;
      const resolved = sessionManager.resolveApproval(approval.id, {
        approved: true,
        allowHostForEngagement: true,
        resolvedBy: "operator-1",
      });

      expect(resolved.status).toBe("approved");
      expect(broadcasts.some((e) => e.type === "approval.resolved")).toBe(true);
      expect(broadcasts.some((e) => e.type === "engagement.updated")).toBe(true);
    }

    const updatedEng = stores.getEngagement(engagementId)!;
    expect(updatedEng.scope.inScope).toEqual([
      "example.test",
      "api.example.test",
      "sub.example.test",
      "10.0.0.5",
      "2001:db8::1",
    ]);
    expect(updatedEng.scope.outOfScope).toEqual([]);
  });

  test("resolveApproval ignores code fragments and invalid hosts without blocking approval resolution", () => {
    const ses = stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Tester",
      workdir: tmpDir,
    });

    const invalidTokens = [
      "json.load",
      "m.group",
      "ta.hdr",
      "d.items",
      "256.1.1.1",
      ":::",
      "0.0.0.0",
    ];

    for (const token of invalidTokens) {
      const approval = stores.createApproval({
        engagementId,
        sessionId: ses.id,
        machineId: "mch_local",
        kind: "out_of_scope",
        title: `Approve ${token}`,
        message: `Unlisted host: ${token}`,
        details: { host: token },
      });

      broadcasts.length = 0;
      const resolved = sessionManager.resolveApproval(approval.id, {
        approved: true,
        allowHostForEngagement: true,
        resolvedBy: "operator-1",
      });

      expect(resolved.status).toBe("approved");
      expect(broadcasts.some((e) => e.type === "approval.resolved")).toBe(true);
      expect(broadcasts.some((e) => e.type === "engagement.updated")).toBe(false);
    }

    const eng = stores.getEngagement(engagementId)!;
    expect(eng.scope.inScope).toEqual(["example.test"]);
    expect(eng.scope.outOfScope).toEqual(["api.example.test"]);
  });

  test("remote_daemon session launch ships Riftor env vars without leaking control-plane HOME or PATH", async () => {
    const session = await sessionManager.createSession({
      engagementId,
      machineId: remoteMachineId,
      provider: "omp",
      role: "recon",
      title: "Remote Recon",
    });

    expect(session.status).toBe("idle");
    expect(startedSpecs).toHaveLength(1);
    const spec = startedSpecs[0]!;

    expect(spec.env.RIFTOR_API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(spec.env.RIFTOR_SESSION_TOKEN).toBeTruthy();
    expect(spec.env.RIFTOR_ENGAGEMENT_ID).toBe(engagementId);
    expect(spec.env.RIFTOR_SESSION_ID).toBe(session.id);
    expect(spec.env.RIFTOR_ROLE).toBe("recon");
    expect(spec.env.RIFTOR_NOISE_PROFILE).toBe("balanced");
    expect(spec.env.RIFTOR_NONCE).toBeTruthy();

    expect(Object.prototype.hasOwnProperty.call(spec.env, "HOME")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(spec.env, "PATH")).toBe(false);
  });
});
