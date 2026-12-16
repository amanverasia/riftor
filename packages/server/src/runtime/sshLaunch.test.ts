import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Machine } from "@riftor/contracts";
import { installFakeAgent } from "../test/fakeAgent.ts";
import { buildSshBareRpcLaunch, buildSshRpcLaunch } from "./sshTransport.ts";

const machine: Machine = {
  id: "mch_ssh",
  name: "kali",
  kind: "ssh",
  sshTarget: "op@10.0.0.5",
  status: "online",
  capabilities: { hostname: "kali", os: "linux", isKali: true, providers: {}, tools: [], wordlists: [], caidoDetected: false },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("SSH session launch commands", () => {
  let home: string;
  let fakeAgent: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "riftor-ssh-launch-"));
    fakeAgent = join(home, "fake agent's bin"); // space + quote exercise escaping
    writeFileSync(
      fakeAgent,
      '#!/bin/sh\nprintf "PWD=%s\\nTOKEN=%s\\nPATHHAS=%s\\nARGS=%s\\n" "$(pwd)" "$RIFTOR_SESSION_TOKEN" "$(echo "$PATH" | grep -c "$HOME/go/bin")" "$*"\n',
      "utf8",
    );
    chmodSync(fakeAgent, 0o755);
  });

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  /** The remote command is the last ssh arg; ssh hands it to the login shell as one string. */
  function startRemote({ args, input = "" }: { args: string[]; input?: string }) {
    const proc = Bun.spawn(["sh", "-c", args.at(-1)!], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    void proc.stdin.write(input);
    return proc;
  }

  async function runAsRemoteLoginShell(launch: { args: string[]; input?: string }): Promise<string> {
    const proc = startRemote(launch);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    await proc.stdin.end();
    if (code !== 0) throw new Error(`exit ${code}: ${err}`);
    return out;
  }

  test("full RPC launch exports PATH and env, enters workdir, and keeps the target last", async () => {
    const workdir = join(home, "work dir");
    const launch = buildSshRpcLaunch({
      machine,
      remoteBinary: fakeAgent,
      provider: "omp",
      workdir,
      sessionId: "ses_abc",
      continueSession: true,
      model: "acme/it's",
      thinkingLevel: "high",
      localServerPort: 4777,
      remoteTunnelPort: 47770,
      env: { RIFTOR_SESSION_TOKEN: "tok'with\"quotes" },
    });
    expect(launch.command).toBe("ssh");
    expect(launch.args[launch.args.length - 2]).toBe("op@10.0.0.5");
    expect(launch.args[launch.args.length - 1]!.startsWith("sh -lc '")).toBe(true);
    // Other users can see the arguments in the process list.
    expect(launch.args.join(" ")).not.toContain("quotes");

    const out = await runAsRemoteLoginShell(launch);
    expect(out).toContain(`PWD=${workdir}`);
    expect(out).toContain(`TOKEN=tok'with"quotes`);
    expect(out).toContain("PATHHAS=1");
    expect(out).toContain(`--session-dir ${home}/.riftor/sessions/ses_abc --continue `);
    expect(out).toContain("--model acme/it's --thinking high");
    expect(existsSync(join(home, ".riftor/sessions/ses_abc"))).toBe(true);
  });

  test("bare RPC launch (model listing) exports PATH before exec", async () => {
    const launch = buildSshBareRpcLaunch(machine, fakeAgent);
    const out = await runAsRemoteLoginShell(launch);
    expect(out).toContain("PATHHAS=1");
    expect(out).toContain("ARGS=--mode rpc --no-session --no-extensions");
  });

  const launchOf = (remoteBinary: string, sessionId: string) => buildSshRpcLaunch({
    machine, remoteBinary, provider: "omp", workdir: home, sessionId, localServerPort: 4777, remoteTunnelPort: 47770,
    env: { RIFTOR_SESSION_ID: sessionId },
  });

  test("the agent ends with its commands when the connection does", async () => {
    const agent = installFakeAgent(home);
    const remote = startRemote(launchOf(agent.path, "ses_end"));
    void remote.stdin.write(`${JSON.stringify({ type: "get_state", id: "first" })}\n`);
    for await (const chunk of remote.stdout) {
      expect(JSON.parse(new TextDecoder().decode(chunk))).toMatchObject({ id: "first", success: true });
      break;
    }
    expect(agent.runningCommands("ses_end")).toBe(2);
    await remote.stdin.end();
    while (agent.isRunning("ses_end") || agent.runningCommands("ses_end") > 0) await Bun.sleep(10);
  });

  test("the reason is passed on when the agent can't start", async () => {
    const remote = startRemote(launchOf("/opt/missing/omp", "ses_missing"));
    expect([126, 127]).toContain(await remote.exited); // 126 with the old bash of macOS.
    expect(await remote.stderr.text()).toContain("/opt/missing/omp");
    await remote.stdin.end();
  });
});
