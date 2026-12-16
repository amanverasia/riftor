import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentSession, ServerWsEvent } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

describe("agents on a remote node", () => {
  let dir: ReturnType<typeof tempDirectory>;
  let agent: ReturnType<typeof installFakeAgent>;
  let srv: RiftorServerHandle;
  let nodeToken: string;
  let stoppedBecause: string | undefined;
  let node: NodeDaemonHandle;
  let machineId: string;
  let engagementId: string;

  const boot = (port: number) => startRiftorServer({ dataDir: join(dir.path, "server"), port, host: "127.0.0.1" });
  const joinNode = () =>
    startRiftorNodeDaemon({
      controlPlaneUrl: srv.url, token: nodeToken, name: "kali", workdir: join(dir.path, "node"), heartbeatMs: 100,
      onStopped: (reason) => {
        stoppedBecause = reason;
      },
    });

  async function until(condition: () => boolean): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  function useFakeAgent(id: string): void {
    const { capabilities } = srv.stores.getMachine(id)!;
    srv.stores.updateMachineProbe(id, "online", { ...capabilities, providers: { omp: agent.path } });
  }

  async function start(id: string, initialPrompt?: string): Promise<AgentSession> {
    useFakeAgent(id);
    return await srv.sessionManager.createSession({ engagementId, machineId: id, title: "Recon", initialPrompt });
  }

  const request = (method: string, path: string, body?: Record<string, unknown>, token = srv.config.authToken) =>
    fetch(`${srv.url}${path}`, {
      method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
    });

  beforeEach(async () => {
    dir = tempDirectory("remote-lifecycle");
    agent = installFakeAgent(dir.path);
    srv = await boot(0);
    await srv.localProbePromise;
    engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    nodeToken = srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken;
    node = await joinNode();
    machineId = await node.waitConnected();
  });

  afterEach(() => {
    node.stop();
    srv.stop();
    dir.remove();
  });

  test("survive an ordinary restart of the control plane, with their approval and access to it", async () => {
    const { id } = await start(machineId, "Go");
    await until(() => srv.stores.listApprovals("pending").length === 1);
    const { token } = agent.of(id);
    expect(srv.sessionManager.remoteAgentCount).toBe(1);
    expect(JSON.stringify(srv.stores.db.query("SELECT * FROM session_tokens").all())).not.toContain(token);

    const { port } = srv;
    srv.stop();
    srv = await boot(port);
    expect(srv.stores.getSession(id)).toMatchObject({ status: "blocked", connectionWarning: "machine_offline" });
    await until(() => srv.stores.getSession(id)?.connectionWarning === undefined);
    expect(agent.isRunning(id)).toBe(true);

    // Its tools still work, but only within its engagement.
    expect((await request("GET", `/api/engagements/${engagementId}/snapshot`, undefined, token)).status).toBe(200);
    expect((await request("GET", "/api/state", undefined, token)).status).toBe(403);
    const [approval] = srv.stores.listApprovals("pending");
    expect((await request("POST", `/api/approvals/${approval!.id}/resolve`, { approved: true })).status).toBe(200);
    await until(() => srv.stores.getSession(id)?.status === "idle");

    expect((await request("POST", `/api/sessions/${id}/stop`)).status).toBe(200);
    expect(srv.stores.getSession(id)?.statusDetail).toBeUndefined();
    await until(() => !agent.isRunning(id));
    expect((await request("GET", `/api/engagements/${engagementId}/snapshot`, undefined, token)).status).toBe(401);
    expect(srv.stores.db.query("SELECT * FROM session_tokens").all()).toEqual([]);
  });

  test.each([
    ["stopped", "POST", "/stop"],
    ["archived", "POST", "/archive"],
    ["deleted", "DELETE", ""],
  ])("end once their node is back if they were %s while it was offline", async (_what, method, path) => {
    const { id } = await start(machineId);
    const { sockets } = srv.nodeHub as unknown as { sockets: Map<string, { close(code: number): void }> };
    sockets.get(machineId)!.close(1012);
    await until(() => !srv.nodeHub.isConnected(machineId));
    expect((await request(method, `/api/sessions/${id}${path}`)).status).toBe(200);
    expect(agent.isRunning(id)).toBe(true);
    await until(() => srv.nodeHub.isConnected(machineId));
    await until(() => !agent.isRunning(id));
  });

  test("can be resumed after an error, even if their node has restarted since", async () => {
    const { id } = await start(machineId);
    srv.stores.updateSessionState(id, { status: "error", statusDetail: "Provider error: 529 Overloaded" });
    node.stop();
    await until(() => !agent.isRunning(id) && !srv.nodeHub.isConnected(machineId));
    node = await joinNode();
    await node.waitConnected();
    expect(srv.stores.getSession(id)).toMatchObject({ status: "error", statusDetail: "Provider error: 529 Overloaded" });

    useFakeAgent(machineId);
    expect((await srv.sessionManager.resumeSession(id)).status).toBe("idle");
    expect(agent.isRunning(id)).toBe(true);
  });

  test("end when their machine is removed, and its node can't come back by itself", async () => {
    const { id } = await start(machineId, "Go");
    const settled = await start(machineId);
    srv.sessionManager.settleSession(settled.id);
    await until(() => srv.stores.listApprovals("pending").length === 1);
    const events: ServerWsEvent[] = [];
    srv.wsHub.addListener((event) => events.push(event));

    expect((await request("DELETE", `/api/machines/${machineId}`)).status).toBe(200);
    expect(events.at(-1)).toEqual({ type: "machine.deleted", machineId });
    expect(srv.stores.getSession(id)).toMatchObject({ status: "stopped", statusDetail: "The machine was removed" });
    expect(srv.stores.getSession(settled.id)?.status).toBe("settled");
    expect(srv.stores.listApprovals("pending")).toEqual([]);
    await until(() => !agent.isRunning(id) && stoppedBecause !== undefined);
    expect(stoppedBecause).toBe("The control plane refused this node: The machine was removed");

    node = await joinNode();
    await expect(node.waitConnected()).rejects.toThrow("refused the join token");
    expect(srv.stores.listMachines().map(({ kind }) => kind)).toEqual(["local"]);
  });

  test("end at the next heartbeat if the request to stop them got lost", async () => {
    const stopped = await start(machineId);
    const wanted = await start(machineId);
    srv.stores.updateSessionState(stopped.id, { status: "stopped" });
    await until(() => !agent.isRunning(stopped.id));
    await Bun.sleep(250);
    expect(agent.isRunning(wanted.id)).toBe(true);
  });

  test("outlive the control plane, unlike agents on its own machine", async () => {
    const remote = await start(machineId);
    const local = await start("mch_local");
    expect(agent.isRunning(local.id)).toBe(true);
    const { port } = srv;
    srv.stop();
    await until(() => !agent.isRunning(local.id));
    expect(agent.isRunning(remote.id)).toBe(true);
    srv = await boot(port);
    expect([srv.stores.getSession(local.id)?.status, srv.stores.getSession(remote.id)?.status]).toEqual(["stopped", "idle"]);
  });
});
