import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TELEMETRY_MAX_MODEL_ROWS,
  TELEMETRY_PROBE_CLASSES,
  TELEMETRY_ROLLUP_SCHEMA_VERSION,
  isValidTelemetryRollup,
  normalizeTelemetryModel,
  type AgentRole,
  type ProviderKind,
  type TelemetryModelRow,
  type TelemetryPreview,
  type TelemetryProbeClass,
  type TelemetryRollup,
  type TelemetryStatus,
} from "@riftor/contracts";
import { migrateSchema } from "../db/database.ts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import {
  buildRollup,
  getTelemetryState,
  isEmptyRollup,
  pendingRollupDays,
  recordReportGenerated,
  recordSessionTokenUsage,
  setTelemetryState,
} from "./rollup.ts";
import { ROLLUP_RETRY_MS, TelemetrySender, buildTelemetryPreview } from "./sender.ts";
import { telemetrySettingsPath, updateTelemetrySettings, resolveTelemetryStatus } from "./settings.ts";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "riftor-telemetry-rollup-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const INSTALL_ID = "c".repeat(32);
const NO_ENV: Record<string, string | undefined> = {};
const DAY = "2026-12-07";
const at = (day: string, time = "12:00:00") => `${day}T${time}.000Z`;

function emptyRow(provider: TelemetryModelRow["provider"], model: string): TelemetryModelRow {
  return {
    provider,
    model,
    sessionsStarted: 0,
    sessionsSettled: 0,
    costUsd: 0,
    findingsCreated: 0,
    reviewsApproved: 0,
    reviewsRejected: 0,
    reviewsNeedMoreEvidence: 0,
    sessionsReportingUsage: 0,
    tokensInput: 0,
    tokensOutput: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
  };
}

function validRollup(overrides: Partial<TelemetryRollup> = {}): TelemetryRollup {
  const fmt = { redacted: 0, unredacted: 0 };
  const probesRun = Object.fromEntries(TELEMETRY_PROBE_CLASSES.map((c) => [c, 0])) as Record<TelemetryProbeClass, number>;
  return {
    schemaVersion: TELEMETRY_ROLLUP_SCHEMA_VERSION,
    kind: "rollup",
    installId: INSTALL_ID,
    version: "1.5.0",
    day: DAY,
    models: [emptyRow("omp", "claude-opus-5.5")],
    reportsGenerated: { markdown: fmt, hackerone: fmt, json: fmt, sarif: fmt, html: fmt, pdf: fmt },
    probesRun,
    ...overrides,
  };
}

describe("model id normalization", () => {
  test("maps known families to canonical ids", () => {
    const cases: Array<[string | null | undefined, string]> = [
      ["claude-opus-5-5", "claude-opus-5.5"],
      ["anthropic/claude-fable-5-2", "claude-fable-5.2"],
      ["claude-haiku-5-5-20261001", "claude-haiku-5.5"],
      ["claude-3-5-sonnet", "claude-sonnet-3.5"],
      ["GPT-6.2-Astra", "gpt-6.2-astra"],
      ["openai/gpt-6", "gpt-6"],
      ["o4-mini", "o4-mini"],
      ["gemini-4-neon", "gemini-4-neon"],
      ["google/gemini-3.5-flash-lite", "gemini-3.5-flash-lite"],
      ["deepseek-v4.1-flash", "deepseek-v4.1-flash"],
      ["kimi-k3.1-pro", "kimi-k3.1-pro"],
      ["mistral-large-latest", "mistral-large"],
      [null, "unreported"],
      ["   ", "unreported"],
    ];
    for (const [raw, expected] of cases) expect(normalizeTelemetryModel(raw)).toBe(expected);
  });

  test("free text never passes through: fine-tunes, org slugs and ARNs become other or drop the suffix", () => {
    expect(normalizeTelemetryModel("gpt-6-acmecorp-ft")).toBe("other");
    expect(normalizeTelemetryModel("openrouter/acme/secret")).toBe("other");
    expect(normalizeTelemetryModel("acme-internal-finetune")).toBe("other");
    expect(normalizeTelemetryModel("ft:gpt-6:acme-corp::abc123")).toBe("other");
    expect(normalizeTelemetryModel("claude-opus-5-5@acme-arn")).toBe("claude-opus-5.5");
    expect(normalizeTelemetryModel("arn:aws:bedrock:us-east-1:123456789012:acme")).toBe("other");
    expect(normalizeTelemetryModel("claude-opus-5-5-acme")).toBe("other");
    // Canonical outputs are fixed points. The validator and the daily token table rely on it.
    for (const id of [
      "claude-opus-5.5",
      "gpt-6.2-astra",
      "o4-mini",
      "gemini-4-neon",
      "grok-5-fast",
      "deepseek-v4.1-flash",
      "kimi-k3.1-pro",
      "qwen3-coder",
      "glm-5",
      "mistral-large",
      "other",
      "unreported",
    ]) {
      expect(normalizeTelemetryModel(id)).toBe(id);
    }
  });
});

describe("rollup validator", () => {
  test("accepts every whole cent amount", () => {
    for (let cents = 0; cents <= 1000; cents++) {
      const costUsd = cents / 100;
      expect([costUsd, isValidTelemetryRollup(validRollup({ models: [{ ...emptyRow("pi", "other"), costUsd }] }))]).toEqual([costUsd, true]);
    }
  });

  test("accepts a well-formed rollup and rejects anything else", () => {
    expect(isValidTelemetryRollup(validRollup())).toBe(true);
    expect(isValidTelemetryRollup({ ...validRollup(), engagement: "x" })).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ day: "2026-12-7" }))).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ models: [{ ...emptyRow("omp", "gpt-6-acmecorp-ft") }] }))).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ models: [{ ...emptyRow("omp", "other"), sessionsStarted: 1.5 }] }))).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ models: [{ ...emptyRow("omp", "other"), costUsd: 1.234 }] }))).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ models: [{ ...emptyRow("omp", "other"), title: "x" } as TelemetryModelRow] }))).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ models: [emptyRow("omp", "other"), emptyRow("omp", "other")] }))).toBe(false);
    expect(isValidTelemetryRollup(validRollup({ models: [{ ...emptyRow("omp", "other"), provider: "custom" as "omp" }] }))).toBe(false);
    const many = Array.from({ length: TELEMETRY_MAX_MODEL_ROWS + 1 }, (_, i) => emptyRow("omp", `gpt-${i}`));
    expect(isValidTelemetryRollup(validRollup({ models: many }))).toBe(false);
    const r = validRollup();
    expect(isValidTelemetryRollup({ ...r, reportsGenerated: { ...r.reportsGenerated, docx: { redacted: 1, unredacted: 0 } } })).toBe(false);
    expect(isValidTelemetryRollup({ ...r, reportsGenerated: { ...r.reportsGenerated, pdf: { redacted: -1, unredacted: 0 } } })).toBe(false);
  });
});

describe("rollup day scheduling", () => {
  const now = new Date("2026-12-08T09:00:00Z");
  test("first run sends only yesterday; later runs continue from the last sent day", () => {
    expect(pendingRollupDays(undefined, now)).toEqual(["2026-12-07"]);
    expect(pendingRollupDays("2026-12-07", now)).toEqual([]);
    expect(pendingRollupDays("2026-12-05", now)).toEqual(["2026-12-06", "2026-12-07"]);
  });
  test("backfill is capped at 7 days", () => {
    expect(pendingRollupDays("2026-10-01", now)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
    ]);
  });
});

describe("schema", () => {
  test("telemetry tables are created idempotently on new and existing databases", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE engagements (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active', scope_json TEXT NOT NULL, noise_profile TEXT NOT NULL DEFAULT 'balanced', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
    migrateSchema(db);
    recordReportGenerated(db, "html", true, new Date(at(DAY)));
    migrateSchema(db);
    const row = db.query("SELECT count FROM telemetry_counters WHERE day = ?").get(DAY) as { count: number };
    expect(row.count).toBe(1);
  });
});

describe("rollup builder", () => {
  let dir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    dir = makeTmp();
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: "rollup-admin", telemetry: false });
    const { stores } = srv;
    const db = stores.db;
    const local = stores.listMachines().find((m) => m.kind === "local")!;
    const eng = stores.createEngagement({
      name: "SENTINEL_ENGAGEMENT_NAME",
      workdir: join(dir, "Users", "sentinel-operator"),
      scope: { target: "https://sentinel-target.acme-corp.internal", inScope: ["sentinel-target.acme-corp.internal"], outOfScope: [], mode: "strict" },
    });
    const mkSession = (provider: string, model: string | undefined, createdDay: string, cost: number, settledDay?: string) => {
      const s = stores.createSessionRecord({
        engagementId: eng.id,
        machineId: local.id,
        provider: provider as ProviderKind,
        role: "tester" as AgentRole,
        title: "SENTINEL_SESSION_TITLE",
        model,
        workdir: "/Users/sentinel-operator/work",
      });
      db.query("UPDATE sessions SET created_at = ?, cost_usd = ?, settled_at = ? WHERE id = ?").run(
        at(createdDay),
        cost,
        settledDay ? at(settledDay, "18:00:00") : null,
        s.id,
      );
      return s.id;
    };
    const opus1 = mkSession("omp", "claude-opus-5-5", DAY, 1.234, DAY);
    const opus2 = mkSession("omp", "anthropic/claude-opus-5-5", DAY, 2.5);
    const ft = mkSession("pi", "acme-internal-finetune", DAY, 0.1, "2026-12-08");
    mkSession("acp", undefined, DAY, 0);
    mkSession("omp", "claude-opus-5-5", "2026-12-06", 9); // other day: excluded

    const finding = (sessionId: string | undefined, createdDay: string, review?: { state: "approved" | "rejected" | "needs_more_evidence"; day: string }) => {
      const { finding: f } = stores.addFinding(eng.id, {
        title: `SENTINEL_FINDING_TITLE ${Math.random()}`,
        endpoint: "https://sentinel-target.acme-corp.internal/admin",
        description: "Authorization: Bearer rft_fake_sentinel_token_value",
        createdBySessionId: sessionId,
      });
      db.query("UPDATE findings SET created_at = ?, review_state = ?, reviewed_at = ? WHERE id = ?").run(
        at(createdDay),
        review?.state ?? "needs_review",
        review ? at(review.day, "20:00:00") : null,
        f.id,
      );
    };
    finding(opus1, DAY, { state: "approved", day: DAY });
    finding(opus1, DAY, { state: "rejected", day: DAY });
    finding(opus2, DAY, { state: "approved", day: "2026-12-08" }); // created today-1, reviewed later
    finding(opus2, "2026-12-01", { state: "needs_more_evidence", day: DAY }); // old finding reviewed on DAY
    finding(ft, DAY);
    finding(undefined, DAY, { state: "approved", day: DAY }); // manual operator finding: excluded

    seedSampleEngagement(stores); // synthetic: excluded
    const sampleRows = db.query("SELECT id FROM findings WHERE engagement_id IN (SELECT id FROM engagements WHERE scope_json LIKE '%acme-sample.test%')").all() as Array<{ id: string }>;
    for (const r of sampleRows) db.query("UPDATE findings SET created_at = ?, reviewed_at = ? WHERE id = ?").run(at(DAY), at(DAY), r.id);
    db.query("UPDATE sessions SET created_at = ? WHERE engagement_id IN (SELECT id FROM engagements WHERE scope_json LIKE '%acme-sample.test%')").run(at(DAY));

    recordReportGenerated(db, "html", true, new Date(at(DAY)));
    recordReportGenerated(db, "html", true, new Date(at(DAY)));
    recordReportGenerated(db, "pdf", false, new Date(at(DAY)));
    recordReportGenerated(db, "markdown", true, new Date(at("2026-12-08")));
  });
  afterAll(() => srv?.stop());

  test("buckets each fact by the day it happened and excludes sample, manual and other-day data", () => {
    const rollup = buildRollup(srv.stores.db, INSTALL_ID, DAY, "1.5.0");
    expect(isValidTelemetryRollup(rollup)).toBe(true);
    const byKey = Object.fromEntries(rollup.models.map((m) => [`${m.provider}/${m.model}`, m]));
    expect(Object.keys(byKey).sort()).toEqual(["acp/unreported", "omp/claude-opus-5.5", "pi/other"]);
    expect(byKey["omp/claude-opus-5.5"]).toEqual({
      provider: "omp",
      model: "claude-opus-5.5",
      sessionsStarted: 2,
      sessionsSettled: 1,
      costUsd: 3.73,
      findingsCreated: 3,
      reviewsApproved: 1,
      reviewsRejected: 1,
      reviewsNeedMoreEvidence: 1,
      sessionsReportingUsage: 0,
      tokensInput: 0,
      tokensOutput: 0,
      tokensCacheRead: 0,
      tokensCacheWrite: 0,
    });
    expect(byKey["pi/other"]).toMatchObject({ sessionsStarted: 1, sessionsSettled: 0, findingsCreated: 1, costUsd: 0.1 });
    expect(byKey["acp/unreported"]).toMatchObject({ sessionsStarted: 1, findingsCreated: 0 });
    expect(rollup.reportsGenerated.html).toEqual({ redacted: 2, unredacted: 0 });
    expect(rollup.reportsGenerated.pdf).toEqual({ redacted: 0, unredacted: 1 });
    expect(rollup.reportsGenerated.markdown).toEqual({ redacted: 0, unredacted: 0 });
  });

  test("privacy: no names, titles, targets, tokens, paths, hostnames or custom models in the rollup", () => {
    const serialized = JSON.stringify(buildRollup(srv.stores.db, INSTALL_ID, DAY, "1.5.0"));
    const local = srv.stores.listMachines().find((m) => m.kind === "local")!;
    for (const sentinel of [
      "SENTINEL",
      "sentinel-target",
      "acme-corp",
      "acme-sample",
      "Acme Corp",
      "rft_fake",
      "/Users/",
      "acme-internal-finetune",
      local.capabilities.hostname,
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  test("a quiet day is empty", () => {
    const rollup = buildRollup(srv.stores.db, INSTALL_ID, "2026-11-20", "1.5.0");
    expect(isEmptyRollup(rollup)).toBe(true);
    expect(isValidTelemetryRollup(rollup)).toBe(true);
  });
});

describe("rollup sender", () => {
  function setup() {
    const dir = makeTmp();
    const db = new Database(":memory:");
    migrateSchema(db);
    const stores = { listSessions: () => [], listMachines: () => [], db } as unknown as ConstructorParameters<typeof TelemetrySender>[0]["stores"];
    for (const day of ["2026-12-05", "2026-12-06", "2026-12-07"]) recordReportGenerated(db, "json", true, new Date(at(day)));
    return { dir, db, stores };
  }
  const now = () => new Date("2026-12-08T09:00:00Z");

  test("sends a 29 cent session without a model as one row, and then the later days", async () => {
    const { dir, db, stores } = setup();
    const created = at("2026-12-05");
    db.query(
      `INSERT INTO engagements (id, name, slug, workdir, scope_json, created_at, updated_at)
       VALUES ('eng', 'Example', 'example', '.', '{}', ?1, ?1)`,
    ).run(created);
    db.query(
      `INSERT INTO sessions (id, engagement_id, machine_id, provider, role, title, workdir, status, cost_usd, created_at, updated_at)
       VALUES ('ses', 'eng', 'mch', 'pi', 'tester', 'Example', '.', 'idle', 0.29, ?1, ?1)`,
    ).run(created);
    recordSessionTokenUsage(
      db,
      { id: "ses", engagementId: "eng", provider: "pi" },
      { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
      new Date(created),
    );
    setTelemetryState(db, "rollup.lastSentDay", "2026-12-04");
    const sent: TelemetryRollup[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as TelemetryRollup);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const sender = new TelemetrySender({ dataDir: dir, stores, env: NO_ENV, release: true, fetchImpl, now });
    expect(await sender.sendPendingRollups()).toBe(3);
    expect(sent[0]!.models).toEqual([
      { ...emptyRow("pi", "unreported"), sessionsStarted: 1, costUsd: 0.29, sessionsReportingUsage: 1, tokensInput: 100 },
    ]);
    expect(sent.map((r) => r.day)).toEqual(["2026-12-05", "2026-12-06", "2026-12-07"]);
  });

  test("backfills unsent days in order and records progress in SQLite, never telemetry.json", async () => {
    const { dir, db, stores } = setup();
    setTelemetryState(db, "rollup.lastSentDay", "2026-12-04");
    const days: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/rollup")) {
        const body = JSON.parse(String(init?.body)) as TelemetryRollup;
        expect(isValidTelemetryRollup(body)).toBe(true);
        days.push(body.day);
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    resolveTelemetryStatus({ dataDir: dir, env: NO_ENV, release: true }); // first run creates telemetry.json
    const sender = new TelemetrySender({ dataDir: dir, stores, env: NO_ENV, release: true, fetchImpl, now });
    const settingsBefore = readFileSync(telemetrySettingsPath(dir), "utf8");
    expect(await sender.sendPendingRollups()).toBe(3);
    expect(days).toEqual(["2026-12-05", "2026-12-06", "2026-12-07"]);
    expect(getTelemetryState(db, "rollup.lastSentDay")).toBe("2026-12-07");
    expect(readFileSync(telemetrySettingsPath(dir), "utf8")).toBe(settingsBefore);
    expect(await sender.sendPendingRollups()).toBe(0);
  });

  test("empty days advance without a request; failures stop and are retried after an hour", async () => {
    const { dir, db, stores } = setup();
    db.query("DELETE FROM telemetry_counters WHERE day = ?").run("2026-12-06");
    setTelemetryState(db, "rollup.lastSentDay", "2026-12-04");
    let status = 500;
    const sent: string[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const day = (JSON.parse(String(init?.body)) as TelemetryRollup).day;
      if (status === 204) sent.push(day);
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    let clock = new Date("2026-12-08T09:00:00Z");
    const sender = new TelemetrySender({ dataDir: dir, stores, env: NO_ENV, release: true, fetchImpl, now: () => clock });
    expect(await sender.sendPendingRollups()).toBe(0);
    expect(getTelemetryState(db, "rollup.lastSentDay")).toBe("2026-12-04");

    status = 204;
    expect(await sender.sendPendingRollups()).toBe(0); // throttled
    clock = new Date(clock.getTime() + ROLLUP_RETRY_MS + 1000);
    expect(await sender.sendPendingRollups()).toBe(2);
    expect(sent).toEqual(["2026-12-05", "2026-12-07"]);
    expect(getTelemetryState(db, "rollup.lastSentDay")).toBe("2026-12-07");
  });

  test("an admin opt-out during an in-flight send is never overwritten and stops the backfill", async () => {
    const { dir, db, stores } = setup();
    setTelemetryState(db, "rollup.lastSentDay", "2026-12-04");
    let requests = 0;
    const fetchImpl = (async () => {
      requests++;
      updateTelemetrySettings(dir, { enabled: false }); // admin flips the toggle mid-request
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const sender = new TelemetrySender({ dataDir: dir, stores, env: NO_ENV, release: true, fetchImpl, now });
    expect(await sender.sendPendingRollups()).toBe(1);
    expect(requests).toBe(1);
    expect(JSON.parse(readFileSync(telemetrySettingsPath(dir), "utf8")).enabled).toBe(false);
    expect(resolveTelemetryStatus({ dataDir: dir, env: NO_ENV, release: true }).status.active).toBe(false);
    expect(await sender.tick()).toBe(false);
    expect(requests).toBe(1);
  });

  test("sends nothing from source builds or when opted out", async () => {
    let requests = 0;
    const fetchImpl = (async () => {
      requests++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const a = setup();
    expect(await new TelemetrySender({ dataDir: a.dir, stores: a.stores, env: NO_ENV, release: false, fetchImpl, now }).sendPendingRollups()).toBe(0);
    const b = setup();
    expect(await new TelemetrySender({ dataDir: b.dir, stores: b.stores, env: { DO_NOT_TRACK: "1" }, release: true, fetchImpl, now }).sendPendingRollups()).toBe(0);
    expect(requests).toBe(0);
  });

  test("preview includes yesterday's rollup through the same builder", () => {
    const { dir, stores } = setup();
    const preview = buildTelemetryPreview({ dataDir: dir, stores, env: NO_ENV, release: true, now });
    expect(preview.rollup.day).toBe("2026-12-07");
    expect(preview.rollup.reportsGenerated.json).toEqual({ redacted: 1, unredacted: 0 });
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);
  });
});

describe("routes and notice", () => {
  let dir: string;
  let srv: RiftorServerHandle;
  const adminToken = "rollup-routes-admin";
  const savedDev = process.env.RIFTOR_TELEMETRY_DEV;

  beforeAll(async () => {
    dir = makeTmp();
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, authToken: adminToken, telemetry: false });
  });
  afterAll(() => {
    srv?.stop();
    if (savedDev === undefined) delete process.env.RIFTOR_TELEMETRY_DEV;
    else process.env.RIFTOR_TELEMETRY_DEV = savedDev;
  });

  const get = (path: string) => fetch(`${srv.url}${path}`, { headers: { Authorization: `Bearer ${adminToken}` } });

  test("report generations are counted only while telemetry is active, and never for the sample engagement", async () => {
    const eng = srv.stores.createEngagement({
      name: "Counter engagement",
      scope: { target: "https://example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    const sample = seedSampleEngagement(srv.stores).engagement;
    const count = () =>
      (srv.stores.db.query("SELECT COALESCE(SUM(count), 0) AS n FROM telemetry_counters").get() as { n: number }).n;

    delete process.env.RIFTOR_TELEMETRY_DEV; // source build: inactive
    expect((await get(`/api/engagements/${eng.id}/report?format=markdown`)).status).toBe(200);
    expect(count()).toBe(0);

    process.env.RIFTOR_TELEMETRY_DEV = "1";
    expect((await get(`/api/engagements/${eng.id}/report?format=markdown`)).status).toBe(200);
    expect((await get(`/api/engagements/${eng.id}/report?format=json&redacted=false`)).status).toBe(200);
    expect((await get(`/api/engagements/${sample.id}/report?format=markdown`)).status).toBe(200);
    expect(count()).toBe(2);

    updateTelemetrySettings(dir, { enabled: false });
    expect((await get(`/api/engagements/${eng.id}/report?format=markdown`)).status).toBe(200);
    expect(count()).toBe(2);
    updateTelemetrySettings(dir, { enabled: true });
    delete process.env.RIFTOR_TELEMETRY_DEV;
  });

  test("preview route returns a valid rollup", async () => {
    const preview = (await (await get("/api/settings/telemetry/preview")).json()) as TelemetryPreview;
    expect(isValidTelemetryRollup(preview.rollup)).toBe(true);
  });

  test("admins who acknowledged the heartbeat-only notice see the wider one again", async () => {
    const path = telemetrySettingsPath(dir);
    const current = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...current, noticeAcknowledgedAt: "2026-12-01T00:00:00.000Z", noticeAcknowledgedVersion: undefined }));
    let { status } = (await (await get("/api/settings/telemetry")).json()) as { status: TelemetryStatus };
    expect(status.noticeAcknowledged).toBe(false);
    await fetch(`${srv.url}/api/settings/telemetry`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ acknowledgeNotice: true }),
    });
    ({ status } = (await (await get("/api/settings/telemetry")).json()) as { status: TelemetryStatus });
    expect(status.noticeAcknowledged).toBe(true);
  });
});
