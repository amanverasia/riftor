import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentRole, AgentSession } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

describe("a scan on a remote node", () => {
  let dir: ReturnType<typeof tempDirectory>;
  let agent: ReturnType<typeof installFakeAgent>;
  let srv: RiftorServerHandle;
  let token: string;
  let node: NodeDaemonHandle;
  let machineId: string;
  let engagementId: string;

  const boot = (port: number) => startRiftorServer({ dataDir: join(dir.path, "server"), port, host: "127.0.0.1" });
  const joinNode = () =>
    startRiftorNodeDaemon({ controlPlaneUrl: srv.url, token, name: "kali", workdir: join(dir.path, "node") });

  async function until(condition: () => unknown): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  // After every connection, because the node reports the agents that are really installed.
  function useFakeAgent(): void {
    const { capabilities } = srv.stores.getMachine(machineId)!;
    srv.stores.updateMachineProbe(machineId, "online", { ...capabilities, providers: { omp: agent.path } });
  }

  const session = (role: AgentRole): AgentSession | undefined =>
    srv.stores.listSessions(engagementId).find((candidate) => candidate.role === role);
  const plan = () => srv.stores.listExploration(engagementId).map(({ kind, status, detail }) => ({ kind, status, detail }));

  /** Lets the agent finish its turn. It asks for confirmation, and is done once it has an answer. */
  async function finish(role: AgentRole): Promise<void> {
    const pending = () => srv.stores.listApprovals("pending").find(({ sessionId }) => sessionId === session(role)?.id);
    await until(pending);
    srv.sessionManager.resolveApproval(pending()!.id, { approved: true });
  }

  async function restartRiftor(): Promise<void> {
    const { port } = srv;
    srv.stop();
    srv = await boot(port);
  }

  beforeEach(async () => {
    dir = tempDirectory("scan-restart");
    agent = installFakeAgent(dir.path);
    srv = await boot(0);
    engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    token = srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken;
    node = await joinNode();
    machineId = await node.waitConnected();
    useFakeAgent();
    await srv.orchestrator.startScanPipeline({ engagementId, target: "acme.test", scanType: "baseline", machineId });
    await until(() => srv.stores.listApprovals("pending").length === 1);
  });

  afterEach(() => {
    node.stop();
    srv.stop();
    dir.remove();
  });

  test("goes on after a restart of Riftor", async () => {
    await restartRiftor();
    await until(() => srv.nodeHub.isConnected(machineId));
    expect(plan()).toMatchObject([{ kind: "goal", status: "in_progress" }]);

    useFakeAgent();
    await finish("recon");
    await finish("tester");
    await until(() => session("tester")?.status === "idle");
    expect(session("tester")?.machineId).toBe(machineId);
    expect(plan()).toMatchObject([{ kind: "goal", status: "completed" }, { kind: "intent", status: "completed" }]);
    expect(srv.stores.scans.list()).toEqual([]);
  });

  test("is blocked if its agent has ended in the meantime", async () => {
    node.stop();
    await restartRiftor();
    expect(plan()).toMatchObject([{ status: "in_progress" }]);
    node = await joinNode();
    await node.waitConnected();
    await until(() => session("recon")?.status === "error");
    expect(plan()).toMatchObject([{ status: "blocked", detail: "Recon halted: the agent is no longer running on its node" }]);
  });
});
