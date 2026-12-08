import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, type AcpHandlers, type AcpServerRequest } from "./acpClient.ts";

/**
 * Minimal mock ACP agent:
 * - answers initialize / session/new
 * - streams one agent_message_chunk per prompt
 * - prompt text "PERMISSION" makes it send a `session/request_permission`
 *   request (id 9001) and wait for the answer before ending the turn
 * - prompt text "HANG" waits for `session/cancel`
 * - prompt text "FAIL" answers with a JSON-RPC error
 */
const MOCK_ACP_AGENT = `
  const readline = require("node:readline");
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  let promptId = null;
  const finish = (stopReason) => {
    if (promptId === null) return;
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason } });
    promptId = null;
  };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      return;
    }
    if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_mock_acp" } });
      return;
    }
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      const text = (msg.params.prompt || []).map((p) => p.text || "").join("");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess_mock_acp",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chunk:" + text } },
        },
      });
      if (text.includes("PERMISSION")) {
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            sessionId: "sess_mock_acp",
            toolCall: { toolCallId: "tc1", title: "Run curl", kind: "execute" },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        return;
      }
      if (text.includes("HANG")) return;
      if (text.includes("FAIL")) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mock turn failure" } });
        promptId = null;
        return;
      }
      finish("end_turn");
      return;
    }
    if (msg.method === "session/cancel") {
      finish("cancelled");
      return;
    }
    if (msg.id === 9001 && (msg.result || msg.error)) {
      finish("end_turn");
    }
  });
`;

describe("AcpClient", () => {
  let tmpDir: string;
  let scriptPath: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-acp-client-test-"));
    scriptPath = join(tmpDir, "mock-acp-agent.cjs");
    writeFileSync(scriptPath, MOCK_ACP_AGENT, { mode: 0o600 });
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startClient(handlers: AcpHandlers = {}): Promise<AcpClient> {
    const client = new AcpClient({
      command: process.execPath,
      args: [scriptPath],
      cwd: tmpDir,
      handlers,
    });
    client.start();
    await client.initialize(tmpDir);
    return client;
  }

  test("streams session/update notifications and resolves prompt turns", async () => {
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = await startClient({
      onNotification: (method, params) => notifications.push({ method, params }),
    });
    try {
      const result = (await client.prompt("hello")) as { stopReason?: string };
      expect(result.stopReason).toBe("end_turn");

      const update = notifications.find((n) => n.method === "session/update");
      expect(update).toBeDefined();
      const u = update!.params.update as Record<string, unknown>;
      expect(u.sessionUpdate).toBe("agent_message_chunk");
      expect((u.content as Record<string, unknown>).text).toBe("chunk:hello");
    } finally {
      client.stop();
    }
  });

  test("delivers agent-initiated permission requests to onRequest and answers them", async () => {
    const requests: AcpServerRequest[] = [];
    let client: AcpClient | null = null;
    client = await startClient({
      onRequest: (req) => {
        requests.push(req);
        if (req.method === "session/request_permission") {
          client!.respondPermission(req.id, "allow-once");
        }
      },
    });
    try {
      const result = (await client.prompt("PERMISSION")) as { stopReason?: string };
      expect(result.stopReason).toBe("end_turn");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe("session/request_permission");
      expect(requests[0]!.id).toBe(9001);
      const options = requests[0]!.params.options as Array<Record<string, unknown>>;
      expect(options.map((o) => o.optionId)).toEqual(["allow-once", "reject-once"]);
    } finally {
      client.stop();
    }
  });

  test("cancel() ends a hanging turn with stopReason cancelled", async () => {
    const client = await startClient();
    try {
      const turn = client.startPrompt("HANG");
      // Give the agent a moment to receive the prompt before cancelling.
      await new Promise((r) => setTimeout(r, 50));
      expect(client.cancel()).toBe(true);
      const result = (await turn.done) as { stopReason?: string };
      expect(result.stopReason).toBe("cancelled");
    } finally {
      client.stop();
    }
  });

  test("rejects a prompt when the agent answers with a JSON-RPC error", async () => {
    const client = await startClient();
    try {
      await expect(client.prompt("FAIL")).rejects.toThrow(/mock turn failure/);
    } finally {
      client.stop();
    }
  });
});
