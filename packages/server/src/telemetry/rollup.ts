import type { Database } from "bun:sqlite";
import {
  TELEMETRY_MAX_MODEL_ROWS,
  TELEMETRY_PROBE_CLASSES,
  TELEMETRY_REPORT_FORMATS,
  TELEMETRY_ROLLUP_SCHEMA_VERSION,
  normalizeTelemetryModel,
  normalizeTelemetryProvider,
  type TelemetryModelRow,
  type TelemetryProbeClass,
  type TelemetryReportCounts,
  type TelemetryReportFormat,
  type TelemetryRollup,
} from "@riftor/contracts";
import { SAMPLE_ENGAGEMENT_NAME } from "../db/sampleEngagement.ts";
import { RIFTOR_VERSION } from "../version.ts";

/** How many missed days a control plane catches up on after being offline. */
export const ROLLUP_BACKFILL_DAYS = 7;
const COUNTER_RETENTION_DAYS = 40;
const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC calendar day, YYYY-MM-DD. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
}

function dayRange(day: string): [string, string] {
  return [`${day}T00:00:00.000Z`, `${addDays(day, 1)}T00:00:00.000Z`];
}

// Synthetic sample engagements (riftor engagements seed-sample) are excluded so
// every seeded install doesn't report the same fake findings.
const REAL_ENGAGEMENT = `e.name != ? AND e.scope_json NOT LIKE '%acme-sample.test%'`;

// ── Local counters ─────────────────────────────────────────────────────────

/** Counts one report generation for today. Callers skip this while telemetry is off. */
export function recordReportGenerated(
  db: Database,
  format: TelemetryReportFormat,
  redacted: boolean,
  now: Date = new Date(),
): void {
  const day = utcDay(now);
  db.query(
    `INSERT INTO telemetry_counters (day, key, count) VALUES (?, ?, 1)
     ON CONFLICT(day, key) DO UPDATE SET count = count + 1`,
  ).run(day, `report.${format}.${redacted ? "redacted" : "unredacted"}`);
  db.query("DELETE FROM telemetry_counters WHERE day < ?").run(addDays(day, -COUNTER_RETENTION_DAYS));
}

function clampTokenInt(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
}

function tokenDelta(cur: number, prev: number | undefined): number {
  if (prev === undefined) return cur;
  return cur >= prev ? cur - prev : cur;
}

/**
 * Records cumulative session token counts by storing only the incremental delta
 * since the previous update into today's UTC bucket. Resilient to process
 * restarts (counter resets) and excludes synthetic sample engagements.
 */
export function recordSessionTokenUsage(
  db: Database,
  session: { id: string; engagementId: string; provider: string; model?: string | null },
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
  now: Date = new Date(),
): void {
  const provider = normalizeTelemetryProvider(session.provider);
  if (!provider) return;
  const real = db
    .query(`SELECT 1 AS ok FROM engagements e WHERE e.id = ? AND ${REAL_ENGAGEMENT}`)
    .get(session.engagementId, SAMPLE_ENGAGEMENT_NAME);
  if (!real) return;

  const model = normalizeTelemetryModel(session.model);
  const input = clampTokenInt(tokens.input);
  const output = clampTokenInt(tokens.output);
  const cacheRead = clampTokenInt(tokens.cacheRead);
  const cacheWrite = clampTokenInt(tokens.cacheWrite);
  const day = utcDay(now);
  const nowIso = now.toISOString();

  db.transaction(() => {
    const prev = db
      .query(
        `SELECT input_tokens AS input, output_tokens AS output, cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite
         FROM session_token_watermarks WHERE session_id = ?`,
      )
      .get(session.id) as { input: number; output: number; cacheRead: number; cacheWrite: number } | null;

    const dInput = tokenDelta(input, prev?.input);
    const dOutput = tokenDelta(output, prev?.output);
    const dCacheRead = tokenDelta(cacheRead, prev?.cacheRead);
    const dCacheWrite = tokenDelta(cacheWrite, prev?.cacheWrite);

    db.query(
      `INSERT INTO session_token_watermarks (session_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_read_tokens = excluded.cache_read_tokens,
         cache_write_tokens = excluded.cache_write_tokens,
         updated_at = excluded.updated_at`,
    ).run(session.id, input, output, cacheRead, cacheWrite, nowIso);

    db.query(
      `INSERT INTO telemetry_token_daily (day, session_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, session_id, provider, model) DO UPDATE SET
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
         cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens`,
    ).run(day, session.id, provider, model, dInput, dOutput, dCacheRead, dCacheWrite);

    db.query("DELETE FROM telemetry_token_daily WHERE day < ?").run(addDays(day, -COUNTER_RETENTION_DAYS));
  })();
}

// ── Sender bookkeeping (SQLite, never telemetry.json) ─────────────────────

export function getTelemetryState(db: Database, key: string): string | undefined {
  // `riftor telemetry preview` reads databases from older versions without migrating them.
  if (!hasTable(db, "telemetry_state")) return undefined;
  const row = db.query("SELECT value FROM telemetry_state WHERE key = ?").get(key) as { value: string } | null;
  return row?.value;
}

export function setTelemetryState(db: Database, key: string, value: string): void {
  db.query(
    `INSERT INTO telemetry_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/**
 * Complete UTC days still to send, oldest first. The first ever run sends only
 * yesterday; after an outage at most ROLLUP_BACKFILL_DAYS are caught up.
 */
export function pendingRollupDays(lastSentDay: string | undefined, now: Date): string[] {
  const yesterday = addDays(utcDay(now), -1);
  const earliest = addDays(yesterday, -(ROLLUP_BACKFILL_DAYS - 1));
  let start = lastSentDay ? addDays(lastSentDay, 1) : yesterday;
  if (start < earliest) start = earliest;
  const days: string[] = [];
  for (let d = start; d <= yesterday; d = addDays(d, 1)) days.push(d);
  return days;
}

// ── Rollup builder ─────────────────────────────────────────────────────────

type Row = { provider: string; model: string | null; n: number };

function hasTable(db: Database, name: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * Aggregates one complete UTC day. Only counts leave this function: model ids go
 * through the closed-set normalizer, and no text, id, path or name is selected.
 */
export function buildRollup(db: Database, installId: string, day: string, version: string = RIFTOR_VERSION): TelemetryRollup {
  const [from, to] = dayRange(day);
  const rows = new Map<string, TelemetryModelRow>();
  const costCents = new Map<string, number>();

  const rowFor = (providerRaw: string, modelRaw: string | null): TelemetryModelRow | null => {
    const provider = normalizeTelemetryProvider(providerRaw);
    if (!provider) return null;
    const model = normalizeTelemetryModel(modelRaw);
    const key = `${provider}/${model}`;
    let row = rows.get(key);
    if (!row) {
      row = {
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
      rows.set(key, row);
    }
    return row;
  };

  const started = db
    .query(
      `SELECT s.provider AS provider, s.model AS model, COUNT(*) AS n, COALESCE(SUM(s.cost_usd), 0) AS cost
       FROM sessions s JOIN engagements e ON e.id = s.engagement_id
       WHERE s.created_at >= ? AND s.created_at < ? AND ${REAL_ENGAGEMENT}
       GROUP BY s.provider, s.model`,
    )
    .all(from, to, SAMPLE_ENGAGEMENT_NAME) as Array<Row & { cost: number }>;
  for (const r of started) {
    const row = rowFor(r.provider, r.model);
    if (!row) continue;
    row.sessionsStarted += r.n;
    const key = `${row.provider}/${row.model}`;
    costCents.set(key, (costCents.get(key) ?? 0) + Math.max(0, Number(r.cost) || 0) * 100);
  }

  const settled = db
    .query(
      `SELECT s.provider AS provider, s.model AS model, COUNT(*) AS n
       FROM sessions s JOIN engagements e ON e.id = s.engagement_id
       WHERE s.settled_at >= ? AND s.settled_at < ? AND ${REAL_ENGAGEMENT}
       GROUP BY s.provider, s.model`,
    )
    .all(from, to, SAMPLE_ENGAGEMENT_NAME) as Row[];
  for (const r of settled) {
    const row = rowFor(r.provider, r.model);
    if (row) row.sessionsSettled += r.n;
  }

  // Agent findings only: manual operator findings have no creating session.
  const created = db
    .query(
      `SELECT s.provider AS provider, s.model AS model, COUNT(*) AS n
       FROM findings f
       JOIN sessions s ON s.id = f.created_by_session_id
       JOIN engagements e ON e.id = f.engagement_id
       WHERE f.created_at >= ? AND f.created_at < ? AND ${REAL_ENGAGEMENT}
       GROUP BY s.provider, s.model`,
    )
    .all(from, to, SAMPLE_ENGAGEMENT_NAME) as Row[];
  for (const r of created) {
    const row = rowFor(r.provider, r.model);
    if (row) row.findingsCreated += r.n;
  }

  const reviewed = db
    .query(
      `SELECT s.provider AS provider, s.model AS model, f.review_state AS state, COUNT(*) AS n
       FROM findings f
       JOIN sessions s ON s.id = f.created_by_session_id
       JOIN engagements e ON e.id = f.engagement_id
       WHERE f.reviewed_at >= ? AND f.reviewed_at < ? AND ${REAL_ENGAGEMENT}
       GROUP BY s.provider, s.model, f.review_state`,
    )
    .all(from, to, SAMPLE_ENGAGEMENT_NAME) as Array<Row & { state: string }>;
  for (const r of reviewed) {
    const row = rowFor(r.provider, r.model);
    if (!row) continue;
    if (r.state === "approved") row.reviewsApproved += r.n;
    else if (r.state === "rejected") row.reviewsRejected += r.n;
    else if (r.state === "needs_more_evidence") row.reviewsNeedMoreEvidence += r.n;
  }

  for (const [key, cents] of costCents) {
    const row = rows.get(key);
    if (row) row.costUsd = Math.round(cents) / 100;
  }

  const tokenRows = hasTable(db, "telemetry_token_daily")
    ? (db
        .query(
          `SELECT provider, model,
                  COUNT(DISTINCT session_id) AS reporting,
                  COALESCE(SUM(input_tokens), 0) AS input,
                  COALESCE(SUM(output_tokens), 0) AS output,
                  COALESCE(SUM(cache_read_tokens), 0) AS cacheRead,
                  COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite
           FROM telemetry_token_daily
           WHERE day = ?
           GROUP BY provider, model`,
        )
        .all(day) as Array<{
        provider: string;
        model: string;
        reporting: number;
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
      }>)
    : [];
  for (const r of tokenRows) {
    const row = rowFor(r.provider, r.model);
    if (!row) continue;
    row.sessionsReportingUsage += clampTokenInt(r.reporting);
    row.tokensInput += clampTokenInt(r.input);
    row.tokensOutput += clampTokenInt(r.output);
    row.tokensCacheRead += clampTokenInt(r.cacheRead);
    row.tokensCacheWrite += clampTokenInt(r.cacheWrite);
  }

  const models = [...rows.values()]
    .sort(
      (a, b) =>
        b.sessionsStarted +
        b.findingsCreated +
        b.sessionsReportingUsage -
        (a.sessionsStarted + a.findingsCreated + a.sessionsReportingUsage),
    )
    .slice(0, TELEMETRY_MAX_MODEL_ROWS);

  const reportsGenerated = Object.fromEntries(
    TELEMETRY_REPORT_FORMATS.map((f) => [f, { redacted: 0, unredacted: 0 }]),
  ) as Record<TelemetryReportFormat, TelemetryReportCounts>;
  const counters = hasTable(db, "telemetry_counters")
    ? (db
        .query("SELECT key, count FROM telemetry_counters WHERE day = ? AND key LIKE 'report.%'")
        .all(day) as Array<{ key: string; count: number }>)
    : [];
  for (const c of counters) {
    const [, format, mode] = c.key.split(".");
    if (!TELEMETRY_REPORT_FORMATS.includes(format as TelemetryReportFormat)) continue;
    if (mode !== "redacted" && mode !== "unredacted") continue;
    reportsGenerated[format as TelemetryReportFormat][mode] += Math.max(0, Math.trunc(c.count));
  }

  const probesRun = Object.fromEntries(TELEMETRY_PROBE_CLASSES.map((c) => [c, 0])) as Record<TelemetryProbeClass, number>;
  const probeCalls = db
    .query(
      `SELECT m.tool_input_json AS inputJson
       FROM session_messages m
       JOIN sessions s ON s.id = m.session_id
       JOIN engagements e ON e.id = s.engagement_id
       WHERE m.kind = 'tool_call'
         AND m.tool_name = 'riftor_probe'
         AND m.created_at >= ? AND m.created_at < ?
         AND ${REAL_ENGAGEMENT}`,
    )
    .all(from, to, SAMPLE_ENGAGEMENT_NAME) as Array<{ inputJson: string | null }>;
  for (const call of probeCalls) {
    if (!call.inputJson) continue;
    try {
      const parsed = JSON.parse(call.inputJson) as { vulnClass?: unknown };
      if (
        typeof parsed?.vulnClass === "string" &&
        TELEMETRY_PROBE_CLASSES.includes(parsed.vulnClass as TelemetryProbeClass)
      ) {
        probesRun[parsed.vulnClass as TelemetryProbeClass] += 1;
      }
    } catch {
      // ignore malformed tool_input_json
    }
  }

  return {
    schemaVersion: TELEMETRY_ROLLUP_SCHEMA_VERSION,
    kind: "rollup",
    installId,
    version,
    day,
    models,
    reportsGenerated,
    probesRun,
  };
}

export function isEmptyRollup(rollup: TelemetryRollup): boolean {
  return (
    rollup.models.length === 0 &&
    Object.values(rollup.reportsGenerated).every((c) => c.redacted === 0 && c.unredacted === 0) &&
    Object.values(rollup.probesRun).every((n) => n === 0)
  );
}
