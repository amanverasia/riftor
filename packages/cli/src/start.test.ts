import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { installFakeAgent } from "../../server/src/test/fakeAgent.ts";
import { tempDirectory } from "../../server/src/test/tempDirectory.ts";

// Runs the real `riftor start` in its own process group, like a terminal does, with an agent
// that runs two commands.
describe("riftor start", () => {
  const home = tempDirectory("start");
  const agents = join(home.path, ".bun", "bin"); // Where Riftor looks first.
  mkdirSync(agents, { recursive: true });
  const agent = installFakeAgent(agents);
  const started: Bun.Subprocess[] = [];
  afterEach(() => {
    for (const riftor of started.splice(0)) riftor.kill("SIGKILL"); // If the test failed.
  });
  afterAll(() => home.remove());

  async function until(condition: () => unknown): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  async function start(...prefix: string[]) {
    const riftor = Bun.spawn([...prefix, process.execPath, join(import.meta.dir, "index.ts"), "start", "--no-open", "--no-auto-update"], {
      cwd: home.path,
      env: {
        ...process.env,
        HOME: home.path,
        RIFTOR_DATA_DIR: join(home.path, crypto.randomUUID()),
        RIFTOR_AUTH_TOKEN: "example-token",
        RIFTOR_HOST: "127.0.0.1",
        RIFTOR_PORT: "0",
        DO_NOT_TRACK: "1",
      },
      detached: true,
      stdout: "pipe",
      stderr: "inherit",
    });
    started.push(riftor);
    let output = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of riftor.stdout) output += decoder.decode(chunk);
    })();
    await until(() => output.includes("Local Host:"));
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(output)![0];
    const api = async (path: string, body?: unknown) => {
      const response = await fetch(`${url}/api/${path}`, {
        headers: { Authorization: "Bearer example-token" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      expect(response.ok).toBe(true);
      return (await response.json()) as Record<string, { id: string }>;
    };
    // Riftor looks for agents in the background. Before it's done, it starts any `omp` in the PATH.
    while (!JSON.stringify(await api("machines")).includes(agent.path)) await Bun.sleep(10);
    const { engagement } = await api("engagements", { name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"] } });
    const { session } = await api("sessions", { engagementId: engagement!.id, machineId: "mch_local", provider: "omp" });
    expect(agent.runningCommands(session!.id)).toBe(2);
    return { riftor, sessionId: session!.id };
  }

  test.each([
    ["Ctrl+C", "SIGINT"],
    ["closing the terminal", "SIGHUP"],
  ] as const)("%s ends the agents with their commands", async (_how, signal) => {
    const { riftor, sessionId } = await start();
    process.kill(-riftor.pid, signal); // A terminal sends it to the whole group.
    expect(await riftor.exited).toBe(0);
    await until(() => !agent.isRunning(sessionId) && agent.runningCommands(sessionId) === 0);
  });

  test("closing the terminal doesn't end it when it was started with nohup", async () => {
    const { riftor, sessionId } = await start("nohup");
    process.kill(-riftor.pid, "SIGHUP");
    await Bun.sleep(300);
    expect([riftor.exitCode, agent.isRunning(sessionId), agent.runningCommands(sessionId)]).toEqual([null, true, 2]);
    riftor.kill();
    expect(await riftor.exited).toBe(0);
    await until(() => !agent.isRunning(sessionId) && agent.runningCommands(sessionId) === 0);
  });
});
