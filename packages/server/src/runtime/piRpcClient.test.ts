import { describe, expect, spyOn, test } from "bun:test";
import { fullDiskError } from "../test/fullDisk.ts";
import { PiRpcClient, type RpcUiRequestFrame } from "./piRpcClient.ts";

const MOCK_AGENT_SCRIPT = `
const readline = require("readline");
// Simulate omp startup ready + available_commands_update frames
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdout.write(JSON.stringify({ type: "available_commands_update", commands: [{ name: "riftor" }] }) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { provider: "mock", id: "mock-1" }, isStreaming: false }
    }) + "\\n");
  } else if (msg.type === "get_available_models") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: { models: [{ provider: "mock", id: "mock-1", name: "Mock 1" }] }
    }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "ui_confirm_1",
      method: "confirm",
      title: "Out-of-Scope Target",
      message: "Allow testing foo.evil.com?"
    }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Confirmed=" + msg.confirmed }] }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;

/**
 * What Riftor learns from an agent that says these things, up to the last of the expected events and
 * a little longer. A number is a pause in milliseconds.
 */
async function learned(steps: Array<object | number>, count: number, onFrame?: () => void) {
  const script = `
    for (const step of ${JSON.stringify(steps)}) {
      if (typeof step === "number") await Bun.sleep(step);
      else process.stdout.write(JSON.stringify(step).replace('"$LARGE"', () => JSON.stringify("x".repeat(17_000_000))) + "\\n");
    }
    await Bun.sleep(60_000);`;
  const frames: Array<Record<string, unknown>> = [];
  const notices: string[] = [];
  const client = new PiRpcClient({
    command: process.execPath,
    args: ["-e", script],
    handlers: {
      onFrame: (frame) => {
        frames.push(frame);
        onFrame?.();
      },
      onStderr: (notice) => notices.push(notice),
    },
  });
  client.start();
  while (frames.length < count) await Bun.sleep(5);
  await Bun.sleep(50);
  client.stop();
  return { types: frames.map(({ type }) => type), frames, notices };
}

const start = { type: "agent_start" };
const end = (more: object = {}) => ({ type: "agent_end", messages: [], ...more });
const settled = { type: "agent_settled", aborted: false };

describe("a turn ends once, when the agent doesn't go on by itself", () => {
  test.each([
    ["pi tries again after an error of the provider", [
      start, end({ willRetry: true }), { type: "auto_retry_start" }, 20, start, end({ willRetry: false }), settled,
    ], ["agent_start", "auto_retry_start", "agent_start", "agent_end"]],
    ["pi gives up", [start, end({ willRetry: false }), settled], ["agent_start", "agent_end"]],
    ["someone aborts pi while it waits to try again", [
      start, end({ willRetry: true }), { type: "auto_retry_start" }, { type: "auto_retry_end", success: false }, settled,
    ], ["agent_start", "auto_retry_start", "agent_end"]],
    ["omp goes on", [
      start, end({ yielded: false, isTerminal: false }), start, end({ yielded: true, isTerminal: true }), { type: "session_settled" },
    ], ["agent_start", "agent_start", "agent_end"]],
    ["an earlier version of omp goes on", [start, end({ isTerminal: false }), start, end({ isTerminal: true })], ["agent_start", "agent_start", "agent_end"]],
    ["an agent says nothing about it", [start, end()], ["agent_start", "agent_end"]],
  ])("%s", async (_what, steps, expected) => {
    expect((await learned(steps, expected.length)).types).toEqual(expected);
  });

  // These take longer than pi has time to settle.
  test("pi summarizes the conversation first, or it's too old to say that it has settled", async () => {
    const summarizing = [{ type: "compaction_start" }, 2_200];
    const [goesOn, isDone, old] = await Promise.all([
      learned([start, end({ willRetry: false }), ...summarizing, { type: "compaction_end", willRetry: true }, start, end({ willRetry: false }), settled], 4),
      learned([start, end({ willRetry: false }), ...summarizing, { type: "compaction_end", willRetry: false }, settled], 3),
      learned([start, end({ willRetry: false })], 2),
    ]);
    expect(goesOn.types).toEqual(["agent_start", "compaction_start", "agent_start", "agent_end"]);
    expect(isDone.types).toEqual(["agent_start", "compaction_start", "agent_end"]);
    expect(old.types).toEqual(["agent_start", "agent_end"]);
  });

  test("its last event is too large, because it repeats everything that was said", async () => {
    const { types, notices } = await learned([start, { ...end(), messages: ["$LARGE"], willRetry: false }, settled], 2);
    expect(types).toEqual(["agent_start", "agent_end"]);
    expect(notices).toEqual([]);
  });
});

describe("PiRpcClient", () => {
  test("only passes on what Riftor uses", async () => {
    const update = (event: object) => ({ type: "message_update", message: { content: "All of it" }, assistantMessageEvent: { partial: "All of it", ...event } });
    const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
    const { frames, notices } = await learned([
      { type: "turn_start" },
      { type: "message_end", message: { role: "user", content: "Hi" } },
      update({ type: "text_start" }),
      update({ type: "text_delta", delta: "Hello" }),
      { type: "tool_execution_update", partialResult: "$LARGE" },
      { type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "A screenshot" }, image] } },
      { type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: "x".repeat(50_000) }] } },
      { type: "tool_execution_end", toolName: "bash", result: "$LARGE" },
      end(),
    ], 4);
    expect(frames).toEqual([
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello" } },
      { type: "tool_execution_end", toolName: "read", result: "A screenshot\n[Image]" },
      { type: "tool_execution_end", toolName: "bash", result: "x".repeat(12_000) },
      { type: "agent_end" },
    ]);
    expect(notices).toEqual(["[stdout truncated] An update from the agent was too large and is missing"]);
  });

  test("keeps events that can't be saved until they can, in the same order", async () => {
    const answer = { type: "message_end", message: { role: "assistant", content: "Done" } };
    const delta = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Do" } };
    const error = fullDiskError();
    using _log = spyOn(console, "error").mockImplementation(() => {});
    let attempts = 0;
    const { types } = await learned([start, delta, answer, end(), 1_000, start, end()], 6, () => {
      attempts += 1;
      if (attempts === 1) throw error;
    });
    expect(types).toEqual(["agent_start", "agent_start", "message_end", "agent_end", "agent_start", "agent_end"]);
  });

  test("keeps listening if handling an event fails", async () => {
    using _log = spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const { types, notices } = await learned([start, end()], 2, () => {
      calls += 1;
      if (calls === 1) throw new Error("database or disk is full");
    });
    expect(types).toEqual(["agent_start", "agent_end"]);
    expect(notices).toEqual(["[handler error] Error: database or disk is full"]);
  });

  test("handles omp ready frames, RPC requests, and interactive UI approval roundtrip", async () => {
    const frames: Array<Record<string, unknown>> = [];
    const uiRequests: RpcUiRequestFrame[] = [];

    const client = new PiRpcClient({
      command: process.execPath,
      args: ["-e", MOCK_AGENT_SCRIPT],
      handlers: {
        onFrame: (f) => frames.push(f),
        onUiRequest: (req) => {
          uiRequests.push(req);
          if (req.method === "confirm") {
            client.respondUiConfirm(req.id, true);
          }
        },
      },
    });

    client.start();
    try {
      const state = await client.getState();
      expect((state?.model as Record<string, unknown>)?.id).toBe("mock-1");

      const models = await client.getAvailableModels();
      expect(models).toHaveLength(1);
      expect(client.availableCommands.length).toBe(1);

      await client.prompt("test target");
      await new Promise((r) => setTimeout(r, 150));

      expect(uiRequests).toHaveLength(1);
      expect(uiRequests[0]?.id).toBe("ui_confirm_1");
      const msgEnd = frames.find((f) => f.type === "message_end");
      expect(JSON.stringify(msgEnd)).toContain("Confirmed=true");
    } finally {
      client.stop();
    }
  });
});
