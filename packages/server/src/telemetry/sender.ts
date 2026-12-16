import {
  isValidTelemetryHeartbeat,
  isValidTelemetryRollup,
  type TelemetryPreview,
  type TelemetryRollup,
  type Loose,
} from "@riftor/contracts";
import type { RiftorStores } from "../db/stores.ts";
import { buildHeartbeat } from "./heartbeat.ts";
import {
  addDays,
  buildRollup,
  getTelemetryState,
  isEmptyRollup,
  pendingRollupDays,
  setTelemetryState,
  utcDay,
} from "./rollup.ts";
import {
  detectInstallMethod,
  isReleaseBuild,
  resolveTelemetryStatus,
  telemetryEnvOptOut,
  type TelemetrySettingsFile,
} from "./settings.ts";

export const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;
/** Upper bound on a server-requested heartbeat interval. */
export const MAX_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FIRST_HEARTBEAT_DELAY_MS = 30 * 1000;
const SEND_TIMEOUT_MS = 5000;
/** Failed rollup sends are retried at most this often. */
export const ROLLUP_RETRY_MS = 60 * 60 * 1000;

const STATE_LAST_SENT_DAY = "rollup.lastSentDay";
const STATE_LAST_ATTEMPT_AT = "rollup.lastAttemptAt";
/**
 * OFF while an environment variable or an unreadable settings file stops everything. Afterwards,
 * the UTC day on which that ended. The saved setting has its own date in telemetry.json.
 */
const STATE_FORCED_OFF = "rollup.forcedOff";
const OFF = "off";

type Env = Record<string, string | undefined>;

export type TelemetryStores = Pick<RiftorStores, "listSessions" | "listMachines" | "db">;

export interface TelemetrySenderOptions {
  dataDir: string;
  stores: TelemetryStores;
  env?: Env;
  release?: boolean;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  firstDelayMs?: number;
  now?: () => Date;
}

const PLACEHOLDER_INSTALL_ID = "0".repeat(32);

/**
 * The last UTC day on which usage data was off, even if only for a part of it. Summaries
 * for that day and for earlier ones are never sent.
 */
function offThrough(db: TelemetryStores["db"], settings: TelemetrySettingsFile, now: Date): string {
  const forced = getTelemetryState(db, STATE_FORCED_OFF) ?? "";
  const days = [settings.rollupsAfter ?? "", forced === OFF ? utcDay(now) : forced];
  return days.sort().at(-1)!;
}

/**
 * Shows the next summary in the queue, or yesterday's counts as an example if there is none.
 * Reads only: it sends nothing and leaves the queue and the settings alone.
 */
export function buildTelemetryPreview(
  opts: Loose<Pick<TelemetrySenderOptions, "dataDir" | "stores" | "env" | "release" | "now">>,
): TelemetryPreview {
  const env = opts.env ?? process.env;
  const release = opts.release ?? isReleaseBuild(env);
  const now = opts.now?.() ?? new Date();
  const { db } = opts.stores;
  const { status, settings } = resolveTelemetryStatus({ dataDir: opts.dataDir, env, release, now, readOnly: true });
  const installId = settings?.installId ?? PLACEHOLDER_INSTALL_ID;

  let queued: TelemetryRollup | undefined;
  if (status.active && settings) {
    const lastOff = offThrough(db, settings, now);
    for (const day of pendingRollupDays(getTelemetryState(db, STATE_LAST_SENT_DAY), now)) {
      if (day <= lastOff) continue;
      const rollup = buildRollup(db, installId, day);
      if (isEmptyRollup(rollup)) continue;
      queued = rollup;
      break;
    }
  }
  return {
    status,
    heartbeat: buildHeartbeat(opts.stores, installId, detectInstallMethod(release)),
    intervalSec: HEARTBEAT_INTERVAL_MS / 1000,
    rollupPending: queued !== undefined,
    rollup: queued ?? buildRollup(db, installId, addDays(utcDay(now), -1)),
  };
}

/**
 * Sends a heartbeat every few minutes and each finished UTC day's rollup once,
 * except for days on which usage data was off.
 * Status is re-resolved before every request, so an opt-out takes effect at once,
 * even mid-backfill. The sender only ever reads telemetry.json; its bookkeeping
 * lives in SQLite so it can never overwrite an admin's choice.
 * Failures are swallowed: telemetry must never block or disturb operators.
 */
export class TelemetrySender {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly env: Env;
  private readonly release: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  /** Interval requested by the ingest server; it can only slow heartbeats down. */
  private serverIntervalMs = 0;
  constructor(private readonly opts: TelemetrySenderOptions) {
    this.env = opts.env ?? process.env;
    this.release = opts.release ?? isReleaseBuild(this.env);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  start(): void {
    if (this.stopped) return;
    // Note this right away, and from source as well: the server could stop before the first tick,
    // and the next start may be a release without the variable.
    if (telemetryEnvOptOut(this.env)) {
      try {
        this.noteForcedOff(true);
      } catch {
        // Telemetry must never stop the server from starting.
      }
    }
    // Source checkouts and tests never schedule anything.
    if (!this.release) return;
    this.schedule(this.opts.firstDelayMs ?? FIRST_HEARTBEAT_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(this.nextIntervalMs()));
    }, delayMs);
    const t = this.timer as { unref?: () => void };
    t.unref?.();
  }

  /** The base interval, stretched (never shortened) by what the server asked for. */
  nextIntervalMs(): number {
    return Math.max(this.opts.intervalMs ?? HEARTBEAT_INTERVAL_MS, this.serverIntervalMs);
  }

  private noteForcedOff(off: boolean): void {
    const { db } = this.opts.stores;
    const wasOff = getTelemetryState(db, STATE_FORCED_OFF) === OFF;
    if (off && !wasOff) setTelemetryState(db, STATE_FORCED_OFF, OFF);
    if (!off && wasOff) setTelemetryState(db, STATE_FORCED_OFF, utcDay(this.now()));
  }

  private currentStatus() {
    const current = resolveTelemetryStatus({ dataDir: this.opts.dataDir, env: this.env, release: this.release, now: this.now() });
    const { active, reason } = current.status;
    if (active) this.noteForcedOff(false);
    else if (reason === "disabled_by_env" || reason === "settings_unreadable") this.noteForcedOff(true);
    return current;
  }

  private async post(path: string, endpoint: string, body: unknown): Promise<Response> {
    return this.fetchImpl(`${endpoint}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  }

  /** One scheduler tick: heartbeat, then any finished days. Returns true if the heartbeat was sent. */
  async tick(): Promise<boolean> {
    const sent = await this.sendHeartbeat();
    await this.sendPendingRollups();
    return sent;
  }

  async sendHeartbeat(): Promise<boolean> {
    try {
      const { status, settings } = this.currentStatus();
      if (!status.active || !settings) return false;
      const heartbeat = buildHeartbeat(this.opts.stores, settings.installId, detectInstallMethod(this.release));
      // Fail closed: never send anything the allowlist validator does not accept.
      if (!isValidTelemetryHeartbeat(heartbeat)) return false;
      const res = await this.post("/v1/heartbeat", status.endpoint, heartbeat);
      await this.applyServerInterval(res);
      return true;
    } catch {
      return false;
    }
  }

  /** Reads `{ intervalSec }` from a heartbeat reply. Bad or missing values are ignored. */
  private async applyServerInterval(res: Response): Promise<void> {
    if (!res.ok) return;
    try {
      const body = (await res.json()) as { intervalSec?: unknown };
      const sec = body?.intervalSec;
      if (typeof sec !== "number" || !Number.isFinite(sec)) return;
      this.serverIntervalMs = Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.max(0, sec * 1000));
    } catch {
      // not JSON (older or misconfigured server): keep the current interval
    }
  }

  /** Sends each complete UTC day not yet sent (capped backfill). Returns how many were sent. */
  async sendPendingRollups(): Promise<number> {
    const db = this.opts.stores.db;
    let sent = 0;
    try {
      if (!this.currentStatus().status.active) return 0;
      const now = this.now();
      const lastAttempt = getTelemetryState(db, STATE_LAST_ATTEMPT_AT);
      if (lastAttempt && now.getTime() - Date.parse(lastAttempt) < ROLLUP_RETRY_MS) return 0;
      const days = pendingRollupDays(getTelemetryState(db, STATE_LAST_SENT_DAY), now);
      if (days.length === 0) return 0;
      setTelemetryState(db, STATE_LAST_ATTEMPT_AT, now.toISOString());

      for (const day of days) {
        const { status, settings } = this.currentStatus();
        if (!status.active || !settings) break;
        if (day <= offThrough(db, settings, now)) continue;
        const rollup = buildRollup(db, settings.installId, day);
        if (isEmptyRollup(rollup)) {
          setTelemetryState(db, STATE_LAST_SENT_DAY, day);
          continue;
        }
        if (!isValidTelemetryRollup(rollup)) break;
        if (!(await this.post("/v1/rollup", status.endpoint, rollup)).ok) break;
        setTelemetryState(db, STATE_LAST_SENT_DAY, day);
        sent++;
      }
    } catch {
      // swallow: retried after ROLLUP_RETRY_MS
    }
    return sent;
  }
}
