import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TELEMETRY_NOTICE_VERSION,
  isValidTelemetryHeartbeat,
  isValidTelemetryRollup,
  type TelemetryPreview,
  type TelemetryStatus,
} from "@riftor/contracts";
import {
  RiftorStores,
  openDatabase,
  recordSessionTokenUsage,
  startRiftorServer,
  telemetrySettingsPath,
} from "@riftor/server";
import { apiRequest, resolveClientTarget } from "./client.ts";
import { parseCliArgs } from "./args.ts";
import { runTelemetryCommand } from "./telemetry.ts";

const CONN_FLAGS = ["url", "data-dir", "port", "host", "token", "timeout"] as const;
const NO_ENV: Record<string, string | undefined> = {};
const NOW = new Date("2026-12-08T12:00:00.000Z");
const YESTERDAY = "2026-12-07";
const CLI_ENTRY = join(import.meta.dir, "index.ts");

function runCapture(
  args: string[],
  flags: Record<string, string | boolean>,
  opts: { env?: Record<string, string | undefined>; release?: boolean } = {},
): Promise<string[]> {
  const lines: string[] = [];
  return runTelemetryCommand(args, flags, CONN_FLAGS, {
    env: opts.env ?? NO_ENV,
    release: opts.release,
    now: () => NOW,
    log: (line) => lines.push(line),
  }).then(() => lines);
}

describe("riftor telemetry CLI", () => {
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

  function makeTmp(prefix = "riftor-cli-telemetry-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  test("--data-dir without a directory is an error and changes no other installation", async () => {
    const home = makeTmp();
    const env = { RIFTOR_DATA_DIR: join(home, "from-env") };
    for (const sub of ["status", "preview", "on", "off"]) {
      for (const arg of ["--data-dir", "--data-dir=", "--data-dir=  "]) {
        const { positional, flags } = parseCliArgs([sub, arg, "--json"]);
        await expect(runTelemetryCommand(positional, flags, CONN_FLAGS, { home, env })).rejects.toThrow(/Invalid --data-dir/);
      }
    }
    expect(readdirSync(home)).toEqual([]);

    // Without the flag, the environment still comes before the home directory.
    const { positional, flags } = parseCliArgs(["off"]);
    await runTelemetryCommand(positional, flags, CONN_FLAGS, { home, env, log: () => {} });
    await runTelemetryCommand(positional, flags, CONN_FLAGS, { home, env: NO_ENV, log: () => {} });
    expect(readdirSync(home).sort()).toEqual([".riftor", "from-env"]);
  });

  test("status on a non-existent dataDir creates no files and reports default enabled=true", async () => {
    const root = makeTmp();
    const dataDir = join(root, "never-started");
    const lines = await runCapture(["status"], { "data-dir": dataDir, json: true }, { release: true });

    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(telemetrySettingsPath(dataDir))).toBe(false);

    const parsed = JSON.parse(lines[0]!) as { status: TelemetryStatus; settingsPath: string };
    expect(parsed.settingsPath).toBe(telemetrySettingsPath(dataDir));
    expect(parsed.status).toMatchObject({
      enabled: true,
      active: true,
      reason: "enabled",
      noticeAcknowledged: false,
    });
  });

  test("off and on create telemetry.json with 0600 permissions, persist state, and acknowledge notice", async () => {
    const root = makeTmp();
    const dataDir = join(root, "fresh-data");

    const offLines = await runCapture(["off"], { "data-dir": dataDir, json: true }, { release: true });
    const offStatus = (JSON.parse(offLines[0]!) as { status: TelemetryStatus }).status;
    expect(offStatus).toMatchObject({ enabled: false, active: false, reason: "disabled_by_setting", noticeAcknowledged: true });

    const settingsPath = telemetrySettingsPath(dataDir);
    expect(existsSync(settingsPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
    }
    const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      enabled: boolean;
      noticeAcknowledgedVersion?: number;
    };
    expect(saved.enabled).toBe(false);
    expect(saved.noticeAcknowledgedVersion).toBe(TELEMETRY_NOTICE_VERSION);

    const statusLines = await runCapture(["status"], { "data-dir": dataDir, json: true }, { release: true });
    expect((JSON.parse(statusLines[0]!) as { status: TelemetryStatus }).status.enabled).toBe(false);

    const onLines = await runCapture(["on"], { "data-dir": dataDir, json: true }, { release: true });
    const onStatus = (JSON.parse(onLines[0]!) as { status: TelemetryStatus }).status;
    expect(onStatus).toMatchObject({ enabled: true, active: true, reason: "enabled", noticeAcknowledged: true });
  });

  test("DO_NOT_TRACK=1 and RIFTOR_TELEMETRY=0 override saved enabled=true", async () => {
    const dataDir = makeTmp();
    await runCapture(["on"], { "data-dir": dataDir }, { release: true });

    for (const [key, val] of [
      ["DO_NOT_TRACK", "1"],
      ["RIFTOR_TELEMETRY", "0"],
    ] as const) {
      const lines = await runCapture(["status"], { "data-dir": dataDir, json: true }, { env: { [key]: val }, release: true });
      const parsed = JSON.parse(lines[0]!) as { status: TelemetryStatus };
      expect(parsed.status).toMatchObject({
        enabled: true,
        active: false,
        reason: "disabled_by_env",
        envVar: key,
      });
    }
  });

  test("corrupted telemetry.json reports settings_unreadable on status and recovers with off", async () => {
    const dataDir = makeTmp();
    writeFileSync(telemetrySettingsPath(dataDir), "{bad json", "utf8");

    const statusLines = await runCapture(["status"], { "data-dir": dataDir, json: true }, { release: true });
    expect((JSON.parse(statusLines[0]!) as { status: TelemetryStatus }).status).toMatchObject({
      enabled: false,
      active: false,
      reason: "settings_unreadable",
    });

    const offLines = await runCapture(["off"], { "data-dir": dataDir, json: true }, { release: true });
    expect((JSON.parse(offLines[0]!) as { status: TelemetryStatus }).status).toMatchObject({
      enabled: false,
      active: false,
      reason: "disabled_by_setting",
    });
  });

  test("preview offline on a non-existent dataDir returns valid heartbeat and Rollup v2 without creating files", async () => {
    const root = makeTmp();
    const dataDir = join(root, "never-existed");

    const lines = await runCapture(["preview"], { "data-dir": dataDir, json: true }, { release: true });
    expect(existsSync(dataDir)).toBe(false);

    const preview = JSON.parse(lines[0]!) as TelemetryPreview;
    expect(isValidTelemetryHeartbeat(preview.heartbeat)).toBe(true);
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);
    expect(preview.rollup.day).toBe(YESTERDAY);
    expect(preview.rollup.models).toEqual([]);
  });

  test("preview offline on a populated riftor.db aggregates yesterday's tokens and probes read-only", async () => {
    const dataDir = makeTmp();
    const dbPath = join(dataDir, "riftor.db");
    const db = openDatabase(dbPath);
    const stores = new RiftorStores(db, dataDir);
    const local = stores.upsertLocalMachine({
      hostname: "local-test",
      os: "linux/x64",
      isKali: false,
      providers: { omp: "omp" },
      tools: [],
      wordlists: [],
      caidoDetected: false,
    });
    const eng = stores.createEngagement({
      name: "CLI Preview Eng",
      scope: { target: "https://example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const ses = stores.createSessionRecord({
      engagementId: eng.id,
      machineId: local.id,
      provider: "omp",
      role: "tester",
      title: "Preview Session",
      model: "claude-opus-5-5",
      workdir: "/tmp/work",
    });
    db.query("UPDATE sessions SET created_at = ?, cost_usd = ? WHERE id = ?").run(`${YESTERDAY}T10:00:00.000Z`, 1.25, ses.id);
    recordSessionTokenUsage(
      db,
      stores.getSession(ses.id)!,
      { input: 3300, output: 700, cacheRead: 12000, cacheWrite: 50 },
      new Date(`${YESTERDAY}T11:00:00.000Z`),
    );
    db.query(
      `INSERT INTO session_messages (id, session_id, seq, role, kind, content, tool_name, tool_call_id, tool_input_json, is_error, created_at)
       VALUES ('msg_p1', ?, 1, 'tool', 'tool_call', 'Running riftor_probe', 'riftor_probe', NULL, ?, 0, ?)`,
    ).run(ses.id, JSON.stringify({ vulnClass: "ssrf", url: "https://example.test/fetch" }), `${YESTERDAY}T11:30:00.000Z`);
    db.close();

    const lines = await runCapture(["preview"], { "data-dir": dataDir, json: true }, { release: true });
    const preview = JSON.parse(lines[0]!) as TelemetryPreview;
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);
    expect(preview.rollup.models[0]).toMatchObject({
      provider: "omp",
      model: "claude-opus-5.5",
      sessionsStarted: 1,
      costUsd: 1.25,
      sessionsReportingUsage: 1,
      tokensInput: 3300,
      tokensOutput: 700,
      tokensCacheRead: 12000,
      tokensCacheWrite: 50,
    });
    expect(preview.rollup.probesRun.ssrf).toBe(1);
    expect(existsSync(telemetrySettingsPath(dataDir))).toBe(false);
  });

  test("preview offline succeeds on a pre-1.6 SQLite DB lacking telemetry tables without migrating it", async () => {
    const dataDir = makeTmp();
    const dbPath = join(dataDir, "riftor.db");
    const db = openDatabase(dbPath);
    db.exec("DROP TABLE telemetry_counters;");
    db.exec("DROP TABLE telemetry_token_daily;");
    db.exec("DROP TABLE session_token_watermarks;");
    db.exec("DROP TABLE telemetry_state;");
    db.close();

    const lines = await runCapture(["preview"], { "data-dir": dataDir, json: true }, { release: true });
    const preview = JSON.parse(lines[0]!) as TelemetryPreview;
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);

    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const tables = (
        checkDb.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).not.toContain("telemetry_counters");
      expect(tables).not.toContain("telemetry_token_daily");
      expect(tables).not.toContain("session_token_watermarks");
      expect(tables).not.toContain("telemetry_state");
    } finally {
      checkDb.close();
    }
  });

  test("preview with remote connection flags fetches live preview from running control plane", async () => {
    const dataDir = makeTmp();
    const srv = await startRiftorServer({ dataDir, host: "127.0.0.1", port: 0, telemetry: false });
    cleanups.push(() => srv.stop());

    const flags: Record<string, string | boolean> = { url: srv.url, token: srv.config.authToken, json: true };
    const lines: string[] = [];
    await runTelemetryCommand(["preview"], flags, CONN_FLAGS, {
      fetchPreview: () => apiRequest<TelemetryPreview>(resolveClientTarget({ flags }), "GET", "/api/settings/telemetry/preview"),
      log: (line) => lines.push(line),
    });

    const preview = JSON.parse(lines[0]!) as TelemetryPreview;
    expect(isValidTelemetryHeartbeat(preview.heartbeat)).toBe(true);
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);
  });

  test("unknown subcommands and unknown flags throw clear usage errors", async () => {
    const dataDir = makeTmp();
    await expect(runCapture(["bogus"], { "data-dir": dataDir })).rejects.toThrow(/Unknown telemetry subcommand: bogus/);
    await expect(runCapture(["status", "extra"], { "data-dir": dataDir })).rejects.toThrow(/Usage: riftor telemetry/);
    await expect(runCapture(["status"], { "data-dir": dataDir, url: "http://127.0.0.1:4777" })).rejects.toThrow(
      /Unknown flag.*--url/,
    );
    await expect(runCapture(["off"], { "data-dir": dataDir, bogus: true })).rejects.toThrow(/Unknown flag.*--bogus/);
  });

  test("CLI subprocess smoke test executes status, off, and preview cleanly", async () => {
    const dataDir = makeTmp();
    mkdirSync(dataDir, { recursive: true });

    const cleanEnv = { ...process.env };
    delete cleanEnv.DO_NOT_TRACK;
    delete cleanEnv.RIFTOR_TELEMETRY;

    const runCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: cleanEnv,
      });
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);
      return out;
    };

    const stOut = await runCli(["telemetry", "status", "--data-dir", dataDir, "--json"]);
    expect((JSON.parse(stOut) as { status: TelemetryStatus }).status.enabled).toBe(true);
    expect(existsSync(telemetrySettingsPath(dataDir))).toBe(false);

    const offOut = await runCli(["telemetry", "off", "--data-dir", dataDir, "--json"]);
    expect((JSON.parse(offOut) as { status: TelemetryStatus }).status.enabled).toBe(false);
    expect(existsSync(telemetrySettingsPath(dataDir))).toBe(true);

    const fallback = join(dataDir, "fallback");
    const invalid = Bun.spawnSync([process.execPath, CLI_ENTRY, "telemetry", "on", "--data-dir"], {
      env: { ...cleanEnv, RIFTOR_DATA_DIR: fallback },
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr.toString()).toContain("Invalid --data-dir (missing value)");
    expect(existsSync(fallback)).toBe(false);

    const prevOut = await runCli(["telemetry", "preview", "--data-dir", dataDir, "--json"]);
    const preview = JSON.parse(prevOut) as TelemetryPreview;
    expect(preview.status.enabled).toBe(false);
    expect(isValidTelemetryHeartbeat(preview.heartbeat)).toBe(true);
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);
  });
});
