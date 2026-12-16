import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const dir = tempDirectory("ssh-session");
const agent = installFakeAgent(dir.path);
const remoteHome = join(dir.path, "remote-home");
const keysUsed = join(dir.path, "keys-used");
const bin = join(dir.path, "bin");
const { PATH, SSH_AUTH_SOCK } = process.env;
let srv: RiftorServerHandle;

// Stands in for ssh and sshd: joins the command with spaces, as ssh does, and runs it in a shell
// that knows nothing of this machine's environment.
const SSH = `#!/bin/sh
echo "$SSH_AUTH_SOCK" >> "${keysUsed}"
while true; do
  case "$1" in -T) shift ;; -*) shift 2 ;; *) break ;; esac
done
shift
exec env -i HOME="${remoteHome}" PATH=/usr/bin:/bin sh -c "$*"
`;

beforeAll(async () => {
  mkdirSync(remoteHome);
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), SSH);
  chmodSync(join(bin, "ssh"), 0o755);
  process.env.PATH = `${bin}:${PATH}`;
  process.env.SSH_AUTH_SOCK = "/run/example-agent";
  srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
  srv.config.extensionBundlePath = join(dir.path, "extension.mjs");
  writeFileSync(srv.config.extensionBundlePath, "// The extension's code\n");
});

afterAll(() => {
  srv.stop();
  process.env.PATH = PATH;
  if (SSH_AUTH_SOCK === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = SSH_AUTH_SOCK;
  dir.remove();
});

test("a session runs on an SSH machine", async () => {
  const { id: engagementId } = srv.stores.createEngagement({
    name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
  });
  const { id: machineId } = srv.stores.addMachine({
    name: "kali", kind: "ssh", sshTarget: "op@kali.test", sshPort: 2222, remoteWorkdir: join(remoteHome, "work"),
  });
  srv.stores.updateMachineProbe(machineId, "online", {
    hostname: "kali", os: "linux/x86_64", isKali: true, providers: { omp: agent.path }, tools: [], wordlists: [], caidoDetected: false,
  });

  const session = await srv.sessionManager.createSession({
    engagementId, machineId, title: "Recon", model: "acme/one", thinkingLevel: "high",
  });
  expect(session.status).toBe("idle");
  expect(readFileSync(join(remoteHome, ".riftor/runtime/riftor-extension.mjs"), "utf8")).toBe("// The extension's code\n");
  const { args, token } = agent.of(session.id);
  expect(args.join(" ")).toContain("--model acme/one --thinking high");
  expect(Bun.spawnSync(["ps", "-A", "-ww", "-o", "command="]).stdout.toString()).not.toContain(token);
  // Once for the upload of the extension, and once for the session.
  expect(readFileSync(keysUsed, "utf8")).toBe("/run/example-agent\n".repeat(2));

  srv.sessionManager.stopSession(session.id);
  while (agent.isRunning(session.id) || agent.runningCommands(session.id) > 0) await Bun.sleep(10);
});
