import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

const MISSING_AGENT = "/riftor-test/missing/omp";

describe("what a node says when something fails", () => {
  const dir = tempDirectory("node-failures");
  let srv: RiftorServerHandle;
  const nodes: NodeDaemonHandle[] = [];
  let joined = 0;

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
  });

  afterEach(() => {
    for (const node of nodes.splice(0)) node.stop();
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  async function startNode(token: string, controlPlaneUrl = srv.url) {
    const notices: string[] = [];
    const stopped = Promise.withResolvers<string>();
    const workdir = join(dir.path, `node-${++joined}`);
    const node = await startRiftorNodeDaemon({
      controlPlaneUrl, token, workdir, name: `box-${joined}`,
      onNotice: (message) => notices.push(message), onStopped: stopped.resolve,
    });
    nodes.push(node);
    return { node, notices, stopped: stopped.promise, workdir };
  }

  const createToken = () => srv.stores.tokens.createNodeToken({ label: "kali" });

  async function until(condition: () => boolean): Promise<void> {
    while (!condition()) await Bun.sleep(20);
  }

  describe("starting an agent", () => {
    async function startSession(machineId: string) {
      const engagement = srv.stores.createEngagement({
        name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
      });
      const { capabilities } = srv.stores.getMachine(machineId)!;
      srv.stores.updateMachineProbe(machineId, "online", { ...capabilities, providers: { omp: MISSING_AGENT } });
      const res = await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${srv.config.authToken}` },
        body: JSON.stringify({ engagementId: engagement.id, machineId }),
      });
      const { error } = (await res.json()) as { error: string };
      return { status: res.status, error, session: srv.stores.listSessions(engagement.id)[0]! };
    }

    test("reports an agent that isn't installed at once, and not as an offline machine", async () => {
      const { node } = await startNode(createToken().rawToken);
      const { status, error, session } = await startSession(await node.waitConnected());
      expect([status, error]).toEqual([502, expect.stringContaining(MISSING_AGENT)]);
      expect(session).toMatchObject({ status: "error", statusDetail: error });
      expect(session.errorCategory).not.toBe("machine_offline");
    });

    test("answers even if it fails before that", async () => {
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { node, workdir } = await startNode(createToken().rawToken);
        const machineId = await node.waitConnected();
        rmSync(join(workdir, "sessions"), { recursive: true });
        writeFileSync(join(workdir, "sessions"), "not a directory");
        const { status, error } = await startSession(machineId);
        expect([status, error]).toEqual([502, expect.stringContaining(join(workdir, "sessions"))]);
      } finally {
        log.mockRestore();
      }
    });
  });

  describe("connecting", () => {
    test("gives up at once if the token is refused", async () => {
      const { node, stopped } = await startNode("rfn_wrong");
      await expect(node.waitConnected(60_000)).rejects.toThrow("refused the join token");
      expect(await stopped).toContain("refused the join token");
    });

    test.each([
      [403, "Forbidden: Tailscale/loopback access only", "refused the connection: Forbidden: Tailscale/loopback access only"],
      [404, "<html>", "There is no Riftor control plane at"],
      [400, "WebSocket upgrade failed", "A proxy in between may block it"],
    ])("explains an answer with status %d", async (status, answer, problem) => {
      const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(answer, { status }) });
      try {
        const { node } = await startNode("rfn_any", other.url.origin);
        await expect(node.waitConnected(200)).rejects.toThrow(problem);
      } finally {
        await other.stop(true);
      }
    });

    test("says that nothing answers", async () => {
      const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      await gone.stop(true);
      const { node } = await startNode("rfn_any", gone.url.origin);
      await expect(node.waitConnected(200)).rejects.toThrow(`No control plane answers at ${gone.url.origin}: `);
    });
  });

  describe("after connecting", () => {
    test("stops when its token is revoked", async () => {
      const { rawToken, record } = createToken();
      const { node, stopped } = await startNode(rawToken);
      await node.waitConnected();
      await fetch(`${srv.url}/api/nodes/tokens/${record.id}`, {
        method: "DELETE", headers: { Authorization: `Bearer ${srv.config.authToken}` },
      });
      expect(await stopped).toBe("The control plane refused this node: Node token revoked");
    });

    test("leaves the connection to a second node with the same token instead of taking it back", async () => {
      const { rawToken } = createToken();
      const first = await startNode(rawToken);
      const machineId = await first.node.waitConnected();
      const second = await startNode(rawToken);
      expect(await second.node.waitConnected()).toBe(machineId);
      expect(await first.stopped).toContain("Create a separate token for every machine");
      await Bun.sleep(1_200); // a reconnect would have happened after one second
      expect(srv.stores.getMachine(machineId)).toMatchObject({ name: "box-" + joined, status: "online" });
    });

    test("keeps trying after a lost connection, even while the token is refused", async () => {
      const { rawToken, record } = createToken();
      const { node, notices, stopped } = await startNode(rawToken);
      const machineId = await node.waitConnected();
      let hasStopped = false;
      void stopped.then(() => { hasStopped = true; });
      const expireAt = (time: string | null) => srv.stores.db.query("UPDATE node_tokens SET expires_at = ? WHERE id = ?").run(time, record.id);
      expireAt("2020-01-01T00:00:00.000Z");
      const { sockets } = srv.nodeHub as unknown as { sockets: Map<string, { close(code: number): void }> };
      sockets.get(machineId)!.close(1012);
      await until(() => notices.length === 2);
      expect(hasStopped).toBe(false);
      expireAt(null);
      await until(() => notices.length === 3);
      expect(notices).toEqual([
        "Connection lost, trying again. Agents on this machine keep running",
        "The control plane refused the join token. It is wrong, expired or revoked",
        "Connected again",
      ]);
    }, 10_000);
  });
});
