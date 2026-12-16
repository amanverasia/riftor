/**
 * Anonymous usage telemetry contract (see issue #59).
 *
 * Every payload that leaves a control plane must pass the matching strict
 * validator below. Validators reject unknown keys so a careless addition can
 * never smuggle engagement data (targets, findings, paths, names) out.
 */

import { PROBE_CLASSES, type ProbeClass } from "./probeRules.ts";

export const TELEMETRY_SCHEMA_VERSION = 1 as const;
export const TELEMETRY_ROLLUP_SCHEMA_VERSION = 2 as const;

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
  /** The default. The collector can ask for a longer interval. */
  intervalSec: number;
  /** Whether `rollup` is the next one to be sent. Otherwise it's an example with yesterday's counts. */
  rollupPending: boolean;
  rollup: TelemetryRollup;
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
  return actual.length === keys.length && keys.every((k) => Object.hasOwn(value, k));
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

// ── Daily rollup (PR B + Rollup v2 of #59) ──────────────────────────────────
//
// Window rule (the ingest Worker relies on this): each rollup covers exactly one
// complete UTC day, `day`, and every count is bucketed by when the fact happened
// that day. Clients send each finished day at most once (with a capped backfill of
// missed days), so the Worker can sum rollups across installs and days without
// per-install dedupe — which matters because install ids rotate every 30 days.

/** Bump when the disclosure text changes so admins see the notice again. */
export const TELEMETRY_NOTICE_VERSION = 3;

export const TELEMETRY_MAX_MODEL_ROWS = 64;

export type TelemetryProvider = "omp" | "pi" | "acp";

export type TelemetryReportFormat = "markdown" | "hackerone" | "json" | "sarif" | "html" | "pdf";

export type TelemetryProbeClass = ProbeClass;

export const TELEMETRY_PROBE_CLASSES: readonly TelemetryProbeClass[] = PROBE_CLASSES;

export interface TelemetryModelRowV1 {
  provider: TelemetryProvider;
  /** Canonical model id from `normalizeTelemetryModel`, or "other" / "unreported". */
  model: string;
  /** Sessions created that day. */
  sessionsStarted: number;
  /** Sessions whose agent settled (reported done) that day. */
  sessionsSettled: number;
  /** Summed cost of sessions started that day, in USD, rounded to cents. */
  costUsd: number;
  /** Agent-created findings logged that day. */
  findingsCreated: number;
  /** Human review decisions made that day, by outcome. */
  reviewsApproved: number;
  reviewsRejected: number;
  reviewsNeedMoreEvidence: number;
}

export interface TelemetryModelRow extends TelemetryModelRowV1 {
  /** Distinct sessions that reported token usage for this model on this UTC day. */
  sessionsReportingUsage: number;
  /** Token deltas reported on this UTC day. */
  tokensInput: number;
  tokensOutput: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
}

export interface TelemetryReportCounts {
  redacted: number;
  unredacted: number;
}

export interface TelemetryRollupV1 {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  kind: "rollup";
  installId: string;
  version: string;
  /** The complete UTC day covered, YYYY-MM-DD. */
  day: string;
  models: TelemetryModelRowV1[];
  /** Report generations (previews and downloads) by format. */
  reportsGenerated: Record<TelemetryReportFormat, TelemetryReportCounts>;
}

export interface TelemetryRollup {
  schemaVersion: typeof TELEMETRY_ROLLUP_SCHEMA_VERSION;
  kind: "rollup";
  installId: string;
  version: string;
  /** The complete UTC day covered, YYYY-MM-DD. */
  day: string;
  models: TelemetryModelRow[];
  /** Report generations (previews and downloads) by format. */
  reportsGenerated: Record<TelemetryReportFormat, TelemetryReportCounts>;
  /** Injection-probe runs on this UTC day, by probe class. */
  probesRun: Record<TelemetryProbeClass, number>;
}

export type TelemetryRollupPayload = TelemetryRollupV1 | TelemetryRollup;

export const TELEMETRY_REPORT_FORMATS: readonly TelemetryReportFormat[] = [
  "markdown",
  "hackerone",
  "json",
  "sarif",
  "html",
  "pdf",
];
const PROVIDERS: readonly TelemetryProvider[] = ["omp", "pi", "acp"];

const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview)$/;
const V = "\\d{1,2}(?:\\.\\d{1,2})?";

/**
 * Model-id patterns. Every capture is digits or an enumerated word, so the output
 * is a closed set: free text (fine-tune names, org slugs, ARNs) can never pass
 * through. Anything that does not match exactly maps to "other".
 */
const MODEL_PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
  [/^claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:[-.](\d{1,2}))?$/, (m) => `claude-${m[1]}-${m[2]}${m[3] ? `.${m[3]}` : ""}`],
  [/^claude-(\d)(?:[-.](\d))?-(opus|sonnet|haiku)$/, (m) => `claude-${m[3]}-${m[1]}${m[2] ? `.${m[2]}` : ""}`],
  [new RegExp(`^gpt-(${V})(?:-(mini|nano|pro|astra|sol|luna|terra|codex|turbo))?$`), (m) => `gpt-${m[1]}${m[2] ? `-${m[2]}` : ""}`],
  [/^o(\d)(?:-(mini|pro))?$/, (m) => `o${m[1]}${m[2] ? `-${m[2]}` : ""}`],
  [new RegExp(`^gemini-(${V})-(pro|flash|flash-lite|ultra|neon|carbon|hydrogen)$`), (m) => `gemini-${m[1]}-${m[2]}`],
  [new RegExp(`^grok-(${V})(?:-(mini|fast|code))?$`), (m) => `grok-${m[1]}${m[2] ? `-${m[2]}` : ""}`],
  [/^deepseek-(v\d{1,2}(?:\.\d)?|r\d)(?:-(flash|pro))?$/, (m) => `deepseek-${m[1]}${m[2] ? `-${m[2]}` : ""}`],
  [/^kimi-k(\d(?:\.\d)?)(?:-(pro|thinking))?$/, (m) => `kimi-k${m[1]}${m[2] ? `-${m[2]}` : ""}`],
  [/^qwen(\d(?:\.\d)?)(?:-(coder|max|plus))?$/, (m) => `qwen${m[1]}${m[2] ? `-${m[2]}` : ""}`],
  [/^glm-(\d(?:\.\d)?)$/, (m) => `glm-${m[1]}`],
  [/^mistral-(large|medium|small)$/, (m) => `mistral-${m[1]}`],
];

/** Maps a raw model string to a canonical id from a closed set, "other", or "unreported". */
export function normalizeTelemetryModel(raw: string | null | undefined): string {
  if (typeof raw !== "string" || !raw.trim()) return "unreported";
  let s = raw.trim().toLowerCase();
  if (s === "unreported") return s; // The daily token table stores names that are already normalized.
  s = s.split(/[@:]/)[0] ?? "";
  s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(DATE_SUFFIX_RE, "");
  for (const [re, build] of MODEL_PATTERNS) {
    const m = s.match(re);
    if (m) return build(m);
  }
  return "other";
}

export function normalizeTelemetryProvider(raw: string): TelemetryProvider | null {
  return PROVIDERS.includes(raw as TelemetryProvider) ? (raw as TelemetryProvider) : null;
}

function isCount(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;
}

function isTokenCount(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000_000;
}

const MODEL_ROW_V1_KEYS = [
  "provider",
  "model",
  "sessionsStarted",
  "sessionsSettled",
  "costUsd",
  "findingsCreated",
  "reviewsApproved",
  "reviewsRejected",
  "reviewsNeedMoreEvidence",
] as const;
const MODEL_ROW_V2_KEYS = [
  ...MODEL_ROW_V1_KEYS,
  "sessionsReportingUsage",
  "tokensInput",
  "tokensOutput",
  "tokensCacheRead",
  "tokensCacheWrite",
] as const;
const ROLLUP_V1_KEYS = ["schemaVersion", "kind", "installId", "version", "day", "models", "reportsGenerated"] as const;
const ROLLUP_V2_KEYS = [...ROLLUP_V1_KEYS, "probesRun"] as const;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasValidModelBase(r: Record<string, unknown>): boolean {
  const model = r.model;
  return (
    PROVIDERS.includes(r.provider as TelemetryProvider) &&
    typeof model === "string" &&
    (model === "other" || model === "unreported" || normalizeTelemetryModel(model) === model) &&
    typeof r.costUsd === "number" &&
    Number.isFinite(r.costUsd) &&
    r.costUsd >= 0 &&
    r.costUsd <= 10_000_000 &&
    // Whole cents. Compared in dollars, because 0.29 * 100 is 28.999999999999996.
    Math.round(r.costUsd * 100) / 100 === r.costUsd &&
    isCount(r.sessionsStarted) &&
    isCount(r.sessionsSettled) &&
    isCount(r.findingsCreated) &&
    isCount(r.reviewsApproved) &&
    isCount(r.reviewsRejected) &&
    isCount(r.reviewsNeedMoreEvidence)
  );
}

function isValidModelRowV1(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, MODEL_ROW_V1_KEYS) && hasValidModelBase(value);
}

function isValidModelRowV2(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasExactKeys(value, MODEL_ROW_V2_KEYS) &&
    hasValidModelBase(value) &&
    isCount(value.sessionsReportingUsage) &&
    isTokenCount(value.tokensInput) &&
    isTokenCount(value.tokensOutput) &&
    isTokenCount(value.tokensCacheRead) &&
    isTokenCount(value.tokensCacheWrite)
  );
}

function hasValidRollupHeader(v: Record<string, unknown>, schemaVersion: number): boolean {
  return (
    v.schemaVersion === schemaVersion &&
    v.kind === "rollup" &&
    typeof v.installId === "string" &&
    TELEMETRY_INSTALL_ID_RE.test(v.installId) &&
    typeof v.version === "string" &&
    VERSION_RE.test(v.version) &&
    typeof v.day === "string" &&
    DAY_RE.test(v.day) &&
    !Number.isNaN(Date.parse(`${v.day}T00:00:00Z`))
  );
}

function hasUniqueModels(models: readonly TelemetryModelRowV1[]): boolean {
  const seen = new Set<string>();
  for (const row of models) {
    const key = `${row.provider}/${row.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function hasValidReportsGenerated(reports: unknown): boolean {
  if (!isPlainObject(reports) || !hasExactKeys(reports, TELEMETRY_REPORT_FORMATS)) return false;
  return TELEMETRY_REPORT_FORMATS.every((f) => {
    const c = reports[f];
    return isPlainObject(c) && hasExactKeys(c, ["redacted", "unredacted"]) && isCount(c.redacted) && isCount(c.unredacted);
  });
}

function hasValidProbesRun(probes: unknown): boolean {
  return (
    isPlainObject(probes) &&
    hasExactKeys(probes, TELEMETRY_PROBE_CLASSES) &&
    TELEMETRY_PROBE_CLASSES.every((c) => isCount(probes[c]))
  );
}

/** Strict allowlist validator for legacy v1 daily rollups (still sent by v1.6.0 installs). */
export function isValidTelemetryRollupV1(value: unknown): value is TelemetryRollupV1 {
  if (!isPlainObject(value) || !hasExactKeys(value, ROLLUP_V1_KEYS)) return false;
  if (!hasValidRollupHeader(value, TELEMETRY_SCHEMA_VERSION)) return false;
  if (!Array.isArray(value.models) || value.models.length > TELEMETRY_MAX_MODEL_ROWS || !value.models.every(isValidModelRowV1)) {
    return false;
  }
  return hasUniqueModels(value.models as TelemetryModelRowV1[]) && hasValidReportsGenerated(value.reportsGenerated);
}

/** Strict allowlist validator for Rollup v2. */
export function isValidTelemetryRollup(value: unknown): value is TelemetryRollup {
  if (!isPlainObject(value) || !hasExactKeys(value, ROLLUP_V2_KEYS)) return false;
  if (!hasValidRollupHeader(value, TELEMETRY_ROLLUP_SCHEMA_VERSION)) return false;
  if (!Array.isArray(value.models) || value.models.length > TELEMETRY_MAX_MODEL_ROWS || !value.models.every(isValidModelRowV2)) {
    return false;
  }
  return (
    hasUniqueModels(value.models as TelemetryModelRow[]) &&
    hasValidReportsGenerated(value.reportsGenerated) &&
    hasValidProbesRun(value.probesRun)
  );
}

/** Accepts either Rollup v1 or Rollup v2 (used by the ingest Worker). */
export function isValidTelemetryRollupPayload(value: unknown): value is TelemetryRollupPayload {
  return isValidTelemetryRollup(value) || isValidTelemetryRollupV1(value);
}
