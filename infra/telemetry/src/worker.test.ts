import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  TelemetryHeartbeat,
  TelemetryRollup,
  TelemetryRollupV1,
} from "../../../packages/contracts/src/telemetry.ts";
import { migrateSchema } from "../../../packages/server/src/db/database.ts";
import { TelemetrySender, type TelemetryStores } from "../../../packages/server/src/telemetry/sender.ts";
import type { D1Database, D1PreparedStatement, D1Result, Env } from "./env";
import {
  buildStats,
  DEFAULT_HEARTBEAT_INTERVAL_SEC,
  handle,
  MAX_HEARTBEAT_INTERVAL_SEC,
  MIN_HEARTBEAT_GAP_MS,
  prune,
  refreshDashboardSnapshot,
  RETENTION_DAYS,
  spendWriteBudget,
} from "./index.ts";
import worker from "./worker.ts";

// ── D1 stand-in on bun:sqlite (D1 is SQLite; batch() is one transaction) ─────

class FakeStatement implements D1PreparedStatement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly args: unknown[] = [],
  ) {}
  bind(...values: unknown[]): D1PreparedStatement {
    return new FakeStatement(this.db, this.sql, values);
  }
  async first<T>(): Promise<T | null> {
    return (this.db.query(this.sql).get(...(this.args as never[])) as T) ?? null;
  }
  async all<T>(): Promise<D1Result<T>> {
    return { results: this.db.query(this.sql).all(...(this.args as never[])) as T[], success: true, meta: {} };
  }
  runSync(): D1Result {
    const r = this.db.query(this.sql).run(...(this.args as never[]));
    return { results: [], success: true, meta: { changes: r.changes } };
  }
  async run(): Promise<D1Result> {
    return this.runSync();
  }
}

function makeEnv(extra: Partial<Env> = {}): { env: Env; db: Database } {
  const db = new Database(":memory:");
  const dir = join(import.meta.dir, "../migrations");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(dir, f), "utf8"));
  }
  const d1: D1Database = {
    prepare: (sql) => new FakeStatement(db, sql),
    batch: async (stmts) => db.transaction(() => stmts.map((s) => (s as FakeStatement).runSync()))(),
  };
  return { env: { DB: d1, ...extra }, db };
}

const NOW = Date.parse("2026-12-08T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const TOKEN = "t".repeat(40);
const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);

function heartbeat(installId = ID_A, extra: Partial<TelemetryHeartbeat> = {}): TelemetryHeartbeat {
  return {
    schemaVersion: 1,
    kind: "heartbeat",
    installId,
    version: "1.5.0",
    os: "darwin",
    arch: "arm64",
    installMethod: "homebrew",
    sessionsRunning: "2-5",
    nodesOnline: "1",
    ...extra,
  };
}

function rollupV1(installId = ID_A, day = "2026-12-07"): TelemetryRollupV1 {
  const zero = { redacted: 0, unredacted: 0 };
  return {
    schemaVersion: 1,
    kind: "rollup",
    installId,
    version: "1.6.0",
    day,
    models: [
      {
        provider: "omp",
        model: "claude-opus-5.5",
        sessionsStarted: 1,
        sessionsSettled: 1,
        costUsd: 1.5,
        findingsCreated: 2,
        reviewsApproved: 1,
        reviewsRejected: 0,
        reviewsNeedMoreEvidence: 0,
      },
    ],
    reportsGenerated: {
      markdown: zero,
      hackerone: zero,
      json: zero,
      sarif: zero,
      html: zero,
      pdf: zero,
    },
  };
}

function rollup(installId = ID_A, day = "2026-12-07"): TelemetryRollup {
  const zero = { redacted: 0, unredacted: 0 };
  return {
    schemaVersion: 2,
    kind: "rollup",
    installId,
    version: "1.6.1",
    day,
    models: [
      {
        provider: "omp",
        model: "claude-opus-5.5",
        sessionsStarted: 3,
        sessionsSettled: 2,
        costUsd: 4.25,
        findingsCreated: 5,
        reviewsApproved: 3,
        reviewsRejected: 1,
        reviewsNeedMoreEvidence: 1,
        sessionsReportingUsage: 2,
        tokensInput: 1000,
        tokensOutput: 250,
        tokensCacheRead: 4000,
        tokensCacheWrite: 100,
      },
    ],
    reportsGenerated: {
      markdown: { redacted: 2, unredacted: 0 },
      hackerone: zero,
      json: zero,
      sarif: zero,
      html: zero,
      pdf: { redacted: 1, unredacted: 1 },
    },
    probesRun: { sqli: 3, nosql: 0, lfi: 1, ssrf: 2, cmd: 0, ssti: 0, crlf: 0 },
  };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://telemetry.riftor.dev${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A POST whose body arrives as a stream, so it carries no content-length (chunked). */
function postStream(path: string, body: ReadableStream<Uint8Array>): Request {
  return new Request(`https://telemetry.riftor.dev${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit);
}

function getStats(token?: string): Request {
  return new Request("https://telemetry.riftor.dev/v1/stats", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const atNow = { now: NOW };

describe("private telemetry dashboard", () => {
  const url = "https://telemetry.riftor.dev/v1/stats/dashboard";
  const audience = "test-dashboard-audience";
  const basic = `Basic ${btoa(`riftor:${TOKEN}`)}`;
  const access = { aud: audience };
  const request = () => new Request(url);

  test("requires the dashboard Access audience from the runtime before querying D1", async () => {
    const { env, db } = makeEnv({ STATS_TOKEN: TOKEN, DASHBOARD_ACCESS_AUD: audience });
    db.close();
    const untrustedHeaders: HeadersInit[] = [
      {},
      { authorization: basic },
      { authorization: `Bearer ${TOKEN}` },
      { "cf-access-jwt-assertion": audience },
    ];
    for (const headers of untrustedHeaders) {
      const response = await worker.fetch(new Request(url, { headers }), env, {});
      expect(response.status).toBe(403);
      expect(response.headers.has("www-authenticate")).toBe(false);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect((await worker.fetch(request(), env, { access: { aud: "different-app" } })).status).toBe(403);
    const { DASHBOARD_ACCESS_AUD: _, ...withoutAudience } = env;
    expect((await worker.fetch(request(), withoutAudience, { access })).status).toBe(403);
    expect((await worker.fetch(getStats(), env, { access })).status).toBe(401);
  });

  test("serves precomputed metrics through one snapshot read and marks old data", async () => {
    const { env, db } = makeEnv({ DASHBOARD_ACCESS_AUD: audience });
    try {
      const pending = await worker.fetch(request(), env, { access });
      expect(pending.status).toBe(200);
      expect(pending.headers.has("www-authenticate")).toBe(false);
      expect(await pending.text()).toContain("first hourly snapshot is pending");

      await handle(post("/v1/heartbeat", heartbeat()), env, atNow);
      await handle(post("/v1/rollup", rollup()), env, atNow);
      // Test the render boundary independently of the ingest validator.
      db.exec("UPDATE install_days SET version = '<script>'");
      await refreshDashboardSnapshot(env, NOW);
      await refreshDashboardSnapshot(env, NOW - 60_000);

      const statements: string[] = [];
      const readEnv = {
        ...env,
        DB: {
          ...env.DB,
          prepare(sql: string) {
            statements.push(sql);
            return env.DB.prepare(sql);
          },
        },
      };
      const response = await handle(request(), readEnv, {
        now: NOW + 2 * 60 * 60 * 1000,
        accessAudience: audience,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(statements).toEqual(["SELECT snapshot FROM dashboard_snapshots WHERE schema_version = ?1"]);
      const html = await response.text();
      expect(html).toContain("Active this week</dt><dd>1");
      expect(html).toContain("2026-12-08T12:00:00.000Z");
      expect(html).toContain("Refresh overdue");
      expect(html).toContain("claude-opus-5.5");
      expect(html).toContain("$4.25");
      expect(html).toContain("&lt;script&gt;");
      expect(html).not.toContain("<script>");
      expect(html).not.toContain(ID_A);
      expect(html).not.toContain(TOKEN);
    } finally {
      db.close();
    }
  });

  test("charges the refresh to the existing write budget and preserves the last good snapshot", async () => {
    const { env, db } = makeEnv({ DASHBOARD_ACCESS_AUD: audience, WRITE_BUDGET_PER_DAY: "100" });
    try {
      await refreshDashboardSnapshot(env, NOW);
      const writes = db.query("SELECT writes FROM ingest_budget").get();
      expect(writes).toEqual({ writes: 2 });
      db.exec("UPDATE ingest_budget SET writes = 99");
      await refreshDashboardSnapshot(env, NOW + 60_000);
      expect(db.query("SELECT generated_at FROM dashboard_snapshots").get()).toEqual({ generated_at: NOW });
      expect(db.query("SELECT writes FROM ingest_budget").get()).toEqual({ writes: 99 });
      await refreshDashboardSnapshot({ ...env, INGEST_PAUSED: "1" }, NOW + DAY);
      expect(db.query("SELECT COUNT(*) AS n FROM ingest_budget").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  test("the snapshot and API count exactly 30 finished days and read live metrics together", async () => {
    const { env, db } = makeEnv({ DASHBOARD_ACCESS_AUD: audience });
    const dayAt = (offset: number) => new Date(NOW + offset * DAY).toISOString().slice(0, 10);
    try {
      // Include both outside boundaries with different weights to catch a shifted window.
      for (let i = -31; i <= 0; i++) {
        const weight = i === -31 ? 100 : i === 0 ? 200 : 1;
        db.query("INSERT INTO model_daily(day, provider, model, sessions_started) VALUES (?, 'pi', 'other', ?)").run(dayAt(i), weight);
        db.query("INSERT INTO reports_daily VALUES (?, 'html', ?, 0)").run(dayAt(i), weight);
        db.query("INSERT INTO probes_daily VALUES (?, 'lfi', ?)").run(dayAt(i), weight);
      }
      const stats = await buildStats(env, NOW);
      expect(stats.live).toEqual({ installs: 0, withRunningSessions: 0, withOnlineNodes: 0 });
      expect(stats.last30Days.models[0]?.sessionsStarted).toBe(30);
      expect(stats.last30Days.reports).toEqual([{ format: "html", redacted: 30, unredacted: 0 }]);
      expect(stats.last30Days.probes).toEqual([{ probeClass: "lfi", runs: 30 }]);

      const queries: string[] = [];
      const prepare = env.DB.prepare;
      env.DB.prepare = (sql) => {
        queries.push(sql);
        if (sql.includes("FROM install_days") && !db.query("SELECT * FROM installs_live").get()) {
          // A heartbeat arrives between reads. The two subsets must agree with the earlier total.
          db.query("INSERT INTO installs_live VALUES (?, ?, '1.0.0', 'linux', 'x64', 'binary', '1', '1')").run(ID_A, NOW);
        }
        return prepare(sql);
      };
      await refreshDashboardSnapshot(env, NOW);
      const row = db.query("SELECT snapshot FROM dashboard_snapshots").get() as { snapshot: string };
      expect(JSON.parse(row.snapshot)).toMatchObject({ live: stats.live, models: [{ sessionsStarted: 30 }] });
      expect(queries.filter((q) => q.includes("FROM installs_live"))).toHaveLength(1);
      expect(queries.join(" ")).not.toMatch(/reports_daily|probes_daily|tokens_input|SELECT os AS/);
      expect((await buildStats(env, NOW)).live).toEqual({ installs: 1, withRunningSessions: 1, withOnlineNodes: 1 });
    } finally {
      db.close();
    }
  });
});

describe("telemetry ingest worker", () => {
  test("heartbeat is stored, replies with the interval, and writes the daily row once", async () => {
    const { env, db } = makeEnv({ STATS_TOKEN: TOKEN });
    const res = await handle(post("/v1/heartbeat", heartbeat()), env, atNow);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ intervalSec: DEFAULT_HEARTBEAT_INTERVAL_SEC });
    const later = NOW + MIN_HEARTBEAT_GAP_MS + 60_000;
    await handle(post("/v1/heartbeat", heartbeat(ID_A, { version: "1.5.1" })), env, { ...atNow, now: later });
    expect(db.query("SELECT COUNT(*) AS n FROM install_days").get()).toEqual({ n: 1 });
    expect(db.query("SELECT version, last_seen FROM installs_live").get()).toEqual({ version: "1.5.1", last_seen: later });
    expect((await buildStats(env, later)).last7Days.versions).toEqual([{ key: "1.5.0", installs: 1 }]);
    await handle(post("/v1/heartbeat", heartbeat(ID_A, { version: "1.5.1" })), env, { now: NOW + DAY });
    expect((await buildStats(env, NOW + DAY)).last7Days.versions).toEqual([
      { key: "1.5.0", installs: 1 }, { key: "1.5.1", installs: 1 },
    ]);
    // CORS is deliberately absent: only control planes call this, never browsers.
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("rejects payloads outside the contract and stores nothing", async () => {
    const { env, db } = makeEnv();
    const smuggled = { ...heartbeat(), hostname: "acme-prod-db.internal" };
    expect((await handle(post("/v1/heartbeat", smuggled), env, atNow)).status).toBe(400);
    expect((await handle(post("/v1/heartbeat", "{nope"), env, atNow)).status).toBe(400);
    expect((await handle(post("/v1/heartbeat", heartbeat(), { "content-type": "text/plain" }), env, atNow)).status).toBe(415);
    expect((await handle(post("/v1/heartbeat", "x".repeat(40_000)), env, atNow)).status).toBe(413);
    expect((await handle(post("/v1/rollup", { ...rollup(), target: "https://acme.example" }), env, atNow)).status).toBe(400);
    expect((await handle(post("/v1/rollup", { ...rollupV1(), target: "https://acme.example" }), env, atNow)).status).toBe(400);
    expect(
      (
        await handle(
          post("/v1/rollup", { ...rollup(), probesRun: { ...rollup().probesRun, xss: 1 } }),
          env,
          atNow,
        )
      ).status,
    ).toBe(400);
    expect(db.query("SELECT COUNT(*) AS n FROM installs_live").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM rollup_receipts").get()).toEqual({ n: 0 });
  });

  test("body limit counts streamed bytes, so chunked and multi-byte bodies cannot bypass it", async () => {
    const { env, db } = makeEnv();
    // Chunked: no content-length to check up front, and the stream never ends on
    // its own. The Worker must abort with 413 once the cap is exceeded instead
    // of buffering the whole body.
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(8 * 1024).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    const chunked = postStream("/v1/heartbeat", endless);
    expect(chunked.headers.get("content-length")).toBeNull();
    expect((await handle(chunked, env, atNow)).status).toBe(413);
    expect(cancelled).toBe(true);
    // 32 KiB cap / 8 KiB chunks: a handful of pulls, not an unbounded read.
    expect(pulled).toBeLessThanOrEqual(6);

    // Multi-byte: under 32k characters but over 32 KiB of UTF-8 bytes.
    const encode = (text: string) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    const overBytes = `{"x":"${"é".repeat(17_000)}"}`;
    expect(overBytes.length).toBeLessThan(32 * 1024);
    expect(new TextEncoder().encode(overBytes).byteLength).toBeGreaterThan(32 * 1024);
    expect((await handle(postStream("/v1/heartbeat", encode(overBytes)), env, atNow)).status).toBe(413);
    // The same shape under the byte cap is read and then rejected as a payload, not as too large.
    const underBytes = `{"x":"${"é".repeat(11_000)}"}`;
    expect((await handle(postStream("/v1/heartbeat", encode(underBytes)), env, atNow)).status).toBe(400);

    expect(db.query("SELECT COUNT(*) AS n FROM installs_live").get()).toEqual({ n: 0 });
  });

  test("rollups are summed across installs, never double-counted, and only for finished recent days", async () => {
    const { env, db } = makeEnv();
    const send = async (r: TelemetryRollup) => (await (await handle(post("/v1/rollup", r), env, atNow)).json()) as { result: string };
    expect((await send(rollup(ID_A))).result).toBe("accepted");
    expect((await send(rollup(ID_A))).result).toBe("duplicate");
    expect((await send(rollup(ID_B))).result).toBe("accepted");
    expect((await send(rollup(ID_A, "2026-12-08"))).result).toBe("out_of_range"); // today, unfinished
    expect((await send(rollup(ID_A, "2026-11-01"))).result).toBe("out_of_range"); // beyond backfill
    expect(db.query("SELECT installs, sessions_started, cost_cents, reviews_approved FROM model_daily").get()).toEqual({
      installs: 2,
      sessions_started: 6,
      cost_cents: 850,
      reviews_approved: 6,
    });
    expect(db.query("SELECT format, redacted, unredacted FROM reports_daily ORDER BY format").all()).toEqual([
      { format: "markdown", redacted: 4, unredacted: 0 },
      { format: "pdf", redacted: 2, unredacted: 2 },
    ]);
    expect(db.query("SELECT probe_class, runs FROM probes_daily ORDER BY probe_class").all()).toEqual([
      { probe_class: "lfi", runs: 2 },
      { probe_class: "sqli", runs: 6 },
      { probe_class: "ssrf", runs: 4 },
    ]);
  });

  test("accepts both v1 (v1.6.0) and v2 rollups and aggregates tokens and probes into stats", async () => {
    const { env } = makeEnv({ STATS_TOKEN: TOKEN });
    expect((await (await handle(post("/v1/rollup", rollupV1(ID_A)), env, atNow)).json())).toEqual({ result: "accepted" });
    expect((await (await handle(post("/v1/rollup", rollup(ID_B)), env, atNow)).json())).toEqual({ result: "accepted" });

    const stats = (await (await handle(getStats(TOKEN), env, atNow)).json()) as any;
    expect(stats.last30Days.models[0]).toMatchObject({
      provider: "omp",
      model: "claude-opus-5.5",
      installDays: 2,
      sessionsStarted: 4,
      costUsd: 5.75,
      sessionsReportingUsage: 2,
      tokensInput: 1000,
      tokensOutput: 250,
      tokensCacheRead: 4000,
      tokensCacheWrite: 100,
    });
    expect(stats.last30Days.probes).toEqual([
      { probeClass: "sqli", runs: 3 },
      { probeClass: "ssrf", runs: 2 },
      { probeClass: "lfi", runs: 1 },
    ]);
  });

  test("stats are private: 401 without a configured, matching, strong token", async () => {
    const { env: noToken } = makeEnv();
    expect((await handle(getStats(TOKEN), noToken, atNow)).status).toBe(401);
    const { env: weak } = makeEnv({ STATS_TOKEN: "short" });
    expect((await handle(getStats("short"), weak, atNow)).status).toBe(401);
    const { env } = makeEnv({ STATS_TOKEN: TOKEN });
    expect((await handle(getStats(), env, atNow)).status).toBe(401);
    expect((await handle(getStats("x".repeat(40)), env, atNow)).status).toBe(401);

    await handle(post("/v1/heartbeat", heartbeat(ID_A)), env, atNow);
    await handle(post("/v1/heartbeat", heartbeat(ID_B, { sessionsRunning: "0", nodesOnline: "0" })), env, { ...atNow, now: NOW - 3 * DAY });
    await handle(post("/v1/rollup", rollup(ID_A)), env, atNow);
    const res = await handle(getStats(TOKEN), env, atNow);
    expect(res.status).toBe(200);
    const stats = (await res.json()) as any;
    expect(stats.live).toEqual({ installs: 1, withRunningSessions: 1, withOnlineNodes: 1 });
    expect(stats.active).toEqual({ day: 1, week: 2, month: 2 });
    expect(stats.last7Days.versions).toEqual([{ key: "1.5.0", installs: 2 }]);
    expect(stats.last30Days.models[0]).toMatchObject({ provider: "omp", model: "claude-opus-5.5", costUsd: 4.25 });
  });

  test("unknown routes are 404 and nothing is served at the root", async () => {
    const { env } = makeEnv({ STATS_TOKEN: TOKEN });
    expect((await handle(new Request("https://telemetry.riftor.dev/"), env, atNow)).status).toBe(404);
    expect((await handle(new Request("https://telemetry.riftor.dev/v1/heartbeat"), env, atNow)).status).toBe(404);
    expect((await handle(new Request("https://telemetry.riftor.dev/healthz"), env, atNow)).status).toBe(200);
  });

  test("free-tier controls: interval is clamped, pause writes nothing and backs clients off", async () => {
    for (const [value, expected] of [
      ["60", DEFAULT_HEARTBEAT_INTERVAL_SEC],
      ["3600", 3600],
      ["999999", MAX_HEARTBEAT_INTERVAL_SEC],
      ["junk", DEFAULT_HEARTBEAT_INTERVAL_SEC],
    ] as const) {
      const { env } = makeEnv({ HEARTBEAT_INTERVAL_SEC: value });
      expect(await (await handle(post("/v1/heartbeat", heartbeat()), env, atNow)).json()).toEqual({ intervalSec: expected });
    }
    const { env, db } = makeEnv({ INGEST_PAUSED: "1" });
    expect(await (await handle(post("/v1/heartbeat", heartbeat()), env, atNow)).json()).toEqual({ intervalSec: MAX_HEARTBEAT_INTERVAL_SEC });
    expect(await (await handle(post("/v1/rollup", rollup()), env, atNow)).json()).toEqual({ result: "paused" });
    expect(db.query("SELECT COUNT(*) AS n FROM installs_live").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM model_daily").get()).toEqual({ n: 0 });
  });

  test("daily cleanup keeps up with 100 installs and finishes after they stop", async () => {
    const { env, db } = makeEnv();
    const start = Date.parse("2026-01-01T00:00:00Z");
    const lastActiveDay = RETENTION_DAYS + 20;
    const rows = (where = "1") =>
      (db.query(
        `SELECT (SELECT COUNT(*) FROM installs_live WHERE ${where.replace("day", "date(last_seen / 1000, 'unixepoch')")})
           + (SELECT COUNT(*) FROM install_days WHERE ${where}) + (SELECT COUNT(*) FROM rollup_receipts WHERE ${where}) AS n`,
      ).get() as { n: number }).n;

    for (let day = 0; day <= lastActiveDay + RETENTION_DAYS + 1; day++) {
      const midnight = start + day * DAY;
      const keepFrom = new Date(midnight - RETENTION_DAYS * DAY).toISOString().slice(0, 10);
      const kept = rows(`day >= '${keepFrom}'`);
      for (let hour = 0; hour < 24; hour += 6) await worker.scheduled({ scheduledTime: midnight + hour * 3_600_000 }, env);
      expect(rows()).toBe(kept); // Everything expired is gone, and nothing else.
      if (day > lastActiveDay) continue;

      const today = new Date(midnight).toISOString().slice(0, 10);
      for (let i = 0; i < 100; i++) {
        // Install ids are replaced every 30 days.
        const id = (Math.floor(day / 30) * 100 + i).toString(16).padStart(32, "0");
        // 32 heartbeats in a working day cost two rows each, and one for the day.
        expect(await spendWriteBudget(env, midnight, 32 * 2 + 1)).not.toBeNull();
        db.query("INSERT INTO installs_live VALUES (?, ?, '1.0.0', 'linux', 'x64', 'binary', '0', '0') ON CONFLICT DO UPDATE SET last_seen = excluded.last_seen").run(id, midnight);
        db.query("INSERT INTO install_days VALUES (?, ?, '1.0.0', 'linux', 'x64', 'binary')").run(today, id);
        db.query("INSERT INTO rollup_receipts VALUES (?, ?, ?)").run(id, today, midnight);
      }
    }
    expect(rows()).toBe(0);
    db.close();
  });

  test("schema has no column that could hold an IP, user agent or free text", () => {
    const { db } = makeEnv();
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    const columns = tables.flatMap(({ name }) =>
      (db.query(`PRAGMA table_info(${name})`).all() as { name: string }[]).map((c) => c.name),
    );
    for (const c of columns) expect(c).not.toMatch(/ip|agent|host|url|name|title|path/i);
  });
});

describe("abuse limits (account-wide free tier)", () => {
  const randomId = (i: number) => i.toString(16).padStart(32, "0");
  const realWrites = (db: Database) => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;

  test("cleanup uses a tenth of the daily budget, and nothing when there is nothing to delete", async () => {
    const { env, db } = makeEnv({ WRITE_BUDGET_PER_DAY: "100" });
    const old = NOW - (RETENTION_DAYS + 5) * DAY;
    for (let i = 0; i < 40; i++) {
      await handle(post("/v1/heartbeat", heartbeat(randomId(i))), env, { now: old - i * DAY });
    }
    await handle(post("/v1/heartbeat", heartbeat(ID_A)), env, atNow);
    const left = () => (db.query("SELECT (SELECT COUNT(*) FROM installs_live) + (SELECT COUNT(*) FROM install_days) AS n").get() as { n: number }).n;

    await prune({ ...env, INGEST_PAUSED: "1" }, NOW);
    expect(left()).toBe(82);
    let runs = 0;
    for (let now = NOW + DAY; left() > 2; now += DAY) {
      const before = realWrites(db);
      await prune(env, now);
      expect(realWrites(db) - before).toBeLessThanOrEqual(10);
      expect(++runs).toBeLessThan(20);
    }
    expect(db.query("SELECT install_id FROM install_days").all()).toEqual([{ install_id: ID_A }]);

    const before = realWrites(db);
    await prune(env, NOW);
    expect(realWrites(db)).toBe(before);
    db.close();
  });

  test("a flood of forged installs can never write more rows than the daily budget", async () => {
    const { env, db } = makeEnv({ WRITE_BUDGET_PER_DAY: "100" });
    const before = realWrites(db);
    let lastInterval = 0;
    for (let i = 1; i <= 200; i++) {
      const res = await handle(post("/v1/heartbeat", heartbeat(randomId(i))), env, atNow);
      expect(res.status).toBe(200);
      lastInterval = ((await res.json()) as { intervalSec: number }).intervalSec;
    }
    // Every row SQLite changed (budget row included) stays within the cap.
    expect(realWrites(db) - before).toBeLessThanOrEqual(100);
    const stored = (db.query("SELECT COUNT(*) AS n FROM installs_live").get() as { n: number }).n;
    expect(stored).toBe(33); // 3 rows each for a new install: 33 * 3 = 99
    // Over budget, clients are told to back off.
    expect(lastInterval).toBe(DEFAULT_HEARTBEAT_INTERVAL_SEC * 4);

    // Rollups over budget get 503 so real clients keep the day and retry; nothing is counted.
    const r = await handle(post("/v1/rollup", rollup(ID_A)), env, atNow);
    expect(r.status).toBe(503);
    expect(db.query("SELECT COUNT(*) AS n FROM model_daily").get()).toEqual({ n: 0 });

    // The budget resets at midnight UTC.
    const tomorrow = NOW + DAY;
    const ok = await handle(post("/v1/rollup", rollup(ID_A, "2026-12-08")), env, { ...atNow, now: tomorrow });
    expect(await ok.json()).toEqual({ result: "accepted" });
  });

  test("replaying a known install within 10 minutes costs no writes", async () => {
    const { env, db } = makeEnv();
    await handle(post("/v1/heartbeat", heartbeat()), env, atNow);
    const before = realWrites(db);
    for (let i = 0; i < 50; i++) await handle(post("/v1/heartbeat", heartbeat()), env, { ...atNow, now: NOW + i * 1000 });
    expect(realWrites(db)).toBe(before);
  });

  test("repeated heartbeats preserve the adaptive interval until UTC midnight without writing", async () => {
    const { env, db } = makeEnv({ WRITE_BUDGET_PER_DAY: "100" });
    const now = Date.parse("2026-12-08T23:59:00Z");
    const send = async (time: number) => (await handle(post("/v1/heartbeat", heartbeat()), env, { now: time })).json();
    await send(now);
    for (const [used, factor] of [[49, 1], [50, 2], [80, 4], [90, 4]] as const) {
      db.query("UPDATE ingest_budget SET writes = ?").run(used);
      const before = realWrites(db);
      expect(await send(now + 1000)).toEqual({ intervalSec: DEFAULT_HEARTBEAT_INTERVAL_SEC * factor });
      expect(realWrites(db)).toBe(before);
    }
    expect(await send(now + 60_000)).toEqual({ intervalSec: DEFAULT_HEARTBEAT_INTERVAL_SEC });
    db.close();
  });

  test("duplicate rollups are answered without spending budget", async () => {
    const { env, db } = makeEnv();
    await handle(post("/v1/rollup", rollup()), env, atNow);
    const before = realWrites(db);
    for (let i = 0; i < 20; i++) {
      expect(await (await handle(post("/v1/rollup", rollup()), env, atNow)).json()).toEqual({ result: "duplicate" });
    }
    expect(realWrites(db)).toBe(before);
  });

  test("clients are slowed down as the budget fills, and stats report usage", async () => {
    const { env } = makeEnv({ WRITE_BUDGET_PER_DAY: "100", STATS_TOKEN: TOKEN });
    const intervals: number[] = [];
    for (let i = 1; i <= 30; i++) {
      const res = await handle(post("/v1/heartbeat", heartbeat(randomId(i))), env, atNow);
      intervals.push(((await res.json()) as { intervalSec: number }).intervalSec);
    }
    expect(intervals[0]).toBe(DEFAULT_HEARTBEAT_INTERVAL_SEC); // 3/100 used
    expect(intervals[19]).toBe(DEFAULT_HEARTBEAT_INTERVAL_SEC * 2); // 60/100
    expect(intervals[29]).toBe(DEFAULT_HEARTBEAT_INTERVAL_SEC * 4); // 90/100
    const stats = (await (await handle(getStats(TOKEN), env, atNow)).json()) as any;
    expect(stats.writeBudget).toEqual({ limit: 100, usedToday: 90 });
  });

  test("probe rows in a v2 rollup are charged against the daily write budget", async () => {
    // budget 100: consume 96 rows (32 installs * 3 rows), leaving 4 rows.
    // A v2 rollup with 1 receipt + 1 model + 3 probe classes + 1 budget row = 6 writes -> 503.
    const { env, db } = makeEnv({ WRITE_BUDGET_PER_DAY: "100" });
    for (let i = 1; i <= 32; i++) {
      await handle(post("/v1/heartbeat", heartbeat(randomId(i))), env, atNow);
    }
    const before = realWrites(db);
    const v2 = rollup(ID_A);
    v2.reportsGenerated = {
      markdown: { redacted: 0, unredacted: 0 },
      hackerone: { redacted: 0, unredacted: 0 },
      json: { redacted: 0, unredacted: 0 },
      sarif: { redacted: 0, unredacted: 0 },
      html: { redacted: 0, unredacted: 0 },
      pdf: { redacted: 0, unredacted: 0 },
    };
    const res = await handle(post("/v1/rollup", v2), env, atNow);
    expect(res.status).toBe(503);
    expect(realWrites(db)).toBe(before);
    expect(db.query("SELECT COUNT(*) AS n FROM probes_daily").get()).toEqual({ n: 0 });
  });
});

describe("control plane sender against the worker", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  function sender(env: Env, override?: typeof fetch) {
    const dir = mkdtempSync(join(tmpdir(), "riftor-worker-e2e-"));
    dirs.push(dir);
    const db = new Database(":memory:");
    migrateSchema(db);
    const stores = { listSessions: () => [], listMachines: () => [], db } as unknown as TelemetryStores;
    const fetchImpl = (async (url: string, init?: RequestInit) =>
      handle(new Request(url, init), env, atNow)) as unknown as typeof fetch;
    return new TelemetrySender({ dataDir: dir, stores, env: {}, release: true, fetchImpl: override ?? fetchImpl });
  }

  test("a real heartbeat is accepted and the server can only slow the client down", async () => {
    const slow = makeEnv({ HEARTBEAT_INTERVAL_SEC: "3600" });
    const s1 = sender(slow.env);
    expect(s1.nextIntervalMs()).toBe(DEFAULT_HEARTBEAT_INTERVAL_SEC * 1000);
    expect(await s1.sendHeartbeat()).toBe(true);
    expect(slow.db.query("SELECT COUNT(*) AS n FROM installs_live").get()).toEqual({ n: 1 });
    expect(s1.nextIntervalMs()).toBe(3600 * 1000);

    // A misbehaving server asking for a faster rate than the client default is ignored.
    const fast = makeEnv();
    const s2 = sender(fast.env, (async () => Response.json({ intervalSec: 10 })) as unknown as typeof fetch);
    await s2.sendHeartbeat();
    expect(s2.nextIntervalMs()).toBe(DEFAULT_HEARTBEAT_INTERVAL_SEC * 1000);
  });
});
