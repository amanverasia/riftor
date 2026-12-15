import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ApprovalRequest } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

describe("nothing keeps waiting for a session that ended", () => {
  const dir = tempDirectory("ended-sessions");
  const agent = installFakeAgent(dir.path);
  let srv: RiftorServerHandle;
  let node: NodeDaemonHandle;
  let remoteId: string;
  let engagementId: string;

  async function until(condition: () => unknown): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
    await srv.localProbePromise;
    engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    node = await startRiftorNodeDaemon({
      controlPlaneUrl: srv.url, token: srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken,
      name: "kali", workdir: join(dir.path, "node"),
    });
    remoteId = await node.waitConnected();
  });

  // Every time, because the node regularly reports the agents that are really installed.
  beforeEach(() => {
    for (const { id, capabilities } of srv.stores.listMachines()) {
      srv.stores.updateMachineProbe(id, "online", { ...capabilities, providers: { omp: agent.path } });
    }
  });

  afterAll(() => {
    node.stop();
    srv.stop();
    dir.remove();
  });

  const request = (method: string, path: string) =>
    fetch(`${srv.url}/api/sessions/${path}`, { method, headers: { Authorization: `Bearer ${srv.config.authToken}` } });

  const approvalOf = (sessionId: string): ApprovalRequest | undefined =>
    srv.stores.listApprovals().find((approval) => approval.sessionId === sessionId);

  /** Starts an agent that asks for confirmation, and waits until it does. */
  async function startWaitingAgent(machineId: string): Promise<string> {
    const { id } = await srv.sessionManager.createSession({ engagementId, machineId, title: "Recon", initialPrompt: "Go" });
    await until(() => approvalOf(id)?.status === "pending");
    return id;
  }

  describe.each(["this machine", "a remote node"])("on %s", (where) => {
    const machine = () => (where === "this machine" ? "mch_local" : remoteId);

    test.each([
      ["stopped", "stopped", (id: string) => request("POST", `${id}/stop`)],
      ["settled", "settled", (id: string) => request("POST", `${id}/settle`)],
      ["archived", "archived", (id: string) => request("POST", `${id}/archive`)],
      ["deleted", undefined, (id: string) => request("DELETE", id)],
    ] as const)("an approval is closed and all commands end when a session is %s", async (_what, status, act) => {
      const id = await startWaitingAgent(machine());
      expect(agent.runningCommands(id)).toBe(2);
      expect((await act(id)).status).toBe(200);
      expect(approvalOf(id)).toMatchObject({ status: "expired", decisionNote: "The session ended" });
      expect(srv.stores.getSession(id)?.status).toBe(status);
      await until(() => !agent.isRunning(id) && agent.runningCommands(id) === 0);
    });

    test("an approval is closed when its agent crashes", async () => {
      const id = await startWaitingAgent(machine());
      process.kill(agent.of(id).pid, "SIGKILL");
      await until(() => approvalOf(id)?.status !== "pending");
      expect(approvalOf(id)).toMatchObject({ status: "expired", decisionNote: "The agent's process ended" });
      for (const pid of agent.of(id).commands) process.kill(pid);
    });

    test("aborting a turn also releases an agent that waits for an answer", async () => {
      const id = await startWaitingAgent(machine());
      // The fake agent ignores an abort while it waits, so this needs the answer to come first.
      expect((await request("POST", `${id}/abort`)).status).toBe(200);
      expect(approvalOf(id)).toMatchObject({ status: "expired", decisionNote: "Session aborted" });
      await until(() => srv.stores.getSession(id)?.status === "idle");
      expect(agent.isRunning(id)).toBe(true);
      await request("POST", `${id}/stop`);
    });
  });

  test("approvals of other sessions stay open", async () => {
    const [first, second] = [await startWaitingAgent("mch_local"), await startWaitingAgent("mch_local")];
    await request("POST", `${first}/stop`);
    expect(approvalOf(second)?.status).toBe("pending");
    await request("POST", `${second}/stop`);
  });

  test("a scan doesn't stay in progress after its first agent was stopped", async () => {
    const { goalId, reconSession } = await srv.orchestrator.startScanPipeline({
      engagementId, target: "acme.test", scanType: "full", machineId: "mch_local",
    });
    await until(() => approvalOf(reconSession.id)?.status === "pending");
    await request("POST", `${reconSession.id}/stop`);
    const goal = srv.stores.listExploration(engagementId).find(({ id }) => id === goalId);
    expect(goal).toMatchObject({ status: "blocked", detail: "Recon halted: the session was stopped" });
  });
});
