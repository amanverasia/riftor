import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { TelemetryPreview, TelemetryStatus } from "@riftor/contracts";
import {
  RiftorStores,
  buildTelemetryPreview,
  migrateSchema,
  resolveTelemetryStatus,
  telemetrySettingsPath,
  updateTelemetrySettings,
} from "@riftor/server";
import { assertKnownFlags, flagBool, parseDataDir } from "./args.ts";

export const TELEMETRY_USAGE = "riftor telemetry [status | on | off | preview] [--data-dir <dir>] [--json]";

export function resolveTelemetryDataDir(
  flags: Record<string, string | boolean>,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return resolve(parseDataDir(flags["data-dir"]) ?? (env.RIFTOR_DATA_DIR || join(home, ".riftor")));
}

export function describeTelemetryStatus(status: TelemetryStatus): string {
  switch (status.reason) {
    case "enabled":
      return "on (sending anonymous usage counts)";
    case "disabled_by_setting":
      return "off (turned off in settings)";
    case "disabled_by_env":
      return `off (forced off by ${status.envVar ?? "environment variable"})`;
    case "not_release_build":
      return status.enabled ? "on in settings, not sending (running from source)" : "off (turned off in settings)";
    case "settings_unreadable":
      return "off (telemetry.json could not be read)";
  }
}

export function formatTelemetryStatus(status: TelemetryStatus, settingsPath: string): string {
  const lines = [
    `Usage data:    ${describeTelemetryStatus(status)}`,
    `Saved setting: ${status.enabled ? "on" : "off"}`,
    `Endpoint:      ${status.endpoint}`,
    `Settings file: ${settingsPath}`,
  ];
  if (status.reason === "disabled_by_env" && status.envVar) {
    lines.push(`Override:      unset ${status.envVar} to allow sending`);
  }
  return lines.join("\n");
}

/**
 * Builds the next heartbeat and daily rollup locally without starting
 * the server or mutating `~/.riftor/telemetry.json` / `riftor.db`.
 */
export function buildLocalTelemetryPreview(opts: {
  dataDir: string;
  env?: Record<string, string | undefined>;
  release?: boolean | undefined;
  now?: () => Date;
}): TelemetryPreview {
  const dbPath = join(opts.dataDir, "riftor.db");
  const hasDb = existsSync(dbPath);
  const db = hasDb ? new Database(dbPath, { readonly: true }) : new Database(":memory:");
  try {
    if (!hasDb) migrateSchema(db);
    const stores = new RiftorStores(db, opts.dataDir);
    return buildTelemetryPreview({
      dataDir: opts.dataDir,
      stores,
      env: opts.env,
      release: opts.release,
      now: opts.now,
    });
  } finally {
    db.close();
  }
}

export function formatTelemetryPreview(preview: TelemetryPreview): string {
  const mins = Math.round(preview.intervalSec / 60);
  return [
    `Status:   ${describeTelemetryStatus(preview.status)}`,
    `Endpoint: ${preview.status.endpoint}`,
    "",
    `Heartbeat (every ${mins} min, or less often if the collector asks for it):`,
    JSON.stringify(preview.heartbeat, null, 2),
    "",
    preview.rollupPending
      ? `Next daily rollup in the queue (${preview.rollup.day} UTC):`
      : `Example of a daily rollup (${preview.rollup.day} UTC). None is in the queue:`,
    JSON.stringify(preview.rollup, null, 2),
  ].join("\n");
}

export interface TelemetryCommandDeps {
  env?: Record<string, string | undefined>;
  home?: string;
  release?: boolean | undefined;
  now?: () => Date;
  fetchPreview?: () => Promise<TelemetryPreview>;
  log?: (line: string) => void;
}

const TELEMETRY_SUBCOMMANDS = new Set(["status", "on", "off", "preview"]);

export async function runTelemetryCommand(
  args: string[],
  flags: Record<string, string | boolean>,
  connFlags: readonly string[],
  deps: TelemetryCommandDeps = {},
): Promise<void> {
  const sub = args[0] || "status";
  if (args.length > 1 || !TELEMETRY_SUBCOMMANDS.has(sub)) {
    throw new Error(`Unknown telemetry subcommand: ${args.join(" ")}\nUsage: ${TELEMETRY_USAGE}`);
  }

  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(line));
  const dataDir = resolveTelemetryDataDir(flags, env, deps.home);
  const settingsPath = telemetrySettingsPath(dataDir);

  if (sub === "status") {
    assertKnownFlags(flags, ["data-dir", "json"], TELEMETRY_USAGE);
    const { status } = resolveTelemetryStatus({
      dataDir,
      env,
      release: deps.release,
      now: now(),
      readOnly: true,
    });
    if (flagBool(flags, "json")) {
      log(JSON.stringify({ status, settingsPath }, null, 2));
    } else {
      log(formatTelemetryStatus(status, settingsPath));
    }
    return;
  }

  if (sub === "on" || sub === "off") {
    assertKnownFlags(flags, ["data-dir", "json"], TELEMETRY_USAGE);
    updateTelemetrySettings(dataDir, { enabled: sub === "on", acknowledgeNotice: true }, now());
    const { status } = resolveTelemetryStatus({
      dataDir,
      env,
      release: deps.release,
      now: now(),
      readOnly: true,
    });
    if (flagBool(flags, "json")) {
      log(JSON.stringify({ status, settingsPath }, null, 2));
    } else {
      const header = sub === "on" ? "Telemetry turned on." : "Telemetry turned off.";
      log(`${header}\n${formatTelemetryStatus(status, settingsPath)}`);
    }
    return;
  }

  assertKnownFlags(flags, [...connFlags, "json"], TELEMETRY_USAGE);
  const useRemote =
    flags.url !== undefined || flags.host !== undefined || flags.port !== undefined || flags.token !== undefined;
  const preview = useRemote
    ? await (deps.fetchPreview
        ? deps.fetchPreview()
        : Promise.reject(new Error("Remote telemetry preview requires fetchPreview")))
    : buildLocalTelemetryPreview({ dataDir, env, release: deps.release, now });

  if (flagBool(flags, "json")) {
    log(JSON.stringify(preview, null, 2));
  } else {
    log(formatTelemetryPreview(preview));
  }
}
