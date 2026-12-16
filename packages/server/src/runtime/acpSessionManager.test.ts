import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, MachineCapabilities } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager, type SessionTurnResult } from "./sessionManager.ts";

const LOCAL_CAPS: MachineCapabilities = {
  hostname: "local-test",
  os: "darwin",
  isKali: false,
  providers: { omp: "omp", pi: "pi" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

/**
 * Mock ACP agent (JSON-RPC over stdio), driven by prompt text:
 * - always streams an `agent_message_chunk`
 * - "PERMISSION" sends `session/request_permission` (id 9001) and waits;
 *   the answer is written to the outcome file (argv[2])
 * - "UNSUPPORTED" sends an `fs/read_text_file` request (id 9002) and waits
 * - "HANG" waits for `session/cancel`
 * - "FAIL" answers the prompt with a JSON-RPC error
 */
const MOCK_ACP_AGENT = `
  const fs = require("node:fs");
  const readline = require("node:readline");
  const outcomeFile = process.argv[2] || "";
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const record = (value) => { if (outcomeFile) fs.writeFileSync(outcomeFile, JSON.stringify(value)); };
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
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP says: " + text } },
        },
      });
      if (text.includes("PERMISSION")) {
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            sessionId: "sess_mock_acp",
            toolCall: {
              toolCallId: "tc1",
              title: "Run curl against example.test",
              kind: "execute",
              rawInput: { command: "curl example.test" },
            },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        return;
      }
      if (text.includes("UNSUPPORTED")) {
        send({ jsonrpc: "2.0", id: 9002, method: "fs/read_text_file", params: { sessionId: "sess_mock_acp", path: "/tmp/x" } });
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
      record(msg.result || msg.error);
      const outcome = msg.result && msg.result.outcome;
      finish(outcome && outcome.outcome === "selected" ? "end_turn" : "cancelled");
      return;
    }
    if (msg.id === 9002 && (msg.result !== undefined || msg.error)) {
      record(msg.error || msg.result);
      finish("end_turn");
    }
  });
`;

function waitFor(cond: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (cond()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

describe("SessionManager ACP runtime", () => {
  let tmpDir: string;
  let workDir: string;
  let scriptPath: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let engagementId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-acp-session-test-"));
    workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    scriptPath = join(tmpDir, "mock-acp-agent.cjs");
    writeFileSync(scriptPath, MOCK_ACP_AGENT, { mode: 0o600 });

    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    wsHub = new WsHub();
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);

    const eng = stores.createEngagement({
      name: "ACP Runtime Test",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function outcomePath(name: string): string {
    return join(tmpDir, `${name}-outcome.json`);
  }

  async function createAcpSession(
    title: string,
    outcomeFile: string,
    extra: { initialPrompt?: string } = {},
  ): Promise<AgentSession> {
    return await sessionManager.createSession({
      engagementId,
      machineId: "mch_local",
      provider: "acp",
      role: "tester",
      title,
      workdir: workDir,
      customCommand: { command: process.execPath, args: [scriptPath, outcomeFile] },
      ...extra,
    });
  }

  test("refuses a session on a remote node, which can't speak ACP", async () => {
    const node = stores.addMachine({ name: "kali", kind: "remote_daemon" });
    await expect(sessionManager.createSession({ engagementId, machineId: node.id, provider: "acp" })).rejects.toThrow(
      "ACP sessions don't run on remote nodes. Choose omp or pi instead.",
    );
    expect(stores.listSessions(engagementId)).toEqual([]);
  });

  test("ACP turns fire idle listeners and record completed turns", async () => {
    const session = await createAcpSession("ACP idle", outcomePath("idle"));

    const results: SessionTurnResult[] = [];
    sessionManager.onSessionIdle(session.id, (res) => results.push(res));
    await sessionManager.sendPrompt(session.id, "hello");

    await waitFor(() => results.length === 1, 4_000, "idle listener");
    expect(results[0]).toEqual({ ok: true });
    expect(stores.getSession(session.id)!.status).toBe("idle");

    const assistant = stores
      .listSessionMessages(session.id)
      .filter((m) => m.role === "assistant")
      .map((m) => m.content);
    expect(assistant).toContain("ACP says: hello");

    // A second registration returns the completed turn immediately, which
    // only happens when completedTurns/lastCompletedResult were recorded.
    const replay: SessionTurnResult[] = [];
    sessionManager.onSessionIdle(session.id, (res) => replay.push(res));
    await new Promise((r) => setTimeout(r, 0));
    expect(replay).toEqual([{ ok: true }]);
  });

  test("routes ACP permission requests into the approval flow and answers the agent", async () => {
    const outcomeFile = outcomePath("permission");
    const session = await createAcpSession("ACP permission", outcomeFile);

    await sessionManager.sendPrompt(session.id, "PERMISSION please");
    await waitFor(
      () => stores.listApprovals("pending").some((a) => a.sessionId === session.id),
      4_000,
      "pending approval",
    );
    const approval = stores.listApprovals("pending").find((a) => a.sessionId === session.id)!;
    expect(approval.kind).toBe("dangerous_command");
    expect(approval.rpcRequestId).toBe("acp:9001");
    expect(approval.options).toEqual(["Allow once", "Reject"]);
    expect(stores.getSession(session.id)!.status).toBe("blocked");

    sessionManager.resolveApproval(approval.id, { approved: true, resolvedBy: "Test Operator" });

    await waitFor(() => existsSync(outcomeFile), 4_000, "agent permission answer");
    expect(JSON.parse(readFileSync(outcomeFile, "utf8"))).toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    await waitFor(() => stores.getSession(session.id)!.status === "idle", 4_000, "idle after approval");
    expect(stores.getApproval(approval.id)!.status).toBe("approved");
  });

  test("a denied ACP permission selects the reject option", async () => {
    const outcomeFile = outcomePath("denied");
    const session = await createAcpSession("ACP denied", outcomeFile);

    await sessionManager.sendPrompt(session.id, "PERMISSION denied");
    await waitFor(
      () => stores.listApprovals("pending").some((a) => a.sessionId === session.id),
      4_000,
      "pending approval",
    );
    const approval = stores.listApprovals("pending").find((a) => a.sessionId === session.id)!;
    sessionManager.resolveApproval(approval.id, { approved: false, resolvedBy: "Test Operator" });

    await waitFor(() => existsSync(outcomeFile), 4_000, "agent permission answer");
    expect(JSON.parse(readFileSync(outcomeFile, "utf8"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    await waitFor(() => stores.getSession(session.id)!.status === "idle", 4_000, "idle after denial");
    expect(stores.getApproval(approval.id)!.status).toBe("denied");
  });

  test("abortSession cancels the ACP turn and expires a pending permission gate", async () => {
    const outcomeFile = outcomePath("abort");
    const session = await createAcpSession("ACP abort", outcomeFile);

    await sessionManager.sendPrompt(session.id, "PERMISSION hang");
    await waitFor(
      () => stores.listApprovals("pending").some((a) => a.sessionId === session.id),
      4_000,
      "pending approval",
    );
    const approval = stores.listApprovals("pending").find((a) => a.sessionId === session.id)!;

    await sessionManager.abortSession(session.id);

    await waitFor(() => stores.getApproval(approval.id)!.status === "expired", 4_000, "expired approval");
    await waitFor(() => stores.getSession(session.id)!.status === "idle", 4_000, "idle after abort");
    expect(JSON.parse(readFileSync(outcomeFile, "utf8"))).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });

  test("abortSession cancels a hanging ACP turn", async () => {
    const session = await createAcpSession("ACP hang", outcomePath("hang"));
    await sessionManager.sendPrompt(session.id, "HANG");
    await waitFor(() => stores.getSession(session.id)!.status === "working", 4_000, "working");

    await sessionManager.abortSession(session.id);

    await waitFor(() => stores.getSession(session.id)!.status === "idle", 4_000, "idle after cancel");
  });

  test("a failed initial ACP prompt marks the session errored instead of rejecting unhandled", async () => {
    const session = await createAcpSession("ACP initial failure", outcomePath("initial"), {
      initialPrompt: "FAIL",
    });

    await waitFor(() => stores.getSession(session.id)!.status === "error", 4_000, "errored session");
    const errored = stores.getSession(session.id)!;
    expect(errored.statusDetail).toContain("mock turn failure");
    expect(errored.errorCategory).toBeTruthy();
  });

  test("answers unsupported ACP server requests with method-not-found", async () => {
    const outcomeFile = outcomePath("unsupported");
    const session = await createAcpSession("ACP unsupported", outcomeFile);

    await sessionManager.sendPrompt(session.id, "UNSUPPORTED please");

    await waitFor(() => existsSync(outcomeFile), 4_000, "method-not-found answer");
    expect(JSON.parse(readFileSync(outcomeFile, "utf8"))).toMatchObject({
      code: -32601,
    });
    await waitFor(() => stores.getSession(session.id)!.status === "idle", 4_000, "idle after unsupported");
  });
});
