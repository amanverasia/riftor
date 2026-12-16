import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { type NodeDaemonHandle, startRiftorNodeDaemon } from "./nodeDaemon.ts";

// Sends what omp and pi send. A prompt with "wait" keeps it busy until it's aborted, or until
// another prompt arrives. With "late", it only reports its start when it's being aborted. With
// "overloaded", its provider fails at first.
const AGENT = `#!${process.execPath}
let model = { provider: "acme", id: "large" };
let thinkingLevel = "medium";
let busy = false;
let late = false;
const queue = [];
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const say = (message) => send({ type: "message_end", message: { role: "assistant", ...message } });
function turn(text) {
  busy = true;
  late = text.includes("late");
  if (!late) send({ type: "agent_start" });
  if (text.includes("overloaded")) {
    say({ content: [], stopReason: "error", errorMessage: "529 Overloaded" });
    send({ type: "agent_end", messages: [], willRetry: true });
    send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100 });
    setTimeout(() => turn("It works again"), 100);
  } else if (!text.includes("wait")) end({ content: [{ type: "text", text: "Answer to: " + text }], stopReason: "stop" });
}
function end(message) {
  say(message);
  busy = false;
  send({ type: "agent_end", messages: [] });
  if (queue.length > 0) turn(queue.shift());
}
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type, ...args } = JSON.parse(line);
  const answer = (rest) => send({ id, type: "response", command: type, success: true, data: {}, ...rest });
  if (type === "get_state") return answer({ data: { model, thinkingLevel } });
  if (type === "set_thinking_level") thinkingLevel = args.level === "max" ? "high" : args.level;
  if (type === "set_model") {
    model = { provider: args.provider, id: args.modelId };
    if (args.modelId === "small") thinkingLevel = "off";
  }
  if (type !== "prompt" && type !== "abort") return answer();
  if (type === "prompt" && busy) {
    if (args.streamingBehavior !== "followUp") return answer({ success: false, error: "Agent is already processing." });
    answer();
    queue.push(args.message);
    return end({ content: [{ type: "text", text: "First answer" }], stopReason: "stop" });
  }
  if (type === "abort" && late) send({ type: "agent_start" });
  answer();
  if (type === "prompt") turn(args.message);
  // This is how pi reports it during a command. Otherwise, the reason is "aborted".
  else if (busy) end({ content: [], stopReason: "error", errorMessage: "This operation was aborted" });
});
`;

describe("controls of a session", () => {
  const dir = tempDirectory("turn-controls");
  const agent = join(dir.path, "omp");
  let srv: RiftorServerHandle;
  let node: NodeDaemonHandle;
  let remoteId: string;
  let engagementId: string;

  beforeAll(async () => {
    writeFileSync(agent, AGENT);
    chmodSync(agent, 0o755);
    srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
    await srv.localProbePromise;
    engagementId = srv.stores.createEngagement({
      name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
    }).id;
    node = await startRiftorNodeDaemon({
      controlPlaneUrl: srv.url, token: srv.stores.tokens.createNodeToken({ label: "kali" }).rawToken,
      name: "kali", workdir: join(dir.path, "node"),
    });
    remoteId = await node.waitConnected();
  });

  // Every time, because the node regularly reports the agents that are really installed.
  beforeEach(() => {
    for (const { id, capabilities } of srv.stores.listMachines()) {
      srv.stores.updateMachineProbe(id, "online", { ...capabilities, providers: { omp: agent } });
    }
  });

  afterAll(() => {
    node.stop();
    srv.stop();
    dir.remove();
  });

  async function post(path: string, body: unknown = {}): Promise<{ status: number; error?: string; session?: AgentSession }> {
    const response = await fetch(`${srv.url}/api/sessions${path}`, {
      method: "POST", headers: { Authorization: `Bearer ${srv.config.authToken}` }, body: JSON.stringify(body),
    });
    return { status: response.status, ...((await response.json()) as object) };
  }

  const session = (id: string) => srv.stores.getSession(id)!;
  const transcript = (id: string) =>
    srv.stores.listSessionMessages(id).filter(({ kind }) => kind !== "notice").map(({ role, content }) => `${role}: ${content}`);

  async function until(condition: () => unknown): Promise<void> {
    while (!condition()) await Bun.sleep(10);
  }

  async function start(machineId: string, more: object = {}): Promise<string> {
    const { session: created } = await post("", { engagementId, machineId, title: "Recon", ...more });
    return created!.id;
  }

  describe.each(["this machine", "a remote node"])("on %s", (where) => {
    const machine = () => (where === "this machine" ? "mch_local" : remoteId);

    test.each(["wait", "wait, and start late"])("aborting a turn isn't an error (%s)", async (prompt) => {
      const id = await start(machine(), { initialPrompt: prompt });
      await until(() => session(id).status === "working");
      expect((await post(`/${id}/abort`)).status).toBe(200);
      await until(() => session(id).status !== "working");
      expect(session(id)).toMatchObject({ status: "idle", lastActivity: "Turn aborted" });
      expect(session(id).statusDetail).toBeUndefined();

      await post(`/${id}/prompt`, { message: "Go on" });
      await until(() => session(id).lastActivity === "Turn completed");
      expect(transcript(id)).toEqual([`user: ${prompt}`, "user: Go on", "assistant: Answer to: Go on"]);
    });

    test("a prompt during a turn waits for its end", async () => {
      const id = await start(machine(), { initialPrompt: "wait" });
      await until(() => session(id).status === "working");
      expect((await post(`/${id}/prompt`, { message: "And then this" })).status).toBe(200);
      await until(() => transcript(id).length === 4);
      expect(transcript(id)).toEqual([
        "user: wait", "user: And then this", "assistant: First answer", "assistant: Answer to: And then this",
      ]);
    });

    test("a session shows the settings that its agent really uses", async () => {
      const id = await start(machine());
      expect(session(id)).toMatchObject({ model: "acme/large", thinkingLevel: "medium" });
      expect((await post(`/${id}/thinking`, { level: "max" })).session?.thinkingLevel).toBe("high");
      expect((await post(`/${id}/model`, { provider: "acme", modelId: "small" })).session).toMatchObject({
        model: "acme/small", thinkingLevel: "off",
      });
    });
  });

  test.each(["this machine", "a remote node"])("a scan on %s goes on if the provider was only overloaded for a moment", async (where) => {
    const { goalId, reconSession } = await srv.orchestrator.startScanPipeline({
      engagementId, target: "overloaded.acme.test", scanType: "baseline", machineId: where === "this machine" ? "mch_local" : remoteId,
    });
    await until(() => session(reconSession.id).lastActivity === "Trying again after a provider error…");
    expect(session(reconSession.id).status).toBe("working");
    const goal = () => srv.stores.listExploration(engagementId).find(({ id }) => id === goalId)!;
    await until(() => goal().status !== "in_progress");
    expect(goal().status).toBe("completed");
    expect(transcript(reconSession.id).slice(1)).toEqual(["system: Provider error: 529 Overloaded", "assistant: Answer to: It works again"]);
  });

  test("an unknown thinking level is refused", async () => {
    const id = await start("mch_local");
    const reason = expect.stringContaining("must be one of: off, minimal, low");
    expect(await post(`/${id}/thinking`, { level: "nonsense" })).toMatchObject({ status: 400, error: reason });
    expect(await post("", { engagementId, thinkingLevel: "nonsense" })).toMatchObject({ status: 400, error: reason });
    expect(session(id).thinkingLevel).toBe("medium");
  });

  test("a scan doesn't go on when the turn of its first agent was aborted", async () => {
    const { goalId, reconSession } = await srv.orchestrator.startScanPipeline({
      engagementId, target: "wait.acme.test", scanType: "full", machineId: "mch_local",
    });
    await until(() => session(reconSession.id).status === "working");
    await post(`/${reconSession.id}/abort`);
    const goal = () => srv.stores.listExploration(engagementId).find(({ id }) => id === goalId)!;
    await until(() => goal().status === "blocked");
    expect(goal().detail).toBe("Recon halted: the turn was aborted");
  });

  test("an orchestrator learns that the turn of its agent was aborted", async () => {
    const parentId = await start("mch_local");
    const id = await start("mch_local", { parentSessionId: parentId, initialPrompt: "wait" });
    await until(() => session(id).status === "working");
    await post(`/${id}/abort`);
    await until(() => transcript(parentId).length > 0);
    expect(transcript(parentId)[0]).toContain("An operator aborted this turn, so its work isn't finished.");
  });
});
