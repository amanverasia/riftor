import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWsEvent } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";
import { parseSessionStats } from "./sessionStats.ts";

function makeMockAgentScript(statsResponse: Record<string, unknown>): string {
  const statsJson = JSON.stringify(statsResponse);
  return `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const STATS_RESPONSE = ${statsJson};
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
  } else if (msg.type === "get_session_stats") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_session_stats",
      ...STATS_RESPONSE
    }) + "\\n");
  } else if (msg.type === "prompt" || msg.type === "steer") {
    const tag = msg.type === "steer" ? "STEER:" : "PROMPT:";
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: tag + msg.message }] }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

describe("parseSessionStats", () => {
  test("reads the real pi / omp wire shape (cost is a number)", () => {
    expect(
      parseSessionStats({
        sessionId: "x",
        tokens: { input: 1200, output: 340, reasoning: 20, cacheRead: 9000, cacheWrite: 50, total: 10590 },
        cost: 0.4213,
        premiumRequests: 0,
      }),
    ).toEqual({
      costUsd: 0.4213,
      tokens: { input: 1200, output: 340, cacheRead: 9000, cacheWrite: 50 },
    });
  });

  test("accepts the legacy { cost: { total } } form", () => {
    expect(parseSessionStats({ cost: { total: 2.5 } })).toEqual({ costUsd: 2.5 });
  });

  test("keeps explicit zero values", () => {
    expect(
      parseSessionStats({
        cost: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }),
    ).toEqual({
      costUsd: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  });

  test("ignores missing, malformed, negative, NaN, and Infinity values", () => {
    expect(parseSessionStats({})).toEqual({});
    expect(parseSessionStats(null)).toEqual({});
    expect(parseSessionStats([])).toEqual({});
    expect(parseSessionStats({ cost: -1, tokens: { input: "12", output: 3 } })).toEqual({});
    expect(parseSessionStats({ cost: Number.NaN })).toEqual({});
    expect(parseSessionStats({ cost: Number.POSITIVE_INFINITY })).toEqual({});
  });

  test("truncates token counts and defaults omitted cache fields to zero", () => {
    expect(parseSessionStats({ tokens: { input: 5.9, output: 2 } })).toEqual({
      tokens: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
    });
  });
});

describe("SessionManager get_session_stats cost recording", () => {
  let tmpDir: string;
  let workDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let broadcasts: ServerWsEvent[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-stats-test-"));
    workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    stores.upsertLocalMachine({
      hostname: "local-test",
      os: "linux/x64",
      isKali: false,
      providers: { omp: "omp" },
      tools: [],
      wordlists: [],
      caidoDetected: false,
    });
    wsHub = new WsHub();
    broadcasts = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (event: ServerWsEvent) => {
      broadcasts.push(event);
      origBroadcast(event);
    };
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createMockSession(engagementId: string, statsResponse: Record<string, unknown>) {
    return sessionManager.createSession({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "operator",
      title: "Mock Stats Session",
      workdir: workDir,
      customCommand: {
        command: process.execPath,
        args: ["-e", makeMockAgentScript(statsResponse)],
      },
    });
  }

  test("records numeric cost from pi/omp wire format and triggers budget enforcement", async () => {
    const eng = stores.createEngagement({
      name: "Budgeted Engagement",
      budgetUsd: 1.0,
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const ses = await createMockSession(eng.id, {
      success: true,
      data: {
        tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 },
        cost: 1.25,
      },
    });

    await sessionManager.sendPrompt(ses.id, "Turn 1");
    await waitForCondition(
      () =>
        stores.listSessionMessages(ses.id).some((m) => m.role === "assistant" && m.content === "PROMPT:Turn 1") &&
        stores.getSession(ses.id)?.status === "idle" &&
        stores.getSession(ses.id)?.costUsd === 1.25,
    );

    const costEvents = broadcasts.filter(
      (ev) => ev.type === "session.updated" && ev.session.id === ses.id && ev.session.costUsd === 1.25,
    );
    expect(costEvents.length).toBeGreaterThanOrEqual(1);

    await sessionManager.sendPrompt(ses.id, "Turn 2");
    const blocked = stores.getSession(ses.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.errorCategory).toBe("approval_blocked");

    const gate = stores.listApprovals("pending").find((a) => a.sessionId === ses.id && a.kind === "budget_limit");
    expect(gate).toBeDefined();
    expect(gate?.details.pendingPrompt).toBe("Turn 2");
    expect(stores.listSessionMessages(ses.id).some((m) => m.content.includes("Turn 2"))).toBe(false);
  });

  test("ignores failed get_session_stats responses even when data contains cost", async () => {
    const eng = stores.createEngagement({
      name: "Failed Stats Engagement",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const ses = await createMockSession(eng.id, {
      success: false,
      error: "stats unavailable",
      data: { cost: 99 },
    });

    await sessionManager.sendPrompt(ses.id, "Turn 1");
    await waitForCondition(
      () =>
        stores.listSessionMessages(ses.id).some((m) => m.role === "assistant" && m.content === "PROMPT:Turn 1") &&
        stores.getSession(ses.id)?.status === "idle",
    );
    await new Promise((r) => setTimeout(r, 100));

    expect(stores.getSession(ses.id)?.costUsd).toBe(0);
  });
});
