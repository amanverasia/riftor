import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type AgentSession, defaultProvider, type MachineProviders } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

describe("when nobody chose an agent for a session", () => {
  const dir = tempDirectory("default-provider");
  const agent = installFakeAgent(dir.path);
  let srv: RiftorServerHandle;
  let engagementId: string;

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
    await srv.localProbePromise;
    engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  function install(providers: MachineProviders): void {
    const { id, capabilities } = srv.stores.getMachine("mch_local")!;
    srv.stores.updateMachineProbe(id, "online", { ...capabilities, providers });
  }

  async function post(path: string, token: string, body: object): Promise<AgentSession> {
    const response = await fetch(`${srv.url}/api/${path}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return ((await response.json()) as { session: AgentSession }).session;
  }

  test("it's omp, unless only pi is installed", async () => {
    const machine = (providers: MachineProviders) => ({ capabilities: { ...srv.stores.getMachine("mch_local")!.capabilities, providers } });
    expect(defaultProvider(undefined)).toBe("omp");
    expect(defaultProvider(machine({}))).toBe("omp");
    expect(defaultProvider(machine({ omp: "/bin/omp", pi: "/bin/pi" }))).toBe("omp");

    install({ pi: agent.path });
    expect((await post("sessions", srv.config.authToken, { engagementId })).provider).toBe("pi");
    const { reconSession } = await srv.orchestrator.startScanPipeline({ engagementId, target: "acme.test", scanType: "quick" });
    expect(reconSession.provider).toBe("pi");
  });

  test("a delegated one is the same as that of the agent that delegates", async () => {
    install({ omp: agent.path, pi: agent.path });
    const parent = await post("sessions", srv.config.authToken, { engagementId, provider: "pi", role: "orchestrator" });
    const child = await post("agent/delegate", agent.of(parent.id).token, { role: "recon", task: "Look around" });
    expect(child).toMatchObject({ provider: "pi", parentSessionId: parent.id });
  });
});
