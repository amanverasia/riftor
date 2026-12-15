import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

// Runs real agent processes. They note who they are, and ask for confirmation when prompted.
const AGENT = `#!${process.execPath}
const { RIFTOR_SESSION_ID, RIFTOR_SESSION_TOKEN } = process.env;
require("fs").writeFileSync(__dirname + "/" + RIFTOR_SESSION_ID, JSON.stringify({ pid: process.pid, token: RIFTOR_SESSION_TOKEN }));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "extension_ui_response") return send({ type: "agent_end", messages: [] });
  send({ id: message.id, type: "response", command: message.type, success: true, data: {} });
  if (message.type !== "prompt") return;
  send({ type: "agent_start" });
  send({ type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "Run nmap?", message: "nmap acme.test" });
});
`;

describe("agents on a remote node", () => {
  let dir: ReturnType<typeof tempDirectory>;
  let srv: RiftorServerHandle;
  let node: NodeDaemonHandle;
  let machineId: string;
  let engagementId: string;

  const boot = (port: number) => startRiftorServer({ dataDir: join(dir.path, "server"), port, host: "127.0.0.1" });

  async function until(condition: () => boolean): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  function useFakeAgent(id: string): void {
    const { capabilities } = srv.stores.getMachine(id)!;
    srv.stores.updateMachineProbe(id, "online", { ...capabilities, providers: { omp: join(dir.path, "omp") } });
  }

  async function start(id: string, initialPrompt?: string): Promise<AgentSession> {
    useFakeAgent(id);
    return await srv.sessionManager.createSession({ engagementId, machineId: id, title: "Recon", initialPrompt });
  }

  const request = (method: string, path: string, body?: Record<string, unknown>, token = srv.config.authToken) =>
    fetch(`${srv.url}${path}`, {
      method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const agent = (sessionId: string) =>
    JSON.parse(readFileSync(join(dir.path, sessionId), "utf8")) as { pid: number; token: string };

  function isRunning(sessionId: string): boolean {
    try {
      return process.kill(agent(sessionId).pid, 0);
    } catch {
      return false;
    }
  }

  beforeEach(async () => {
    dir = tempDirectory("remote-lifecycle");
    writeFileSync(join(dir.path, "omp"), AGENT);
    chmodSync(join(dir.path, "omp"), 0o755);
    srv = await boot(0);
    await srv.localProbePromise;
    engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    node = await startRiftorNodeDaemon({
      controlPlaneUrl: srv.url, token: srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken,
      name: "kali", workdir: join(dir.path, "node"), heartbeatMs: 100,
    });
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
    const { token } = agent(id);
    expect(srv.sessionManager.remoteAgentCount).toBe(1);
    expect(JSON.stringify(srv.stores.db.query("SELECT * FROM session_tokens").all())).not.toContain(token);

    const { port } = srv;
    srv.stop();
    srv = await boot(port);
    expect(srv.stores.getSession(id)).toMatchObject({ status: "blocked", connectionWarning: "machine_offline" });
    await until(() => srv.stores.getSession(id)?.connectionWarning === undefined);
    expect(isRunning(id)).toBe(true);

    // Its tools still work, but only within its engagement.
    expect((await request("GET", `/api/engagements/${engagementId}/snapshot`, undefined, token)).status).toBe(200);
    expect((await request("GET", "/api/state", undefined, token)).status).toBe(403);
    const [approval] = srv.stores.listApprovals("pending");
    expect((await request("POST", `/api/approvals/${approval!.id}/resolve`, { approved: true })).status).toBe(200);
    await until(() => srv.stores.getSession(id)?.status === "idle");

    expect((await request("POST", `/api/sessions/${id}/stop`)).status).toBe(200);
    await until(() => !isRunning(id));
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
    expect(isRunning(id)).toBe(true);
    await until(() => srv.nodeHub.isConnected(machineId));
    await until(() => !isRunning(id));
  });

  test("end at the next heartbeat if the request to stop them got lost", async () => {
    const stopped = await start(machineId);
    const wanted = await start(machineId);
    srv.stores.updateSessionState(stopped.id, { status: "stopped" });
    await until(() => !isRunning(stopped.id));
    await Bun.sleep(250);
    expect(isRunning(wanted.id)).toBe(true);
  });

  test("outlive the control plane, unlike agents on its own machine", async () => {
    const remote = await start(machineId);
    const local = await start("mch_local");
    expect(existsSync(join(dir.path, local.id))).toBe(true);
    const { port } = srv;
    srv.stop();
    await until(() => !isRunning(local.id));
    expect(isRunning(remote.id)).toBe(true);
    srv = await boot(port);
    expect([srv.stores.getSession(local.id)?.status, srv.stores.getSession(remote.id)?.status]).toEqual(["stopped", "idle"]);
  });
});
