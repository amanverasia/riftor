import { expect, test } from "bun:test";
import { AcpClient } from "./acpClient.ts";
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
