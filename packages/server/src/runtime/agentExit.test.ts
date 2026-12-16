import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

// Like omp when nobody has signed in.
const SIGNED_OUT = `#!/bin/sh
echo "No default model selected. Use /login, or set an API key." >&2
exit 1
`;

// Answers until it gets work to do.
const CRASHING = `#!${process.execPath}
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type } = JSON.parse(line);
  if (type === "prompt") process.stderr.write("Out of memory\\n", () => process.exit(70));
  else process.stdout.write(JSON.stringify({ id, type: "response", command: type, success: true, data: {} }) + "\\n");
});
`;

describe("when an agent ends by itself, the session says why", () => {
  const dir = tempDirectory("agent-exit");
  const agent = join(dir.path, "omp");
  let srv: RiftorServerHandle;
  let node: NodeDaemonHandle;
  let engagementId: string;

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
    await node.waitConnected();
  });

  afterAll(() => {
    node.stop();
    srv.stop();
    dir.remove();
  });

  async function startSession(where: string, script: string) {
    writeFileSync(agent, script);
    chmodSync(agent, 0o755);
    const machine = srv.stores.listMachines().find(({ kind }) => (kind === "local") === (where === "this machine"))!;
    srv.stores.updateMachineProbe(machine.id, "online", { ...machine.capabilities, providers: { omp: agent } });
    const response = await fetch(`${srv.url}/api/sessions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
      body: JSON.stringify({ engagementId, machineId: machine.id, title: "Recon" }),
    });
    const { error } = (await response.json()) as { error?: string };
    return { status: response.status, error, session: srv.stores.listSessions(engagementId).find(({ machineId }) => machineId === machine.id)! };
  }

  describe.each(["this machine", "a remote node"])("on %s", (where) => {
    test("at the start", async () => {
      const reason = "The agent exited with code 1: No default model selected. Use /login, or set an API key.";
      const { status, error, session } = await startSession(where, SIGNED_OUT);
      expect({ status, error }).toEqual({ status: 502, error: reason });
      expect(session).toMatchObject({ status: "error", statusDetail: reason, errorCategory: "provider_auth" });
      srv.stores.deleteSession(session.id);
    });

    test("while it works", async () => {
      const { id } = (await startSession(where, CRASHING)).session;
      await srv.sessionManager.sendPrompt(id, "Go").catch(() => {});
      while (srv.stores.getSession(id)?.status !== "error") await Bun.sleep(10);
      expect(srv.stores.getSession(id)?.statusDetail).toBe("The agent exited with code 70: Out of memory");
    });

    test("while it works, without calling it an error", async () => {
      const { id } = (await startSession(where, CRASHING.replace("exit(70)", "exit(0)"))).session;
      const result = new Promise((resolve) => srv.sessionManager.onSessionIdle(id, resolve));
      await srv.sessionManager.sendPrompt(id, "Go").catch(() => {});
      expect(await result).toEqual({ ok: false, error: "The agent exited with code 0: Out of memory" });
    });
  });
});
