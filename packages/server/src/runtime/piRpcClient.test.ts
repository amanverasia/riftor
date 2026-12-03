import { describe, expect, test } from "bun:test";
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

describe("PiRpcClient", () => {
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
