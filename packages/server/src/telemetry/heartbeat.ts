import { arch as osArch, platform as osPlatform } from "node:os";
import {
  TELEMETRY_SCHEMA_VERSION,
  bucketTelemetryCount,
  normalizeTelemetryArch,
  normalizeTelemetryOs,
  type SessionStatus,
  type TelemetryHeartbeat,
  type TelemetryInstallMethod,
} from "@riftor/contracts";
import serverPkg from "../../package.json";
import type { RiftorStores } from "../db/stores.ts";

export const RIFTOR_VERSION: string = serverPkg.version;

const RUNNING_STATUSES: ReadonlySet<SessionStatus> = new Set(["starting", "idle", "working", "blocked"]);

/**
 * Builds the heartbeat from counts only. Nothing from engagements, findings,
 * evidence, machine names or paths is read into the payload.
 */
export function buildHeartbeat(
  stores: Pick<RiftorStores, "listSessions" | "listMachines">,
  installId: string,
  installMethod: TelemetryInstallMethod,
  env: { platform?: string; arch?: string; version?: string } = {},
): TelemetryHeartbeat {
  const sessionsRunning = stores.listSessions().filter((s) => RUNNING_STATUSES.has(s.status)).length;
  const nodesOnline = stores
    .listMachines()
    .filter((m) => m.kind !== "local" && m.status === "online").length;
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    kind: "heartbeat",
    installId,
    version: env.version ?? RIFTOR_VERSION,
    os: normalizeTelemetryOs(env.platform ?? osPlatform()),
    arch: normalizeTelemetryArch(env.arch ?? osArch()),
    installMethod,
    sessionsRunning: bucketTelemetryCount(sessionsRunning),
    nodesOnline: bucketTelemetryCount(nodesOnline),
  };
}
