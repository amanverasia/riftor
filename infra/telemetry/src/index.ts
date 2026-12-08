/**
 * Riftor telemetry ingest Worker (issue #59, PR C).
 *
 * Public surface is intentionally tiny:
 *   POST /v1/heartbeat   anonymous heartbeat from a release control plane
 *   POST /v1/rollup      anonymous daily rollup (one per install per UTC day)
 *   GET  /healthz        liveness
 * Private:
 *   GET  /v1/stats       aggregate stats; requires `Authorization: Bearer $STATS_TOKEN`
 *   GET  /v1/stats/dashboard  private HTML dashboard from a scheduled snapshot
 *
 * There is no CORS or public stats endpoint. Payloads must pass
 * the same strict allowlist validators the client uses. The request IP, headers
 * and body are never stored or logged.
 *
 * Free tier: the heartbeat reply tells clients how often to send (`intervalSec`,
 * from HEARTBEAT_INTERVAL_SEC). Clients only ever slow down, so raising it sheds
 * load without a release. INGEST_PAUSED=1 acknowledges everything without writing.
 * Old ingest rows are pruned opportunistically.
 */
import {
  isValidTelemetryHeartbeat,
  isValidTelemetryRollupPayload,
  TELEMETRY_PROBE_CLASSES,
  TELEMETRY_REPORT_FORMATS,
  type TelemetryHeartbeat,
  type TelemetryRollupPayload,
} from "../../../packages/contracts/src/telemetry.ts";
import type { D1PreparedStatement, Env } from "./env";
import { dashboardResponse, type DashboardModel, type DashboardSnapshot } from "./dashboard.ts";

export const MAX_BODY_BYTES = 32 * 1024;
/** An install counts as live if it sent a heartbeat this recently. */
export const LIVE_WINDOW_MS = 10 * 60 * 1000;
/** Clients backfill at most 7 finished days; allow a little slack. */
export const MAX_ROLLUP_AGE_DAYS = 8;
/** Raw per-install rows (heartbeat state, receipts) are pruned after this. */
export const RETENTION_DAYS = 90;
/** Matches the client default; the client never sends faster than this. */
export const DEFAULT_HEARTBEAT_INTERVAL_SEC = 15 * 60;
export const MAX_HEARTBEAT_INTERVAL_SEC = 24 * 60 * 60;
/** Roughly one heartbeat in this many triggers a prune (instead of a cron trigger). */
export const PRUNE_ONE_IN = 2000;
/**
 * Default daily cap on D1 rows written by this Worker: 20% of the account-wide free
 * limit (100k/day), so a flood of forged payloads can never starve other databases.
 */
export const DEFAULT_WRITE_BUDGET_PER_DAY = 20_000;
/** Heartbeats from one install closer together than this cost no writes. */
export const MIN_HEARTBEAT_GAP_MS = 10 * 60 * 1000;

export function writeBudgetPerDay(env: Env): number {
  const n = Number(env.WRITE_BUDGET_PER_DAY);
  if (!env.WRITE_BUDGET_PER_DAY || !Number.isFinite(n)) return DEFAULT_WRITE_BUDGET_PER_DAY;
  return Math.min(90_000, Math.max(100, Math.round(n)));
}

/**
 * Reserves `cost` rows from today's write budget in one statement (which is itself
 * one of the rows). Returns rows used so far today, or null when over budget, in
 * which case the caller must write nothing.
 */
export async function spendWriteBudget(env: Env, now: number, cost: number): Promise<number | null> {
  const row = await env.DB.prepare(
    `INSERT INTO ingest_budget (day, writes) VALUES (?1, ?2)
     ON CONFLICT(day) DO UPDATE SET writes = writes + excluded.writes
       WHERE writes + excluded.writes <= ?3
     RETURNING writes`,
  )
    .bind(utcDay(now), cost, writeBudgetPerDay(env))
    .first<{ writes: number }>();
  return row ? row.writes : null;
}

/** The configured interval, stretched as today's write budget fills up. */
export function adaptiveIntervalSec(env: Env, used: number | null): number {
  const base = heartbeatIntervalSec(env);
  const fraction = used === null ? 1 : used / writeBudgetPerDay(env);
  const factor = fraction >= 0.8 ? 4 : fraction >= 0.5 ? 2 : 1;
  return Math.min(MAX_HEARTBEAT_INTERVAL_SEC, base * factor);
}

export function heartbeatIntervalSec(env: Env): number {
  const n = Number(env.HEARTBEAT_INTERVAL_SEC);
  if (!Number.isFinite(n)) return DEFAULT_HEARTBEAT_INTERVAL_SEC;
  return Math.min(MAX_HEARTBEAT_INTERVAL_SEC, Math.max(DEFAULT_HEARTBEAT_INTERVAL_SEC, Math.round(n)));
}

const DAY_MS = 24 * 60 * 60 * 1000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

async function readJson(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return { ok: false, res: json({ error: "content-type must be application/json" }, 415) };
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return { ok: false, res: json({ error: "payload too large" }, 413) };
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, res: json({ error: "payload too large" }, 413) };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, res: json({ error: "invalid json" }, 400) };
  }
}

export type HeartbeatResult = { stored: boolean; used: number | null; reason?: "too_soon" | "over_budget" };

export async function ingestHeartbeat(env: Env, hb: TelemetryHeartbeat, now: number): Promise<HeartbeatResult> {
  // One read decides everything, so replays and floods of a known id cost no writes.
  const prev = await env.DB.prepare(`SELECT last_seen FROM installs_live WHERE install_id = ?1`)
    .bind(hb.installId)
    .first<{ last_seen: number }>();
  if (prev && now - prev.last_seen < MIN_HEARTBEAT_GAP_MS) return { stored: false, used: 0, reason: "too_soon" };
  const firstToday = !prev || utcDay(prev.last_seen) !== utcDay(now);

  const used = await spendWriteBudget(env, now, 2 + (firstToday ? 1 : 0));
  if (used === null) return { stored: false, used: null, reason: "over_budget" };

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO installs_live (install_id, last_seen, version, os, arch, install_method, sessions_running, nodes_online)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(install_id) DO UPDATE SET
         last_seen = excluded.last_seen, version = excluded.version, os = excluded.os, arch = excluded.arch,
         install_method = excluded.install_method, sessions_running = excluded.sessions_running,
         nodes_online = excluded.nodes_online`,
    ).bind(hb.installId, now, hb.version, hb.os, hb.arch, hb.installMethod, hb.sessionsRunning, hb.nodesOnline),
  ];
  if (firstToday) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO install_days (day, install_id, version, os, arch, install_method)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).bind(utcDay(now), hb.installId, hb.version, hb.os, hb.arch, hb.installMethod),
    );
  }
  await env.DB.batch(stmts);
  return { stored: true, used };
}

export type RollupResult = "accepted" | "duplicate" | "out_of_range" | "over_budget";

export async function ingestRollup(env: Env, r: TelemetryRollupPayload, now: number): Promise<RollupResult> {
  const dayMs = Date.parse(`${r.day}T00:00:00Z`);
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  // Only finished days, and only within the client's backfill window.
  if (dayMs >= today || today - dayMs > MAX_ROLLUP_AGE_DAYS * DAY_MS) return "out_of_range";

  // The receipt is a plain INSERT first in the batch: a repeat (install, day) hits the
  // primary key, the whole batch rolls back, and nothing is double-counted.
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`INSERT INTO rollup_receipts (install_id, day, received_at) VALUES (?1, ?2, ?3)`).bind(
      r.installId,
      r.day,
      now,
    ),
  ];
  for (const m of r.models) {
    const usage =
      "sessionsReportingUsage" in m
        ? {
            reporting: m.sessionsReportingUsage,
            input: m.tokensInput,
            output: m.tokensOutput,
            cacheRead: m.tokensCacheRead,
            cacheWrite: m.tokensCacheWrite,
          }
        : { reporting: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    stmts.push(
      env.DB.prepare(
        `INSERT INTO model_daily (day, provider, model, installs, sessions_started, sessions_settled, cost_cents,
           findings_created, reviews_approved, reviews_rejected, reviews_need_more_evidence,
           sessions_reporting_usage, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write)
         VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(day, provider, model) DO UPDATE SET
           installs = installs + 1,
           sessions_started = sessions_started + excluded.sessions_started,
           sessions_settled = sessions_settled + excluded.sessions_settled,
           cost_cents = cost_cents + excluded.cost_cents,
           findings_created = findings_created + excluded.findings_created,
           reviews_approved = reviews_approved + excluded.reviews_approved,
           reviews_rejected = reviews_rejected + excluded.reviews_rejected,
           reviews_need_more_evidence = reviews_need_more_evidence + excluded.reviews_need_more_evidence,
           sessions_reporting_usage = sessions_reporting_usage + excluded.sessions_reporting_usage,
           tokens_input = tokens_input + excluded.tokens_input,
           tokens_output = tokens_output + excluded.tokens_output,
           tokens_cache_read = tokens_cache_read + excluded.tokens_cache_read,
           tokens_cache_write = tokens_cache_write + excluded.tokens_cache_write`,
      ).bind(
        r.day,
        m.provider,
        m.model,
        m.sessionsStarted,
        m.sessionsSettled,
        Math.round(m.costUsd * 100),
        m.findingsCreated,
        m.reviewsApproved,
        m.reviewsRejected,
        m.reviewsNeedMoreEvidence,
        usage.reporting,
        usage.input,
        usage.output,
        usage.cacheRead,
        usage.cacheWrite,
      ),
    );
  }
  for (const format of TELEMETRY_REPORT_FORMATS) {
    const c = r.reportsGenerated[format];
    if (c.redacted === 0 && c.unredacted === 0) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO reports_daily (day, format, redacted, unredacted) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(day, format) DO UPDATE SET
           redacted = redacted + excluded.redacted, unredacted = unredacted + excluded.unredacted`,
      ).bind(r.day, format, c.redacted, c.unredacted),
    );
  }
  if (r.schemaVersion === 2) {
    for (const probeClass of TELEMETRY_PROBE_CLASSES) {
      const runs = r.probesRun[probeClass];
      if (runs === 0) continue;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO probes_daily (day, probe_class, runs) VALUES (?1, ?2, ?3)
           ON CONFLICT(day, probe_class) DO UPDATE SET runs = runs + excluded.runs`,
        ).bind(r.day, probeClass, runs),
      );
    }
  }

  // Known duplicates are answered from a read, without spending budget.
  const seen = await env.DB.prepare(`SELECT 1 AS x FROM rollup_receipts WHERE install_id = ?1 AND day = ?2`)
    .bind(r.installId, r.day)
    .first();
  if (seen) return "duplicate";
  // +1 for the budget row itself.
  if ((await spendWriteBudget(env, now, stmts.length + 1)) === null) return "over_budget";

  try {
    await env.DB.batch(stmts);
    return "accepted";
  } catch (err) {
    if (String((err as Error)?.message ?? err).includes("UNIQUE constraint failed")) return "duplicate";
    throw err;
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function isAuthorized(req: Request, env: Env, allowBasic = false): boolean {
  const token = env.STATS_TOKEN;
  if (!token || token.length < 24) return false; // fail closed until a strong token is configured
  const header = req.headers.get("authorization") ?? "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (m) return timingSafeEqual(m[1]!.trim(), token);
  const basic = allowBasic && /^Basic\s+(\S+)$/i.exec(header);
  if (!basic) return false;
  try {
    const credentials = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(basic[1]!), (char) => char.charCodeAt(0)));
    return timingSafeEqual(credentials, `riftor:${token}`);
  } catch {
    return false;
  }
}

export async function buildStats(env: Env, now: number, versionLimit = -1) {
  const today = utcDay(now);
  const since = (days: number) => utcDay(now - (days - 1) * DAY_MS);
  const count = async (sql: string, ...args: unknown[]) =>
    ((await env.DB.prepare(sql).bind(...args).first<{ n: number }>())?.n ?? 0) as number;

  const liveSince = now - LIVE_WINDOW_MS;
  const live = {
    installs: await count(`SELECT COUNT(*) AS n FROM installs_live WHERE last_seen >= ?1`, liveSince),
    withRunningSessions: await count(
      `SELECT COUNT(*) AS n FROM installs_live WHERE last_seen >= ?1 AND sessions_running != '0'`,
      liveSince,
    ),
    withOnlineNodes: await count(
      `SELECT COUNT(*) AS n FROM installs_live WHERE last_seen >= ?1 AND nodes_online != '0'`,
      liveSince,
    ),
  };
  const distinctSince = (days: number) =>
    count(`SELECT COUNT(DISTINCT install_id) AS n FROM install_days WHERE day >= ?1`, since(days));
  const active = { day: await distinctSince(1), week: await distinctSince(7), month: await distinctSince(30) };

  const mix = async (column: "version" | "os" | "arch" | "install_method") =>
    (
      await env.DB.prepare(
        `SELECT ${column} AS key, COUNT(DISTINCT install_id) AS installs FROM install_days
         WHERE day >= ?1 GROUP BY ${column} ORDER BY installs DESC, ${column} ASC LIMIT ?2`,
      )
        .bind(since(7), column === "version" ? versionLimit : -1)
        .all<{ key: string; installs: number }>()
    ).results;

  const models = (
    await env.DB.prepare(
      `SELECT provider, model, SUM(installs) AS installDays, SUM(sessions_started) AS sessionsStarted,
         SUM(sessions_settled) AS sessionsSettled, SUM(cost_cents) / 100.0 AS costUsd,
         SUM(findings_created) AS findingsCreated, SUM(reviews_approved) AS reviewsApproved,
         SUM(reviews_rejected) AS reviewsRejected, SUM(reviews_need_more_evidence) AS reviewsNeedMoreEvidence,
         SUM(sessions_reporting_usage) AS sessionsReportingUsage, SUM(tokens_input) AS tokensInput,
         SUM(tokens_output) AS tokensOutput, SUM(tokens_cache_read) AS tokensCacheRead,
         SUM(tokens_cache_write) AS tokensCacheWrite
       FROM model_daily WHERE day >= ?1 GROUP BY provider, model ORDER BY sessionsStarted DESC`,
    )
      .bind(since(30))
      .all<DashboardModel>()
  ).results;

  const reports = (
    await env.DB.prepare(
      `SELECT format, SUM(redacted) AS redacted, SUM(unredacted) AS unredacted FROM reports_daily
       WHERE day >= ?1 GROUP BY format ORDER BY format`,
    )
      .bind(since(30))
      .all()
  ).results;

  const probes = (
    await env.DB.prepare(
      `SELECT probe_class AS probeClass, SUM(runs) AS runs FROM probes_daily
       WHERE day >= ?1 GROUP BY probe_class ORDER BY runs DESC, probe_class ASC`,
    )
      .bind(since(30))
      .all()
  ).results;

  return {
    generatedAt: new Date(now).toISOString(),
    today,
    live,
    active,
    last7Days: {
      versions: await mix("version"),
      os: await mix("os"),
      arch: await mix("arch"),
      installMethods: await mix("install_method"),
    },
    last30Days: { models, reports, probes },
    writeBudget: {
      limit: writeBudgetPerDay(env),
      usedToday: await count(`SELECT writes AS n FROM ingest_budget WHERE day = ?1`, today),
    },
  };
}

const DASHBOARD_SNAPSHOT_VERSION = 1;

export async function refreshDashboardSnapshot(env: Env, now = Date.now()): Promise<void> {
  if (env.INGEST_PAUSED === "1" || (env.STATS_TOKEN?.length ?? 0) < 24) return;
  // One row for the budget reservation and one for the snapshot upsert.
  if ((await spendWriteBudget(env, now, 2)) === null) return;
  const stats = await buildStats(env, now, 8);
  const snapshot: DashboardSnapshot = {
    generatedAt: stats.generatedAt,
    live: stats.live,
    active: stats.active,
    versions: stats.last7Days.versions,
    models: stats.last30Days.models.map(({ provider, model, sessionsStarted, costUsd }) => ({
      provider, model, sessionsStarted, costUsd,
    })),
  };
  await env.DB.prepare(
    `INSERT INTO dashboard_snapshots (schema_version, generated_at, snapshot) VALUES (?1, ?2, ?3)
     ON CONFLICT(schema_version) DO UPDATE SET generated_at = excluded.generated_at, snapshot = excluded.snapshot
       WHERE excluded.generated_at > dashboard_snapshots.generated_at`,
  ).bind(DASHBOARD_SNAPSHOT_VERSION, now, JSON.stringify(snapshot)).run();
}

export async function prune(env: Env, now: number): Promise<void> {
  const rowsPerTable = 20;
  const cutoffMs = now - RETENTION_DAYS * DAY_MS;
  const cutoffDay = utcDay(cutoffMs);
  const statements = [
    env.DB.prepare(
      `DELETE FROM installs_live WHERE install_id IN (
         SELECT install_id FROM installs_live WHERE last_seen < ?1 LIMIT ?2
       )`,
    ).bind(cutoffMs, rowsPerTable),
    env.DB.prepare(
      `DELETE FROM install_days WHERE (day, install_id) IN (
         SELECT day, install_id FROM install_days WHERE day < ?1 LIMIT ?2
       )`,
    ).bind(cutoffDay, rowsPerTable),
    env.DB.prepare(
      `DELETE FROM rollup_receipts WHERE (install_id, day) IN (
         SELECT install_id, day FROM rollup_receipts WHERE day < ?1 LIMIT ?2
       )`,
    ).bind(cutoffDay, rowsPerTable),
    env.DB.prepare(
      `DELETE FROM ingest_budget WHERE day IN (
         SELECT day FROM ingest_budget WHERE day < ?1 LIMIT ?2
       )`,
    ).bind(utcDay(now - 7 * DAY_MS), rowsPerTable),
  ];
  // Reserve the maximum batch size before deleting, including the reservation write.
  const used = await spendWriteBudget(env, now, statements.length * rowsPerTable + 1);
  if (used !== null) await env.DB.batch(statements);
}

export interface HandleOptions {
  now?: number;
  random?: () => number;
  waitUntil?: (p: Promise<unknown>) => void;
}

export async function handle(req: Request, env: Env, opts: HandleOptions = {}): Promise<Response> {
  const now = opts.now ?? Date.now();
  const url = new URL(req.url);
  const route = `${req.method} ${url.pathname}`;
  const paused = env.INGEST_PAUSED === "1";
  try {
    switch (route) {
      case "GET /healthz":
        return json({ ok: true });
      case "POST /v1/heartbeat": {
        const body = await readJson(req);
        if (!body.ok) return body.res;
        if (!isValidTelemetryHeartbeat(body.value)) return json({ error: "invalid heartbeat" }, 400);
        if (paused) return json({ intervalSec: MAX_HEARTBEAT_INTERVAL_SEC });
        const result = await ingestHeartbeat(env, body.value, now);
        if (result.stored && (opts.random ?? Math.random)() * PRUNE_ONE_IN < 1) {
          const p = prune(env, now).catch(() => {});
          if (opts.waitUntil) opts.waitUntil(p);
          else await p;
        }
        return json({ intervalSec: adaptiveIntervalSec(env, result.used) });
      }
      case "POST /v1/rollup": {
        const body = await readJson(req);
        if (!body.ok) return body.res;
        if (!isValidTelemetryRollupPayload(body.value)) return json({ error: "invalid rollup" }, 400);
        const result = paused ? "paused" : await ingestRollup(env, body.value, now);
        // Over budget: a non-2xx makes the client keep the day and retry later, so real data is not lost.
        if (result === "over_budget") return json({ result }, 503);
        // Duplicates and out-of-range days are acknowledged so clients advance and never retry them.
        return json({ result }, 200);
      }
      case "GET /v1/stats":
        if (!isAuthorized(req, env)) return json({ error: "unauthorized" }, 401);
        return json(await buildStats(env, now));
      case "GET /v1/stats/dashboard": {
        if (!isAuthorized(req, env, true)) return dashboardResponse(null, now, 401);
        const row = await env.DB.prepare("SELECT snapshot FROM dashboard_snapshots WHERE schema_version = ?1")
          .bind(DASHBOARD_SNAPSHOT_VERSION)
          .first<{ snapshot: string }>();
        return dashboardResponse(row ? JSON.parse(row.snapshot) as DashboardSnapshot : null, now);
      }
      default:
        return json({ error: "not found" }, 404);
    }
  } catch {
    // Never echo internals; the request body is not logged.
    return json({ error: "internal error" }, 500);
  }
}
