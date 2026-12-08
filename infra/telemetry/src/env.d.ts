// Minimal Cloudflare Workers / D1 types, so this package typechecks in CI
// without installing @cloudflare/workers-types.

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes?: number; [key: string]: unknown };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  /** Runs statements in one transaction; any failure rolls back the whole batch. */
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface Env {
  DB: D1Database;
  /** Bearer token for GET /v1/stats. Set with `wrangler secret put STATS_TOKEN`. */
  STATS_TOKEN?: string;
  /** Seconds between client heartbeats (min 900, max 86400). Raise to stay under the free tier. */
  HEARTBEAT_INTERVAL_SEC?: string;
  /** "1" acknowledges all ingest without writing to D1 and tells clients to back off to daily. */
  INGEST_PAUSED?: string;
  /** Max D1 rows this Worker writes per UTC day (default 20000, i.e. 20% of the free account limit). */
  WRITE_BUDGET_PER_DAY?: string;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}
