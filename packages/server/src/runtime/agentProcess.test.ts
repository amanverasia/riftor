import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { AcpClient } from "./acpClient.ts";
import { startAgentProcess, watchAgentProcess } from "./agentProcess.ts";
import { PiRpcClient } from "./piRpcClient.ts";

// Starts two commands that outlive what started them, and end by themselves after a minute. One
// ignores SIGTERM. The other has a group of its own, like a daemon.
const AGENT = `
const command = [process.execPath, "-e", "setTimeout(() => {}, 60_000)"];
const pidFrom = (starter) => Number(Bun.spawnSync([...starter, ...command], { detached: true }).stdout.toString());
console.error(JSON.stringify({
  stubborn: pidFrom(["sh", "-c", "trap '' TERM; \\"$@\\" > /dev/null 2>&1 & echo $!", "sh"]),
  daemon: pidFrom([process.execPath, "-e", \`
    const { pid } = Bun.spawn(process.argv.slice(1), { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    process.stdout.write(String(pid), () => process.exit());
  \`, "--"]),
}));
setTimeout(() => {}, 60_000);
`;

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

test("stopping an agent ends even stubborn commands, but leaves daemons alone", async () => {
  await Promise.all([PiRpcClient, AcpClient].map(async (Client) => {
    const started = Promise.withResolvers<string>();
    const client = new Client({
      command: process.execPath,
      args: ["-e", AGENT],
      env: { ...process.env, RIFTOR_SESSION_ID: `ses_${crypto.randomUUID()}` },
      handlers: { onStderr: started.resolve },
    });
    client.start();
    const { stubborn, daemon } = JSON.parse(await started.promise) as { stubborn: number; daemon: number };
    expect([isRunning(stubborn), isRunning(daemon)]).toEqual([true, true]);
    client.stop();
    while (isRunning(stubborn)) await Bun.sleep(50);
    expect(isRunning(daemon)).toBe(true);
    process.kill(daemon, "SIGKILL");
  }));
});

describe("the message about how an agent ended", () => {
  afterEach(() => void setSystemTime());

  const run = (script: string) => startAgentProcess({ command: "sh", args: ["-c", script] });

  test("includes the reason that the agent gave", async () => {
    const written: string[] = [];
    const agent = run("echo 'No model selected.' >&2; echo 'Use /login.' >&2; exit 1");
    expect(await watchAgentProcess(agent, (text) => written.push(text))).toEqual({
      code: 1, message: "The agent exited with code 1: No model selected. Use /login.",
    });
    expect(written.join("")).toBe("No model selected.\nUse /login.\n");
    expect((await watchAgentProcess(run("exit 2"), undefined)).message).toBe("The agent exited with code 2");
  });

  test("keeps the beginning and the end of a long text", async () => {
    const { message } = await watchAgentProcess(run("{ echo Welcome; seq 1000; echo 'Permission denied.'; } >&2; exit 255"), undefined);
    expect(message).toMatch(/^The agent exited with code 255: Welcome 1 2 3 .* … .* 999 1000 Permission denied\.$/);
    expect(message.length).toBeLessThan(450);
  });

  test("doesn't blame something that happened long before", async () => {
    const warned = Promise.withResolvers<string>();
    const agent = run("echo 'An old warning' >&2; read -r line; exit 3");
    const ended = watchAgentProcess(agent, warned.resolve);
    await warned.promise;
    setSystemTime(Date.now() + 10_000);
    void agent.stdin.write("\n");
    expect((await ended).message).toBe("The agent exited with code 3");
  });
});
