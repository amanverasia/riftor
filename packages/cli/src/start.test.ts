import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeAgent } from "../../server/src/test/fakeAgent.ts";
import { tempDirectory } from "../../server/src/test/tempDirectory.ts";

// Runs the real `riftor start` in a real terminal, with an agent that runs two commands.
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
    while (!(await condition())) await Bun.sleep(10);
  }

  const hasEnded = (sessionId: string) => !agent.isRunning(sessionId) && agent.runningCommands(sessionId) === 0;

  async function start({ nohup = false, preload = [] as string[] } = {}) {
    let output = "";
    const decoder = new TextDecoder();
    const command = [process.execPath, ...preload, join(import.meta.dir, "index.ts"), "start", "--no-open", "--no-auto-update"];
    const riftor = Bun.spawn(nohup ? ["nohup", ...command] : command, {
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
      terminal: { data: (_terminal, bytes) => void (output += decoder.decode(bytes)) },
    });
    started.push(riftor);
    await until(async () => {
      if (nohup) output = await Bun.file(join(home.path, "nohup.out")).text().catch(() => "");
      return output.includes("Local Host:");
    });

    const api = async (path: string, body?: unknown) => {
      const response = await fetch(`${/http:\/\/127\.0\.0\.1:\d+/.exec(output)![0]}/api/${path}`, {
        headers: { Authorization: "Bearer example-token" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      expect(response.ok).toBe(true);
      return (await response.json()) as Record<string, { id: string }>;
    };
    // Riftor looks for agents in the background. Before it's done, it starts any `omp` in the PATH.
    await until(async () => JSON.stringify(await api("machines")).includes(agent.path));
    const { engagement } = await api("engagements", { name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"] } });
    const { session } = await api("sessions", { engagementId: engagement!.id, machineId: "mch_local", provider: "omp" });
    expect(agent.runningCommands(session!.id)).toBe(2);
    return { riftor, terminal: riftor.terminal!, sessionId: session!.id, api, output: () => output };
  }

  test("an error that nobody handles doesn't end it, and its text stays private", async () => {
    const fault = join(home.path, "fault.ts");
    const trigger = join(home.path, "fail-now");
    writeFileSync(fault, `const timer = setInterval(() => {
      if (!require("fs").existsSync(${JSON.stringify(trigger)})) return;
      clearInterval(timer);
      void Promise.reject(Object.assign(new Error("private text"), { code: "SQLITE_FULL" }));
      throw new RangeError("private text");
    }, 20);`);
    const { riftor, sessionId, api, output } = await start({ preload: ["--preload", fault] });
    const before = output().length;
    writeFileSync(trigger, "");
    const deadline = Date.now() + 5_000;
    await until(() => output().split("unexpected_error").length > 2 || riftor.exitCode !== null || Date.now() > deadline);
    const logged = output().slice(before);
    expect(riftor.exitCode, logged).toBeNull();
    expect(logged).toMatch(/"during":"background work","error":"RangeError","locations":\["fault.ts:5:/);
    expect(logged).toContain('"error":"Error","code":"SQLITE_FULL"');
    expect(logged).not.toContain("private text");
    await api("state");
    expect(agent.isRunning(sessionId)).toBe(true);
  });

  test("Ctrl+C ends the agents with their commands", async () => {
    const { riftor, terminal, sessionId } = await start();
    terminal.write("\x03");
    expect(await riftor.exited).toBe(0);
    await until(() => hasEnded(sessionId));
  });

  test("closing the terminal ends the agents with their commands", async () => {
    const { riftor, terminal, sessionId } = await start();
    terminal.close();
    expect(await riftor.exited).toBe(0);
    await until(() => hasEnded(sessionId));
  });

  test("closing the terminal doesn't end it when it was started with nohup", async () => {
    const { riftor, terminal, sessionId } = await start({ nohup: true });
    terminal.close();
    await Bun.sleep(300);
    expect([riftor.exitCode, agent.isRunning(sessionId), agent.runningCommands(sessionId)]).toEqual([null, true, 2]);
    riftor.kill();
    expect(await riftor.exited).toBe(0);
    await until(() => hasEnded(sessionId));
  });
});
