import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TelemetryHeartbeat, TelemetryRollup } from "../../../packages/contracts/src/telemetry.ts";
import { migrateSchema } from "../../../packages/server/src/db/database.ts";
import { TelemetrySender, type TelemetryStores } from "../../../packages/server/src/telemetry/sender.ts";
import type { D1Database, D1PreparedStatement, D1Result, Env } from "./env";
import { DEFAULT_HEARTBEAT_INTERVAL_SEC, handle, MAX_HEARTBEAT_INTERVAL_SEC, RETENTION_DAYS } from "./index.ts";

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
  db.exec(readFileSync(join(import.meta.dir, "../migrations/0001_init.sql"), "utf8"));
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

function rollup(installId = ID_A, day = "2026-12-07"): TelemetryRollup {
  const zero = { redacted: 0, unredacted: 0 };
  return {
    schemaVersion: 1,
    kind: "rollup",
    installId,
    version: "1.5.0",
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
  };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://telemetry.riftor.dev${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function getStats(token?: string): Request {
  return new Request("https://telemetry.riftor.dev/v1/stats", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const noPrune = { now: NOW, random: () => 0.99 };

describe("telemetry ingest worker", () => {
  test("heartbeat is stored, replies with the interval, and writes the daily row once", async () => {
    const { env, db } = makeEnv({ STATS_TOKEN: TOKEN });
    const res = await handle(post("/v1/heartbeat", heartbeat()), env, noPrune);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ intervalSec: DEFAULT_HEARTBEAT_INTERVAL_SEC });
    await handle(post("/v1/heartbeat", heartbeat(ID_A, { version: "1.5.1" })), env, { ...noPrune, now: NOW + 60_000 });
    expect(db.query("SELECT COUNT(*) AS n FROM install_days").get()).toEqual({ n: 1 });
    expect(db.query("SELECT version, last_seen FROM installs_live").get()).toEqual({ version: "1.5.1", last_seen: NOW + 60_000 });
    // CORS is deliberately absent: only control planes call this, never browsers.
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("rejects payloads outside the contract and stores nothing", async () => {
    const { env, db } = makeEnv();
    const smuggled = { ...heartbeat(), hostname: "acme-prod-db.internal" };
    expect((await handle(post("/v1/heartbeat", smuggled), env, noPrune)).status).toBe(400);
    expect((await handle(post("/v1/heartbeat", "{nope"), env, noPrune)).status).toBe(400);
    expect((await handle(post("/v1/heartbeat", heartbeat(), { "content-type": "text/plain" }), env, noPrune)).status).toBe(415);
    expect((await handle(post("/v1/heartbeat", "x".repeat(40_000)), env, noPrune)).status).toBe(413);
    expect((await handle(post("/v1/rollup", { ...rollup(), target: "https://acme.example" }), env, noPrune)).status).toBe(400);
    expect(db.query("SELECT COUNT(*) AS n FROM installs_live").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM rollup_receipts").get()).toEqual({ n: 0 });
  });

  test("rollups are summed across installs, never double-counted, and only for finished recent days", async () => {
    const { env, db } = makeEnv();
    const send = async (r: TelemetryRollup) => (await (await handle(post("/v1/rollup", r), env, noPrune)).json()) as { result: string };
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
  });

  test("stats are private: 401 without a configured, matching, strong token", async () => {
    const { env: noToken } = makeEnv();
    expect((await handle(getStats(TOKEN), noToken, noPrune)).status).toBe(401);
    const { env: weak } = makeEnv({ STATS_TOKEN: "short" });
    expect((await handle(getStats("short"), weak, noPrune)).status).toBe(401);
    const { env } = makeEnv({ STATS_TOKEN: TOKEN });
    expect((await handle(getStats(), env, noPrune)).status).toBe(401);
    expect((await handle(getStats("x".repeat(40)), env, noPrune)).status).toBe(401);

    await handle(post("/v1/heartbeat", heartbeat(ID_A)), env, noPrune);
    await handle(post("/v1/heartbeat", heartbeat(ID_B, { sessionsRunning: "0", nodesOnline: "0" })), env, { ...noPrune, now: NOW - 3 * DAY });
    await handle(post("/v1/rollup", rollup(ID_A)), env, noPrune);
    const res = await handle(getStats(TOKEN), env, noPrune);
    expect(res.status).toBe(200);
    const stats = (await res.json()) as any;
    expect(stats.live).toEqual({ installs: 1, withRunningSessions: 1, withOnlineNodes: 1 });
    expect(stats.active).toEqual({ day: 1, week: 2, month: 2 });
    expect(stats.last7Days.versions).toEqual([{ key: "1.5.0", installs: 2 }]);
    expect(stats.last30Days.models[0]).toMatchObject({ provider: "omp", model: "claude-opus-5.5", costUsd: 4.25 });
  });

  test("unknown routes are 404 and nothing is served at the root", async () => {
    const { env } = makeEnv({ STATS_TOKEN: TOKEN });
    expect((await handle(new Request("https://telemetry.riftor.dev/"), env, noPrune)).status).toBe(404);
    expect((await handle(new Request("https://telemetry.riftor.dev/v1/heartbeat"), env, noPrune)).status).toBe(404);
    expect((await handle(new Request("https://telemetry.riftor.dev/healthz"), env, noPrune)).status).toBe(200);
  });

  test("free-tier controls: interval is clamped, pause writes nothing and backs clients off", async () => {
    for (const [value, expected] of [
      ["60", DEFAULT_HEARTBEAT_INTERVAL_SEC],
      ["3600", 3600],
      ["999999", MAX_HEARTBEAT_INTERVAL_SEC],
      ["junk", DEFAULT_HEARTBEAT_INTERVAL_SEC],
    ] as const) {
      const { env } = makeEnv({ HEARTBEAT_INTERVAL_SEC: value });
      expect(await (await handle(post("/v1/heartbeat", heartbeat()), env, noPrune)).json()).toEqual({ intervalSec: expected });
    }
    const { env, db } = makeEnv({ INGEST_PAUSED: "1" });
    expect(await (await handle(post("/v1/heartbeat", heartbeat()), env, noPrune)).json()).toEqual({ intervalSec: MAX_HEARTBEAT_INTERVAL_SEC });
    expect(await (await handle(post("/v1/rollup", rollup()), env, noPrune)).json()).toEqual({ result: "paused" });
    expect(db.query("SELECT COUNT(*) AS n FROM installs_live").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM model_daily").get()).toEqual({ n: 0 });
  });

  test("opportunistic prune removes per-install rows past retention", async () => {
    const { env, db } = makeEnv();
    const old = NOW - (RETENTION_DAYS + 5) * DAY;
    await handle(post("/v1/heartbeat", heartbeat(ID_B)), env, { ...noPrune, now: old });
    await handle(post("/v1/heartbeat", heartbeat(ID_A)), env, { now: NOW, random: () => 0 });
    expect(db.query("SELECT install_id FROM installs_live").all()).toEqual([{ install_id: ID_A }]);
    expect(db.query("SELECT install_id FROM install_days").all()).toEqual([{ install_id: ID_A }]);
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
      handle(new Request(url, init), env, noPrune)) as unknown as typeof fetch;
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
