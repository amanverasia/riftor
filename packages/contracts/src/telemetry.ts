/**
 * Anonymous usage telemetry contract (see issue #59).
 *
 * Every payload that leaves a control plane must pass the matching strict
 * validator below. Validators reject unknown keys so a careless addition can
 * never smuggle engagement data (targets, findings, paths, names) out.
 */

export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export const DEFAULT_TELEMETRY_ENDPOINT = "https://telemetry.riftor.dev";

export type TelemetryOs = "darwin" | "linux" | "windows" | "other";
export type TelemetryArch = "x64" | "arm64" | "other";
export type TelemetryInstallMethod = "homebrew" | "binary" | "source";
export type TelemetryCountBucket = "0" | "1" | "2-5" | "6-20" | "21+";

export interface TelemetryHeartbeat {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  kind: "heartbeat";
  /** Random 128-bit hex id, rotated every 30 days. Not derived from anything on the machine. */
  installId: string;
  version: string;
  os: TelemetryOs;
  arch: TelemetryArch;
  installMethod: TelemetryInstallMethod;
  sessionsRunning: TelemetryCountBucket;
  nodesOnline: TelemetryCountBucket;
}

export type TelemetryStatusReason =
  | "enabled"
  | "disabled_by_setting"
  | "disabled_by_env"
  | "not_release_build"
  | "settings_unreadable";

export interface TelemetryStatus {
  /** Saved preference from ~/.riftor/telemetry.json (false if the file is unreadable). */
  enabled: boolean;
  /** Whether this control plane is actually sending right now. */
  active: boolean;
  reason: TelemetryStatusReason;
  /** Environment variable forcing telemetry off, when reason is "disabled_by_env". */
  envVar?: "DO_NOT_TRACK" | "RIFTOR_TELEMETRY";
  endpoint: string;
  noticeAcknowledged: boolean;
}

export interface TelemetryPreview {
  status: TelemetryStatus;
  heartbeat: TelemetryHeartbeat;
  intervalSec: number;
}

const OS_VALUES: readonly TelemetryOs[] = ["darwin", "linux", "windows", "other"];
const ARCH_VALUES: readonly TelemetryArch[] = ["x64", "arm64", "other"];
const INSTALL_METHODS: readonly TelemetryInstallMethod[] = ["homebrew", "binary", "source"];
const COUNT_BUCKETS: readonly TelemetryCountBucket[] = ["0", "1", "2-5", "6-20", "21+"];

const HEARTBEAT_KEYS = [
  "schemaVersion",
  "kind",
  "installId",
  "version",
  "os",
  "arch",
  "installMethod",
  "sessionsRunning",
  "nodesOnline",
] as const;

export const TELEMETRY_INSTALL_ID_RE = /^[0-9a-f]{32}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,32})?$/;

export function bucketTelemetryCount(n: number): TelemetryCountBucket {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n === 1) return "1";
  if (n <= 5) return "2-5";
  if (n <= 20) return "6-20";
  return "21+";
}

export function normalizeTelemetryOs(platform: string): TelemetryOs {
  if (platform === "darwin" || platform === "linux") return platform;
  if (platform === "win32") return "windows";
  return "other";
}

export function normalizeTelemetryArch(arch: string): TelemetryArch {
  return arch === "x64" || arch === "arm64" ? arch : "other";
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(value, k));
}

/** Strict allowlist validator: exact key set, enum values, bounded strings. */
export function isValidTelemetryHeartbeat(value: unknown): value is TelemetryHeartbeat {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!hasExactKeys(v, HEARTBEAT_KEYS)) return false;
  return (
    v.schemaVersion === TELEMETRY_SCHEMA_VERSION &&
    v.kind === "heartbeat" &&
    typeof v.installId === "string" &&
    TELEMETRY_INSTALL_ID_RE.test(v.installId) &&
    typeof v.version === "string" &&
    VERSION_RE.test(v.version) &&
    OS_VALUES.includes(v.os as TelemetryOs) &&
    ARCH_VALUES.includes(v.arch as TelemetryArch) &&
    INSTALL_METHODS.includes(v.installMethod as TelemetryInstallMethod) &&
    COUNT_BUCKETS.includes(v.sessionsRunning as TelemetryCountBucket) &&
    COUNT_BUCKETS.includes(v.nodesOnline as TelemetryCountBucket)
  );
}
