import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  TELEMETRY_INSTALL_ID_RE,
  TELEMETRY_NOTICE_VERSION,
  type TelemetryInstallMethod,
  type TelemetryStatus,
  type Loose,
} from "@riftor/contracts";
import { utcDay } from "./rollup.ts";

/** Install ids are replaced after this long so installs can be counted but not followed for long. */
export const INSTALL_ID_ROTATION_MS = 30 * 24 * 60 * 60 * 1000;

export interface TelemetrySettingsFile {
  enabled: boolean;
  installId: string;
  installIdCreatedAt: string;
  /** The UTC day usage data was last turned back on. No summary is sent for it or for earlier days. */
  rollupsAfter?: string;
  noticeAcknowledgedAt?: string;
  /** Which disclosure text the admin acknowledged; see TELEMETRY_NOTICE_VERSION. */
  noticeAcknowledgedVersion?: number;
}

export type LoadedTelemetrySettings =
  | { ok: true; settings: TelemetrySettingsFile }
  | { ok: false };

type Env = Record<string, string | undefined>;

export function telemetrySettingsPath(dataDir: string): string {
  return join(dataDir, "telemetry.json");
}

function newInstallId(): string {
  return randomBytes(16).toString("hex");
}

function writeSettings(dataDir: string, settings: TelemetrySettingsFile): void {
  mkdirSync(dataDir, { recursive: true });
  const path = telemetrySettingsPath(dataDir);
  writeFileSync(path, JSON.stringify(settings, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

/**
 * Loads ~/.riftor/telemetry.json, creating it (enabled, opt-out) on first run and
 * rotating the install id when it is older than 30 days.
 *
 * Fails closed: an unreadable or malformed file is reported as `{ ok: false }` and
 * treated as disabled, so a corrupted file can never silently undo an opt-out.
 */
export function loadTelemetrySettings(
  dataDir: string,
  now: Date = new Date(),
  opts: { readOnly?: boolean | undefined } = {},
): LoadedTelemetrySettings {
  const path = telemetrySettingsPath(dataDir);
  if (!existsSync(path)) {
    const created: TelemetrySettingsFile = {
      enabled: true,
      installId: opts.readOnly ? "0".repeat(32) : newInstallId(),
      installIdCreatedAt: now.toISOString(),
    };
    if (opts.readOnly) return { ok: true, settings: created };
    try {
      writeSettings(dataDir, created);
    } catch {
      return { ok: false };
    }
    return { ok: true, settings: created };
  }

  let parsed: Partial<TelemetrySettingsFile>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<TelemetrySettingsFile>;
  } catch {
    return { ok: false };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.enabled !== "boolean" ||
    typeof parsed.installId !== "string" ||
    !TELEMETRY_INSTALL_ID_RE.test(parsed.installId) ||
    typeof parsed.installIdCreatedAt !== "string" ||
    Number.isNaN(Date.parse(parsed.installIdCreatedAt)) ||
    (parsed.rollupsAfter !== undefined &&
      (typeof parsed.rollupsAfter !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.rollupsAfter)))
  ) {
    return { ok: false };
  }

  const settings: TelemetrySettingsFile = {
    enabled: parsed.enabled,
    installId: parsed.installId,
    installIdCreatedAt: parsed.installIdCreatedAt,
    ...(parsed.rollupsAfter !== undefined ? { rollupsAfter: parsed.rollupsAfter } : {}),
    ...(typeof parsed.noticeAcknowledgedAt === "string" ? { noticeAcknowledgedAt: parsed.noticeAcknowledgedAt } : {}),
    ...(typeof parsed.noticeAcknowledgedVersion === "number" && Number.isInteger(parsed.noticeAcknowledgedVersion)
      ? { noticeAcknowledgedVersion: parsed.noticeAcknowledgedVersion }
      : {}),
  };

  if (now.getTime() - Date.parse(settings.installIdCreatedAt) >= INSTALL_ID_ROTATION_MS) {
    settings.installId = newInstallId();
    settings.installIdCreatedAt = now.toISOString();
    if (!opts.readOnly) {
      try {
        writeSettings(dataDir, settings);
      } catch {
        // keep using the rotated id in memory
      }
    }
  }
  return { ok: true, settings };
}

/**
 * Applies an admin's change. A malformed file is replaced with a fresh one carrying
 * the requested state (defaulting to disabled, so a repair never turns sending on implicitly).
 */
export function updateTelemetrySettings(
  dataDir: string,
  patch: { enabled?: boolean; acknowledgeNotice?: boolean },
  now: Date = new Date(),
): TelemetrySettingsFile {
  const loaded = loadTelemetrySettings(dataDir, now);
  const base: TelemetrySettingsFile = loaded.ok
    ? loaded.settings
    : { enabled: false, installId: newInstallId(), installIdCreatedAt: now.toISOString() };
  const next: TelemetrySettingsFile = { ...base };
  // Saved here and not by the sender, because the CLI can change this while no server runs.
  // The counters only know whole days, so the rest of today can't be told apart either.
  if (patch.enabled === true && !base.enabled) next.rollupsAfter = utcDay(now);
  if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
  if (patch.acknowledgeNotice === true) {
    next.noticeAcknowledgedAt = now.toISOString();
    next.noticeAcknowledgedVersion = TELEMETRY_NOTICE_VERSION;
  }
  writeSettings(dataDir, next);
  return next;
}

/** Returns the environment variable that forces telemetry off, if any. */
export function telemetryEnvOptOut(env: Env): "DO_NOT_TRACK" | "RIFTOR_TELEMETRY" | undefined {
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt && dnt !== "0" && dnt !== "false") return "DO_NOT_TRACK";
  const rt = env.RIFTOR_TELEMETRY?.trim().toLowerCase();
  if (rt === "0" || rt === "false" || rt === "off" || rt === "no") return "RIFTOR_TELEMETRY";
  return undefined;
}

/**
 * True when running as a `bun build --compile` release binary. Bun serves the
 * entrypoint of a compiled executable from its embedded `$bunfs` filesystem.
 * `RIFTOR_TELEMETRY_DEV=1` lets maintainers exercise sending from source.
 */
export function isReleaseBuild(env: Env = process.env, main: string = Bun.main): boolean {
  if (env.RIFTOR_TELEMETRY_DEV === "1") return true;
  return main.startsWith("/$bunfs/") || main.includes("~BUN");
}

/** Maps the executable location to a coarse enum. The path itself never leaves this function. */
export function detectInstallMethod(release: boolean, execPath: string = process.execPath): TelemetryInstallMethod {
  if (!release) return "source";
  if (/[/\\](Cellar|homebrew|linuxbrew)[/\\]/i.test(execPath)) return "homebrew";
  return "binary";
}

export function resolveTelemetryEndpoint(env: Env): string {
  const raw = env.RIFTOR_TELEMETRY_URL?.trim();
  if (!raw) return DEFAULT_TELEMETRY_ENDPOINT;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) {
      return url.origin;
    }
  } catch {
    // fall through
  }
  return DEFAULT_TELEMETRY_ENDPOINT;
}

export function resolveTelemetryStatus(opts: Loose<{
  dataDir: string;
  env?: Env;
  release?: boolean;
  now?: Date;
  readOnly?: boolean;
}>): { status: TelemetryStatus; settings?: TelemetrySettingsFile } {
  const env = opts.env ?? process.env;
  const release = opts.release ?? isReleaseBuild(env);
  const endpoint = resolveTelemetryEndpoint(env);
  const loaded = loadTelemetrySettings(opts.dataDir, opts.now, { readOnly: opts.readOnly });

  if (!loaded.ok) {
    return {
      status: { enabled: false, active: false, reason: "settings_unreadable", endpoint, noticeAcknowledged: false },
    };
  }
  const { settings } = loaded;
  const base = {
    enabled: settings.enabled,
    endpoint,
    noticeAcknowledged: (settings.noticeAcknowledgedVersion ?? 0) >= TELEMETRY_NOTICE_VERSION,
  };
  const envVar = telemetryEnvOptOut(env);
  if (envVar) return { status: { ...base, active: false, reason: "disabled_by_env", envVar }, settings };
  if (!settings.enabled) return { status: { ...base, active: false, reason: "disabled_by_setting" }, settings };
  if (!release) return { status: { ...base, active: false, reason: "not_release_build" }, settings };
  return { status: { ...base, active: true, reason: "enabled" }, settings };
}
