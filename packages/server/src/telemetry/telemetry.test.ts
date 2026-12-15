import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  bucketTelemetryCount,
  isValidTelemetryHeartbeat,
  type AgentRole,
  type ProviderKind,
  type TelemetryPreview,
  type TelemetryStatus,
} from "@riftor/contracts";
import { migrateSchema } from "../db/database.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { buildHeartbeat } from "./heartbeat.ts";
import { TelemetrySender, buildTelemetryPreview, type TelemetryStores } from "./sender.ts";
import {
  INSTALL_ID_ROTATION_MS,
  detectInstallMethod,
  isReleaseBuild,
  loadTelemetrySettings,
  resolveTelemetryEndpoint,
  resolveTelemetryStatus,
  telemetryEnvOptOut,
  telemetrySettingsPath,
  updateTelemetrySettings,
} from "./settings.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix = "riftor-telemetry-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const NO_ENV: Record<string, string | undefined> = {};

describe("telemetry settings", () => {
  test("first run creates an enabled (opt-out) settings file with mode 0600 and a random id", () => {
    const dir = makeTmp();
    const loaded = loadTelemetrySettings(dir);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.settings.enabled).toBe(true);
    expect(loaded.settings.installId).toMatch(/^[0-9a-f]{32}$/);
    expect(existsSync(telemetrySettingsPath(dir))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(telemetrySettingsPath(dir)).mode & 0o777).toBe(0o600);
    }
    const again = loadTelemetrySettings(dir);
    expect(again.ok && again.settings.installId).toBe(loaded.settings.installId);
  });

  test("install id rotates after 30 days", () => {
    const dir = makeTmp();
    const t0 = new Date("2026-01-01T00:00:00Z");
    const first = loadTelemetrySettings(dir, t0);
    const later = loadTelemetrySettings(dir, new Date(t0.getTime() + INSTALL_ID_ROTATION_MS + 1000));
    expect(first.ok && later.ok).toBe(true);
    if (!first.ok || !later.ok) return;
    expect(later.settings.installId).not.toBe(first.settings.installId);
    expect(later.settings.enabled).toBe(true);
  });

  test("a corrupted settings file fails closed (disabled) instead of re-enabling", () => {
    const dir = makeTmp();
    writeFileSync(telemetrySettingsPath(dir), "{ not json");
    const { status } = resolveTelemetryStatus({ dataDir: dir, env: NO_ENV, release: true });
    expect(status.active).toBe(false);
    expect(status.enabled).toBe(false);
    expect(status.reason).toBe("settings_unreadable");
    // An admin repair without an explicit choice stays disabled.
    const repaired = updateTelemetrySettings(dir, { acknowledgeNotice: true });
    expect(repaired.enabled).toBe(false);
  });

  test("env opt-out overrides a saved enabled=true", () => {
    expect(telemetryEnvOptOut({ DO_NOT_TRACK: "1" })).toBe("DO_NOT_TRACK");
    expect(telemetryEnvOptOut({ DO_NOT_TRACK: "0" })).toBeUndefined();
    expect(telemetryEnvOptOut({ RIFTOR_TELEMETRY: "off" })).toBe("RIFTOR_TELEMETRY");
    expect(telemetryEnvOptOut({ RIFTOR_TELEMETRY: "1" })).toBeUndefined();

    const dir = makeTmp();
    updateTelemetrySettings(dir, { enabled: true });
    const { status } = resolveTelemetryStatus({ dataDir: dir, env: { RIFTOR_TELEMETRY: "0" }, release: true });
    expect(status.enabled).toBe(true);
    expect(status.active).toBe(false);
    expect(status.reason).toBe("disabled_by_env");
    expect(status.envVar).toBe("RIFTOR_TELEMETRY");
  });

  test("status reports effective state: setting off, source build, active", () => {
    const dir = makeTmp();
    expect(resolveTelemetryStatus({ dataDir: dir, env: NO_ENV, release: false }).status.reason).toBe("not_release_build");
    expect(resolveTelemetryStatus({ dataDir: dir, env: NO_ENV, release: true }).status).toMatchObject({
      active: true,
      reason: "enabled",
      endpoint: DEFAULT_TELEMETRY_ENDPOINT,
    });
    updateTelemetrySettings(dir, { enabled: false });
    expect(resolveTelemetryStatus({ dataDir: dir, env: NO_ENV, release: true }).status.reason).toBe("disabled_by_setting");
  });

  test("release detection, install method and endpoint override", () => {
    expect(isReleaseBuild(NO_ENV, "/$bunfs/root/riftor")).toBe(true);
    expect(isReleaseBuild(NO_ENV, "B:\\~BUN\\root\\riftor.exe")).toBe(true);
    expect(isReleaseBuild(NO_ENV, "/Users/someone/riftor/packages/cli/src/index.ts")).toBe(false);
    expect(isReleaseBuild({ RIFTOR_TELEMETRY_DEV: "1" }, "/src/index.ts")).toBe(true);

    expect(detectInstallMethod(false, "/opt/homebrew/Cellar/riftor/1.5.0/bin/riftor")).toBe("source");
    expect(detectInstallMethod(true, "/opt/homebrew/Cellar/riftor/1.5.0/bin/riftor")).toBe("homebrew");
    expect(detectInstallMethod(true, "/home/someone/.local/bin/riftor")).toBe("binary");

    expect(resolveTelemetryEndpoint({ RIFTOR_TELEMETRY_URL: "http://127.0.0.1:8787/x" })).toBe("http://127.0.0.1:8787");
    expect(resolveTelemetryEndpoint({ RIFTOR_TELEMETRY_URL: "http://evil.example" })).toBe(DEFAULT_TELEMETRY_ENDPOINT);
    expect(resolveTelemetryEndpoint({ RIFTOR_TELEMETRY_URL: "not a url" })).toBe(DEFAULT_TELEMETRY_ENDPOINT);
  });
});

describe("telemetry heartbeat payload", () => {
  test("buckets counts and validates strictly", () => {
    expect([0, 1, 2, 5, 6, 20, 21, 500].map(bucketTelemetryCount)).toEqual(["0", "1", "2-5", "2-5", "6-20", "6-20", "21+", "21+"]);
    const stores = {
      listSessions: () =>
        (["working", "idle", "blocked", "stopped", "archived", "error"] as const).map((status) => ({ status })),
      listMachines: () => [
        { kind: "local", status: "online" },
        { kind: "remote_daemon", status: "online" },
        { kind: "ssh", status: "offline" },
      ],
    } as unknown as Parameters<typeof buildHeartbeat>[0];
    const hb = buildHeartbeat(stores, "a".repeat(32), "binary", { platform: "win32", arch: "ia32", version: "1.5.0" });
    expect(hb).toEqual({
      schemaVersion: 1,
      kind: "heartbeat",
      installId: "a".repeat(32),
      version: "1.5.0",
      os: "windows",
      arch: "other",
      installMethod: "binary",
      sessionsRunning: "2-5",
      nodesOnline: "1",
    });
    expect(isValidTelemetryHeartbeat(hb)).toBe(true);
    expect(isValidTelemetryHeartbeat({ ...hb, hostname: "x" })).toBe(false);
    expect(isValidTelemetryHeartbeat({ ...hb, installId: "not-hex" })).toBe(false);
    expect(isValidTelemetryHeartbeat({ ...hb, version: "1.5.0 /Users/someone" })).toBe(false);
    expect(isValidTelemetryHeartbeat({ ...hb, os: "Darwin 27 acme-laptop" })).toBe(false);
    const { nodesOnline: _omit, ...missing } = hb;
    expect(isValidTelemetryHeartbeat(missing)).toBe(false);
  });

  test("privacy: no engagement, finding, machine or path data reaches the payload", async () => {
    const dir = makeTmp();
    const srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: "telemetry-privacy", telemetry: false });
    try {
      const SENTINELS = [
        "sentinel-target.acme-corp.internal",
        "10.13.37.42",
        "SENTINEL_FINDING_TITLE",
        "SENTINEL_ENGAGEMENT_NAME",
        "sentinel-node-host",
        "rft_fake_sentinel_token_value",
        "/Users/sentinel-operator",
        "acme-internal-finetune",
      ];
      const engagement = srv.stores.createEngagement({
        name: "SENTINEL_ENGAGEMENT_NAME",
        workdir: join(dir, "Users", "sentinel-operator"),
        scope: {
          target: "https://sentinel-target.acme-corp.internal",
          inScope: ["sentinel-target.acme-corp.internal", "10.13.37.42"],
          outOfScope: [],
          mode: "strict",
          notes: "token rft_fake_sentinel_token_value",
        },
      });
      srv.stores.addFinding(engagement.id, {
        title: "SENTINEL_FINDING_TITLE",
        endpoint: "https://sentinel-target.acme-corp.internal/admin",
        description: "Authorization: Bearer rft_fake_sentinel_token_value",
      });
      const local = srv.stores.listMachines().find((m) => m.kind === "local");
      expect(local).toBeDefined();
      const node = srv.stores.upsertRemoteNodeMachine({
        name: "sentinel-node-host",
        capabilities: { ...local!.capabilities, hostname: "sentinel-node-host" },
      });
      srv.stores.updateMachineProbe(node.id, "online", { ...local!.capabilities, hostname: "sentinel-node-host" });
      for (let i = 0; i < 3; i++) {
        srv.stores.createSessionRecord({
          engagementId: engagement.id,
          machineId: node.id,
          provider: "omp" as ProviderKind,
          role: "tester" as AgentRole,
          title: `SENTINEL_FINDING_TITLE session ${i}`,
          model: "acme-internal-finetune",
          workdir: "/Users/sentinel-operator/work",
        });
      }

      const preview = buildTelemetryPreview({ dataDir: dir, stores: srv.stores, env: NO_ENV, release: true });
      const serialized = JSON.stringify(preview.heartbeat);
      // The local machine's real hostname must not leak either.
      const hostSentinels = [...SENTINELS, local!.capabilities.hostname].filter((s) => s && s.length >= 3);
      for (const sentinel of hostSentinels) {
        expect(serialized).not.toContain(sentinel);
      }
      expect(isValidTelemetryHeartbeat(preview.heartbeat)).toBe(true);
      expect(preview.heartbeat.sessionsRunning).toBe("2-5");
      expect(preview.heartbeat.nodesOnline).toBe("1");
    } finally {
      srv.stop();
    }
  });
});

describe("telemetry sender", () => {
  function fakeStores() {
    const db = new Database(":memory:");
    migrateSchema(db);
    return { listSessions: () => [], listMachines: () => [], db } as unknown as TelemetryStores;
  }

  test("posts a validated heartbeat to the endpoint when active", async () => {
    const dir = makeTmp();
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const sender = new TelemetrySender({ dataDir: dir, stores: fakeStores(), env: NO_ENV, release: true, fetchImpl });
    expect(await sender.tick()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${DEFAULT_TELEMETRY_ENDPOINT}/v1/heartbeat`);
    expect(isValidTelemetryHeartbeat(calls[0]!.body)).toBe(true);
  });

  test("sends nothing when disabled, env-opted-out, or from source; swallows network errors", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const off = makeTmp();
    updateTelemetrySettings(off, { enabled: false });
    expect(await new TelemetrySender({ dataDir: off, stores: fakeStores(), env: NO_ENV, release: true, fetchImpl }).tick()).toBe(false);

    const envOff = makeTmp();
    expect(await new TelemetrySender({ dataDir: envOff, stores: fakeStores(), env: { DO_NOT_TRACK: "1" }, release: true, fetchImpl }).tick()).toBe(false);

    const source = makeTmp();
    expect(await new TelemetrySender({ dataDir: source, stores: fakeStores(), env: NO_ENV, release: false, fetchImpl }).tick()).toBe(false);
    expect(calls).toBe(0);

    const failing = makeTmp();
    expect(await new TelemetrySender({ dataDir: failing, stores: fakeStores(), env: NO_ENV, release: true, fetchImpl }).tick()).toBe(false);
    expect(calls).toBe(1);
  });

  test("start() schedules nothing outside release builds", () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(null);
    }) as unknown as typeof fetch;
    const sender = new TelemetrySender({ dataDir: makeTmp(), stores: fakeStores(), env: NO_ENV, release: false, fetchImpl, firstDelayMs: 0 });
    sender.start();
    sender.stop();
    expect(calls).toBe(0);
  });
});

describe("telemetry routes", () => {
  let dir: string;
  let srv: RiftorServerHandle;
  let operatorToken: string;
  let viewerToken: string;
  let scopedAdminToken: string;
  const adminToken = "telemetry-admin";

  beforeAll(async () => {
    dir = makeTmp();
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: adminToken, telemetry: false });
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Operator", role: "operator" }).rawToken;
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Viewer", role: "viewer" }).rawToken;
    const eng = srv.stores.createEngagement({
      name: "Telemetry scoped",
      scope: { target: "https://example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    scopedAdminToken = srv.stores.tokens.createAccessToken({ label: "Scoped admin", role: "admin", engagementId: eng.id }).rawToken;
  });
  afterAll(() => srv?.stop());
  afterEach(() => updateTelemetrySettings(dir, { enabled: true }));

  const call = (token: string, method: string, path: string, body?: unknown) =>
    fetch(`${srv.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  test("every role can read status; tests run from source so it is never active", async () => {
    for (const token of [adminToken, operatorToken, viewerToken]) {
      const res = await call(token, "GET", "/api/settings/telemetry");
      expect(res.status).toBe(200);
      const { status } = (await res.json()) as { status: TelemetryStatus };
      expect(status.enabled).toBe(true);
      expect(status.active).toBe(false);
    }
  });

  test("only an unscoped admin can change the setting", async () => {
    expect((await call(viewerToken, "PUT", "/api/settings/telemetry", { enabled: false })).status).toBe(403);
    expect((await call(operatorToken, "PUT", "/api/settings/telemetry", { enabled: false })).status).toBe(403);
    expect((await call(scopedAdminToken, "PUT", "/api/settings/telemetry", { enabled: false })).status).toBe(403);
    expect((await call(adminToken, "PUT", "/api/settings/telemetry", { enabled: "no" })).status).toBe(400);

    const res = await call(adminToken, "PUT", "/api/settings/telemetry", { enabled: false, acknowledgeNotice: true });
    expect(res.status).toBe(200);
    const { status } = (await res.json()) as { status: TelemetryStatus };
    expect(status).toMatchObject({ enabled: false, active: false, reason: "disabled_by_setting", noticeAcknowledged: true });
    expect(JSON.parse(readFileSync(telemetrySettingsPath(dir), "utf8")).enabled).toBe(false);
  });

  test("preview returns the exact heartbeat shape", async () => {
    const res = await call(viewerToken, "GET", "/api/settings/telemetry/preview");
    expect(res.status).toBe(200);
    const preview = (await res.json()) as TelemetryPreview;
    expect(isValidTelemetryHeartbeat(preview.heartbeat)).toBe(true);
    expect(preview.heartbeat.installMethod).toBe("source");
    expect(preview.intervalSec).toBe(900);
  });
});
