import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BindMode } from "@riftor/contracts";

export interface RiftorSecrets {
  caidoUrl?: string;
  caidoToken?: string;
  shodanApiKey?: string;
  githubToken?: string;
  webhookUrl?: string;
  webhookEvents?: string[];
}

export interface RiftorConfig {
  dataDir: string;
  dbPath: string;
  host: string;
  port: number;
  bindMode: BindMode;
  authToken: string;
  extensionBundlePath: string;
  webDistPath: string;
}

interface PersistedConfigFile {
  authToken: string;
}

function ensurePrivateFile(path: string, content: string) {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function loadConfig(
  overrides: Partial<{
    dataDir: string;
    host: string;
    port: number;
    authToken: string;
    dbPath: string;
    tailscale: boolean;
    bindMode: BindMode;
  }> = {},
): RiftorConfig {
  const dataDir = resolve(overrides.dataDir || process.env.RIFTOR_DATA_DIR || join(homedir(), ".riftor"));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const configPath = join(dataDir, "config.json");
  let token = overrides.authToken || process.env.RIFTOR_AUTH_TOKEN || "";

  if (!token) {
    if (existsSync(configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<PersistedConfigFile>;
        if (parsed.authToken) token = parsed.authToken;
      } catch {
        // regenerate below
      }
    }
    if (!token) {
      token = randomBytes(32).toString("hex");
      ensurePrivateFile(configPath, JSON.stringify({ authToken: token }, null, 2));
    }
  }

  const repoRoot = resolve(import.meta.dir, "../../..");
  const execDir = dirname(process.execPath);
  const repoExtensionPath = join(repoRoot, "packages/extension/dist/riftor-extension.mjs");
  const repoWebDistPath = join(repoRoot, "packages/web/dist");
  const bundledExtensionPath = join(execDir, "riftor-extension.mjs");
  const bundledWebDistPath = join(execDir, "web-dist");

  const extensionBundlePath = resolve(
    process.env.RIFTOR_EXTENSION_PATH ||
      (existsSync(repoExtensionPath) || !existsSync(bundledExtensionPath)
        ? repoExtensionPath
        : bundledExtensionPath),
  );
  const webDistPath = resolve(
    process.env.RIFTOR_WEB_DIST ||
      (existsSync(repoWebDistPath) || !existsSync(bundledWebDistPath)
        ? repoWebDistPath
        : bundledWebDistPath),
  );

  const envTailscale = process.env.RIFTOR_TAILSCALE === "1" || process.env.RIFTOR_TAILSCALE === "true";
  const wantTailscale = Boolean(overrides.tailscale || envTailscale || overrides.bindMode === "tailscale");
  const rawHost = overrides.host || process.env.RIFTOR_HOST || (wantTailscale ? "0.0.0.0" : "127.0.0.1");
  const bindMode: BindMode =
    overrides.bindMode ??
    (wantTailscale
      ? "tailscale"
      : rawHost === "127.0.0.1" || rawHost === "localhost" || rawHost === "::1"
        ? "loopback"
        : "all");

  return {
    dataDir,
    dbPath: overrides.dbPath || process.env.RIFTOR_DB_PATH || join(dataDir, "riftor.db"),
    host: rawHost,
    port: overrides.port ?? Number(process.env.RIFTOR_PORT || 4777),
    bindMode,
    authToken: token,
    extensionBundlePath,
    webDistPath,
  };
}

export function loadSecrets(dataDir: string): RiftorSecrets {
  const path = join(dataDir, "secrets.json");
  let fromFile: RiftorSecrets = {};
  if (existsSync(path)) {
    try {
      fromFile = JSON.parse(readFileSync(path, "utf8")) as RiftorSecrets;
    } catch {
      fromFile = {};
    }
  }
  return {
    caidoUrl: process.env.CAIDO_URL || fromFile.caidoUrl || "http://127.0.0.1:8080",
    caidoToken: process.env.CAIDO_TOKEN || fromFile.caidoToken,
    shodanApiKey: process.env.SHODAN_API_KEY || fromFile.shodanApiKey,
    githubToken: process.env.GITHUB_TOKEN || process.env.GITHUB_PAT || fromFile.githubToken,
    webhookUrl: process.env.RIFTOR_WEBHOOK_URL || fromFile.webhookUrl,
    webhookEvents: fromFile.webhookEvents,
  };
}

export function saveSecrets(dataDir: string, update: Partial<RiftorSecrets>): RiftorSecrets {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "secrets.json");
  let existing: RiftorSecrets = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8")) as RiftorSecrets;
    } catch {
      existing = {};
    }
  }
  const merged: RiftorSecrets = {
    ...existing,
    ...Object.fromEntries(
      Object.entries(update).filter(([, v]) => v !== undefined),
    ),
  };
  if (update.webhookUrl === "") {
    delete merged.webhookUrl;
  }
  ensurePrivateFile(path, JSON.stringify(merged, null, 2));
  return merged;
}
