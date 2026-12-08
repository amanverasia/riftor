import { isValidTelemetryHeartbeat, type TelemetryPreview } from "@riftor/contracts";
import type { RiftorStores } from "../db/stores.ts";
import { buildHeartbeat } from "./heartbeat.ts";
import { detectInstallMethod, isReleaseBuild, resolveTelemetryStatus } from "./settings.ts";

export const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_HEARTBEAT_DELAY_MS = 30 * 1000;
const SEND_TIMEOUT_MS = 5000;

type Env = Record<string, string | undefined>;

export interface TelemetrySenderOptions {
  dataDir: string;
  stores: Pick<RiftorStores, "listSessions" | "listMachines">;
  env?: Env;
  release?: boolean;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  firstDelayMs?: number;
}

/** Builds exactly what the next heartbeat would send, using the same code path as the sender. */
export function buildTelemetryPreview(opts: Pick<TelemetrySenderOptions, "dataDir" | "stores" | "env" | "release">): TelemetryPreview {
  const env = opts.env ?? process.env;
  const release = opts.release ?? isReleaseBuild(env);
  const { status, settings } = resolveTelemetryStatus({ dataDir: opts.dataDir, env, release });
  const heartbeat = buildHeartbeat(
    opts.stores,
    settings?.installId ?? "0".repeat(32),
    detectInstallMethod(release),
  );
  return { status, heartbeat, intervalSec: HEARTBEAT_INTERVAL_MS / 1000 };
}

/**
 * Sends a heartbeat every few minutes while the control plane runs. Status is
 * re-resolved on every tick, so toggling the setting takes effect without a restart.
 * Failures are swallowed: telemetry must never block or disturb operators.
 */
export class TelemetrySender {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly env: Env;
  private readonly release: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: TelemetrySenderOptions) {
    this.env = opts.env ?? process.env;
    this.release = opts.release ?? isReleaseBuild(this.env);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  start(): void {
    // Source checkouts and tests never schedule anything.
    if (!this.release || this.stopped) return;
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
      void this.tick().finally(() => this.schedule(this.opts.intervalMs ?? HEARTBEAT_INTERVAL_MS));
    }, delayMs);
    const t = this.timer as { unref?: () => void };
    t.unref?.();
  }

  /** Sends one heartbeat if telemetry is active. Returns true when a request was made. */
  async tick(): Promise<boolean> {
    try {
      const preview = buildTelemetryPreview({
        dataDir: this.opts.dataDir,
        stores: this.opts.stores,
        env: this.env,
        release: this.release,
      });
      if (!preview.status.active) return false;
      // Fail closed: never send anything the allowlist validator does not accept.
      if (!isValidTelemetryHeartbeat(preview.heartbeat)) return false;
      await this.fetchImpl(`${preview.status.endpoint}/v1/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(preview.heartbeat),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      return true;
    } catch {
      return false;
    }
  }
}
