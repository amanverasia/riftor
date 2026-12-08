import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TELEMETRY_NOTICE_VERSION,
  TELEMETRY_PROBE_CLASSES,
  TELEMETRY_ROLLUP_SCHEMA_VERSION,
  TELEMETRY_SCHEMA_VERSION,
  isValidTelemetryRollup,
  isValidTelemetryRollupPayload,
  isValidTelemetryRollupV1,
  type TelemetryModelRow,
  type TelemetryProbeClass,
  type TelemetryRollup,
  type TelemetryRollupV1,
  type TelemetryStatus,
} from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer } from "../index.ts";
import { NodeHub } from "../runtime/nodeHub.ts";
import { SessionManager } from "../runtime/sessionManager.ts";
import { buildRollup, isEmptyRollup, recordSessionTokenUsage } from "./rollup.ts";
import { loadTelemetrySettings, telemetrySettingsPath } from "./settings.ts";

const INSTALL_ID = "d".repeat(32);
const DAY1 = "2026-12-06";
const DAY2 = "2026-12-07";
const at = (day: string, time = "12:00:00") => `${day}T${time}.000Z`;

function zeroProbes(): Record<TelemetryProbeClass, number> {
  return Object.fromEntries(TELEMETRY_PROBE_CLASSES.map((c) => [c, 0])) as Record<TelemetryProbeClass, number>;
}

function zeroReports() {
  const fmt = { redacted: 0, unredacted: 0 };
  return { markdown: fmt, hackerone: fmt, json: fmt, sarif: fmt, html: fmt, pdf: fmt };
}

function makeModelRowV2(overrides: Partial<TelemetryModelRow> = {}): TelemetryModelRow {
  return {
    provider: "omp",
    model: "claude-opus-5.5",
    sessionsStarted: 1,
    sessionsSettled: 1,
    costUsd: 1.5,
    findingsCreated: 0,
    reviewsApproved: 0,
    reviewsRejected: 0,
    reviewsNeedMoreEvidence: 0,
    sessionsReportingUsage: 1,
    tokensInput: 1200,
    tokensOutput: 300,
    tokensCacheRead: 5000,
    tokensCacheWrite: 100,
    ...overrides,
  };
}

function makeRollupV2(overrides: Partial<TelemetryRollup> = {}): TelemetryRollup {
  return {
    schemaVersion: TELEMETRY_ROLLUP_SCHEMA_VERSION,
    kind: "rollup",
    installId: INSTALL_ID,
    version: "1.6.1",
    day: DAY2,
    models: [makeModelRowV2()],
    reportsGenerated: zeroReports(),
    probesRun: zeroProbes(),
    ...overrides,
  };
}

function makeRollupV1(overrides: Partial<TelemetryRollupV1> = {}): TelemetryRollupV1 {
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    kind: "rollup",
    installId: INSTALL_ID,
    version: "1.6.0",
    day: DAY2,
    models: [
      {
        provider: "omp",
        model: "claude-opus-5.5",
        sessionsStarted: 1,
        sessionsSettled: 1,
        costUsd: 1.5,
        findingsCreated: 0,
        reviewsApproved: 0,
        reviewsRejected: 0,
        reviewsNeedMoreEvidence: 0,
      },
    ],
    reportsGenerated: zeroReports(),
    ...overrides,
  };
}

function makeMockStatsAgentScript(statsResponse: Record<string, unknown>): string {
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
      data: { model: { provider: "anthropic", id: "claude-opus-5-5" }, isStreaming: false },
    }) + "\\n");
  } else if (msg.type === "get_session_stats") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      type: "response",
      command: "get_session_stats",
      ...STATS_RESPONSE,
    }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "PROMPT:" + msg.message }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  }
});
`;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

describe("Rollup v2 contract validators", () => {
  test("validates v2 and v1 rollups separately and accepts both via payload validator", () => {
    const v2 = makeRollupV2({ probesRun: { ...zeroProbes(), sqli: 4, ssrf: 1 } });
    const v1 = makeRollupV1();

    expect(isValidTelemetryRollup(v2)).toBe(true);
    expect(isValidTelemetryRollup(v1)).toBe(false);
    expect(isValidTelemetryRollupV1(v1)).toBe(true);
    expect(isValidTelemetryRollupV1(v2)).toBe(false);
    expect(isValidTelemetryRollupPayload(v1)).toBe(true);
    expect(isValidTelemetryRollupPayload(v2)).toBe(true);
    expect(isValidTelemetryRollupPayload(null)).toBe(false);
    expect(isValidTelemetryRollupPayload({ ...v1, extra: true })).toBe(false);
    expect(isValidTelemetryRollup({ ...v2, extra: true })).toBe(false);
    expect(isValidTelemetryRollup({ ...v2, probesRun: { ...zeroProbes(), xss: 1 } })).toBe(false);
    expect(isValidTelemetryRollup({ ...v2, models: [makeModelRowV2({ tokensInput: -1 })] })).toBe(false);
    expect(isValidTelemetryRollup({ ...v2, models: [makeModelRowV2({ tokensOutput: 1.5 })] })).toBe(false);
    expect(isValidTelemetryRollup({ ...v2, models: [makeModelRowV2({ tokensCacheRead: 1_000_000_000_001 })] })).toBe(false);
  });
});

describe("Rollup v2 token deltas, probes, and notice", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()!();
      } catch {
        // best-effort cleanup
      }
    }
  });

  function makeStores() {
    const dir = mkdtempSync(join(tmpdir(), "riftor-rollup-v2-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({ dataDir: dir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    const stores = new RiftorStores(db, dir);
    cleanups.push(() => stores.db.close());
    const local = stores.upsertLocalMachine({
      hostname: "local-test",
      os: "linux/x64",
      isKali: false,
      providers: { omp: "omp" },
      tools: [],
      wordlists: [],
      caidoDetected: false,
    });
    return { dir, config, db, stores, local };
  }

  test("buckets cumulative session tokens per UTC day, handles resets, model switches, explicit zero, and sample exclusion", () => {
    const { db, stores, local } = makeStores();
    const eng = stores.createEngagement({
      name: "Real Engagement",
      scope: { target: "https://target.example", inScope: ["target.example"], outOfScope: [], mode: "strict" },
    });

    const mkSes = (provider: "omp" | "pi" | "acp", model: string | undefined, day: string) => {
      const s = stores.createSessionRecord({
        engagementId: eng.id,
        machineId: local.id,
        provider,
        role: "tester",
        title: "Session",
        model,
        workdir: "/tmp/work",
      });
      db.query("UPDATE sessions SET created_at = ? WHERE id = ?").run(at(day), s.id);
      return stores.getSession(s.id)!;
    };

    // Session spanning DAY1 -> DAY2, plus a process-restart counter reset on DAY2.
    const multiDay = mkSes("omp", "claude-opus-5-5", DAY1);
    recordSessionTokenUsage(db, multiDay, { input: 1000, output: 200, cacheRead: 4000, cacheWrite: 50 }, new Date(at(DAY1, "23:00:00")));
    recordSessionTokenUsage(db, multiDay, { input: 2500, output: 500, cacheRead: 9000, cacheWrite: 150 }, new Date(at(DAY2, "01:00:00")));
    // Restart dropped cumulative counter below watermark -> full new counter becomes DAY2 delta.
    recordSessionTokenUsage(db, multiDay, { input: 400, output: 100, cacheRead: 1000, cacheWrite: 20 }, new Date(at(DAY2, "02:00:00")));

    // Mid-session model switch attributes new turn delta to the active model, normalized.
    const switched = { ...multiDay, model: "acme-internal-finetune" };
    recordSessionTokenUsage(db, switched, { input: 700, output: 150, cacheRead: 1500, cacheWrite: 30 }, new Date(at(DAY2, "03:00:00")));

    // Explicit zero usage still counts sessionsReportingUsage = 1; non-reporting ACP session has 0.
    const zeroSes = mkSes("pi", "gpt-6", DAY2);
    recordSessionTokenUsage(db, zeroSes, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, new Date(at(DAY2, "04:00:00")));
    mkSes("acp", undefined, DAY2);

    // Sample engagement session is excluded.
    const sample = seedSampleEngagement(stores).engagement;
    const sampleSes = stores.createSessionRecord({
      engagementId: sample.id,
      machineId: local.id,
      provider: "omp",
      role: "tester",
      title: "Sample",
      model: "claude-opus-5-5",
      workdir: "/tmp/sample",
    });
    recordSessionTokenUsage(db, sampleSes, { input: 99999, output: 99999, cacheRead: 0, cacheWrite: 0 }, new Date(at(DAY2, "05:00:00")));

    const r1 = buildRollup(db, INSTALL_ID, DAY1, "1.6.1");
    expect(isValidTelemetryRollup(r1)).toBe(true);
    expect(r1.models).toEqual([
      makeModelRowV2({
        provider: "omp",
        model: "claude-opus-5.5",
        sessionsStarted: 1,
        sessionsSettled: 0,
        costUsd: 0,
        sessionsReportingUsage: 1,
        tokensInput: 1000,
        tokensOutput: 200,
        tokensCacheRead: 4000,
        tokensCacheWrite: 50,
      }),
    ]);

    const r2 = buildRollup(db, INSTALL_ID, DAY2, "1.6.1");
    expect(isValidTelemetryRollup(r2)).toBe(true);
    const byKey = Object.fromEntries(r2.models.map((m) => [`${m.provider}/${m.model}`, m]));
    expect(byKey["omp/claude-opus-5.5"]).toMatchObject({
      sessionsStarted: 0,
      sessionsReportingUsage: 1,
      tokensInput: 1500 + 400,
      tokensOutput: 300 + 100,
      tokensCacheRead: 5000 + 1000,
      tokensCacheWrite: 100 + 20,
    });
    expect(byKey["omp/other"]).toMatchObject({
      sessionsReportingUsage: 1,
      tokensInput: 300,
      tokensOutput: 50,
      tokensCacheRead: 500,
      tokensCacheWrite: 10,
    });
    expect(byKey["pi/gpt-6"]).toMatchObject({
      sessionsStarted: 1,
      sessionsReportingUsage: 1,
      tokensInput: 0,
      tokensOutput: 0,
      tokensCacheRead: 0,
      tokensCacheWrite: 0,
    });
    expect(byKey["acp/unreported"]).toMatchObject({
      sessionsStarted: 1,
      sessionsReportingUsage: 0,
      tokensInput: 0,
    });
    expect(JSON.stringify(r2)).not.toContain("acme-internal-finetune");
    expect(JSON.stringify(r2)).not.toContain("99999");
  });

  test("SessionManager records tokens from get_session_stats into daily rollup", async () => {
    const { dir, config, db, stores } = makeStores();
    const workDir = join(dir, "work");
    mkdirSync(workDir, { recursive: true });
    const wsHub = new WsHub();
    const nodeHub = new NodeHub(stores, wsHub, config);
    const sessionManager = new SessionManager(stores, wsHub, config, nodeHub);
    cleanups.push(() => {
      sessionManager.shutdown();
      nodeHub.disconnectAll();
    });

    const eng = stores.createEngagement({
      name: "Live Stats Token Eng",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const ses = await sessionManager.createSession({
      engagementId: eng.id,
      machineId: "mch_local",
      provider: "omp",
      role: "operator",
      title: "Token Session",
      workdir: workDir,
      customCommand: {
        command: process.execPath,
        args: [
          "-e",
          makeMockStatsAgentScript({
            success: true,
            data: {
              tokens: { input: 2200, output: 450, cacheRead: 8000, cacheWrite: 120, total: 10770 },
              cost: 0.75,
            },
          }),
        ],
      },
    });

    await sessionManager.sendPrompt(ses.id, "Turn 1");
    await waitForCondition(
      () =>
        stores.getSession(ses.id)?.status === "idle" &&
        stores.getSession(ses.id)?.costUsd === 0.75 &&
        Boolean(db.query("SELECT day FROM telemetry_token_daily WHERE session_id = ?").get(ses.id)),
    );

    const row = db.query("SELECT day FROM telemetry_token_daily WHERE session_id = ?").get(ses.id) as { day: string };
    const rollup = buildRollup(db, INSTALL_ID, row.day, "1.6.1");
    expect(isValidTelemetryRollup(rollup)).toBe(true);
    expect(rollup.models[0]).toMatchObject({
      provider: "omp",
      model: "claude-opus-5.5",
      sessionsStarted: 1,
      costUsd: 0.75,
      sessionsReportingUsage: 1,
      tokensInput: 2200,
      tokensOutput: 450,
      tokensCacheRead: 8000,
      tokensCacheWrite: 120,
    });
  });

  test("counts riftor_probe runs server-side by class while excluding sample, non-probe, malformed, and unknown calls", () => {
    const { db, stores, local } = makeStores();
    const eng = stores.createEngagement({
      name: "Probe Telemetry Eng",
      scope: { target: "https://secret-probe-target.internal", inScope: ["secret-probe-target.internal"], outOfScope: [], mode: "strict" },
    });
    const ses = stores.createSessionRecord({
      engagementId: eng.id,
      machineId: local.id,
      provider: "omp",
      role: "tester",
      title: "Probe Session",
      model: "claude-opus-5-5",
      workdir: "/tmp/work",
    });
    db.query("UPDATE sessions SET created_at = ? WHERE id = ?").run(at(DAY1), ses.id);

    const addMsg = (sessionId: string, toolName: string, rawJson: string | null, day: string, kind = "tool_call") => {
      db.query(
        `INSERT INTO session_messages (id, session_id, seq, role, kind, content, tool_name, tool_call_id, tool_input_json, is_error, created_at)
         VALUES (?, ?, ?, 'tool', ?, ?, ?, NULL, ?, 0, ?)`,
      ).run(
        `msg_${Math.random()}`,
        sessionId,
        Math.floor(Math.random() * 1_000_000),
        kind,
        `Running ${toolName}`,
        toolName,
        rawJson,
        at(day),
      );
    };

    addMsg(ses.id, "riftor_probe", JSON.stringify({ vulnClass: "sqli", url: "https://secret-probe-target.internal/SENTINEL_URL", param: "SENTINEL_PARAM" }), DAY2);
    addMsg(ses.id, "riftor_probe", JSON.stringify({ vulnClass: "sqli", url: "https://secret-probe-target.internal/2" }), DAY2);
    addMsg(ses.id, "riftor_probe", JSON.stringify({ vulnClass: "ssrf", url: "https://secret-probe-target.internal/3" }), DAY2);
    addMsg(ses.id, "riftor_probe", JSON.stringify({ vulnClass: "SENTINEL_BOGUS_CLASS" }), DAY2);
    addMsg(ses.id, "riftor_probe", "{bad-json", DAY2);
    addMsg(ses.id, "riftor_http", JSON.stringify({ vulnClass: "sqli" }), DAY2);
    addMsg(ses.id, "riftor_probe", JSON.stringify({ vulnClass: "lfi" }), DAY2, "tool_result");
    addMsg(ses.id, "riftor_probe", JSON.stringify({ vulnClass: "cmd" }), DAY1);

    // Sample engagement probes are excluded.
    const sample = seedSampleEngagement(stores).engagement;
    const sampleSes = stores.createSessionRecord({
      engagementId: sample.id,
      machineId: local.id,
      provider: "omp",
      role: "tester",
      title: "Sample Probe",
      workdir: "/tmp/sample",
    });
    addMsg(sampleSes.id, "riftor_probe", JSON.stringify({ vulnClass: "crlf" }), DAY2);

    const rollup = buildRollup(db, INSTALL_ID, DAY2, "1.6.1");
    expect(isValidTelemetryRollup(rollup)).toBe(true);
    expect(isEmptyRollup(rollup)).toBe(false);
    expect(rollup.probesRun).toEqual({
      ...zeroProbes(),
      sqli: 2,
      ssrf: 1,
    });

    const serialized = JSON.stringify(rollup);
    expect(serialized).not.toContain("SENTINEL");
    expect(serialized).not.toContain("secret-probe-target");
  });

  test("notice version bump re-prompts admins who acknowledged v2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "riftor-notice-v3-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const adminToken = "rollup-v3-notice-admin";
    const srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: adminToken, telemetry: false });
    cleanups.push(() => srv.stop());

    const path = telemetrySettingsPath(dir);
    loadTelemetrySettings(dir);
    const current = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({ ...current, noticeAcknowledgedAt: "2026-12-01T00:00:00.000Z", noticeAcknowledgedVersion: 2 }),
    );

    const getStatus = async () =>
      ((await (await fetch(`${srv.url}/api/settings/telemetry`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as {
        status: TelemetryStatus;
      }).status;

    expect((await getStatus()).noticeAcknowledged).toBe(false);
    await fetch(`${srv.url}/api/settings/telemetry`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ acknowledgeNotice: true }),
    });
    expect((await getStatus()).noticeAcknowledged).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).noticeAcknowledgedVersion).toBe(TELEMETRY_NOTICE_VERSION);
  });
});
