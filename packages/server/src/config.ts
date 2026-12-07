import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BindMode } from "@riftor/contracts";

export interface EngagementWebhookOverride {
  url?: string;
  events?: string[];
  cooldownSec?: number;
}

export interface RiftorSecrets {
  caidoUrl?: string;
  caidoToken?: string;
  /** Burp Suite MCP server (PortSwigger extension), e.g. http://127.0.0.1:9876 */
  burpMcpUrl?: string;
  burpMcpToken?: string;
  shodanApiKey?: string;
  githubToken?: string;
  webhookUrl?: string;
  webhookEvents?: string[];
  webhookCooldownSec?: number;
  engagementWebhooks?: Record<string, EngagementWebhookOverride>;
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
  /** Playwright install directory used by the browser tools. */
  browserRuntimePath: string;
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
  // Playwright runtime for `riftor_browser` / `riftor_dom_audit`; created on first start if missing.
  const browserRuntimePath = resolve(process.env.RIFTOR_BROWSER_DIR || join(dataDir, "browser-runtime"));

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
    browserRuntimePath,
  };
}

function sanitizeEngagementWebhooks(
  raw?: Record<string, EngagementWebhookOverride>,
): Record<string, EngagementWebhookOverride> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cleaned: Record<string, EngagementWebhookOverride> = {};
  for (const [rawId, entry] of Object.entries(raw)) {
    const engId = rawId.trim();
    if (!engId || !entry || typeof entry !== "object") continue;
    const next: EngagementWebhookOverride = {};
    if (typeof entry.url === "string" && entry.url.trim().length > 0) {
      next.url = entry.url.trim();
    }
    if (Array.isArray(entry.events)) {
      next.events = entry.events.filter((e): e is string => typeof e === "string");
    }
    if (typeof entry.cooldownSec === "number" && Number.isFinite(entry.cooldownSec) && entry.cooldownSec >= 0) {
      next.cooldownSec = entry.cooldownSec;
    }
    if (next.url !== undefined || next.events !== undefined || next.cooldownSec !== undefined) {
      cleaned[engId] = next;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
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
  const webhookCooldownSec =
    typeof fromFile.webhookCooldownSec === "number" &&
    Number.isFinite(fromFile.webhookCooldownSec) &&
    fromFile.webhookCooldownSec >= 0
      ? fromFile.webhookCooldownSec
      : undefined;
  return {
    caidoUrl: process.env.CAIDO_URL || fromFile.caidoUrl || "http://127.0.0.1:8080",
    caidoToken: process.env.CAIDO_TOKEN || fromFile.caidoToken,
    burpMcpUrl: process.env.BURP_MCP_URL || fromFile.burpMcpUrl,
    burpMcpToken: process.env.BURP_MCP_TOKEN || fromFile.burpMcpToken,
    shodanApiKey: process.env.SHODAN_API_KEY || fromFile.shodanApiKey,
    githubToken: process.env.GITHUB_TOKEN || process.env.GITHUB_PAT || fromFile.githubToken,
    webhookUrl: process.env.RIFTOR_WEBHOOK_URL || fromFile.webhookUrl,
    webhookEvents: fromFile.webhookEvents,
    webhookCooldownSec,
    engagementWebhooks: sanitizeEngagementWebhooks(fromFile.engagementWebhooks),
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
  if (merged.webhookCooldownSec !== undefined) {
    if (typeof merged.webhookCooldownSec === "number" && Number.isFinite(merged.webhookCooldownSec)) {
      merged.webhookCooldownSec = Math.max(0, merged.webhookCooldownSec);
    } else {
      delete merged.webhookCooldownSec;
    }
  }
  const cleanedWebhooks = sanitizeEngagementWebhooks(merged.engagementWebhooks);
  if (cleanedWebhooks) {
    merged.engagementWebhooks = cleanedWebhooks;
  } else {
    delete merged.engagementWebhooks;
  }
  ensurePrivateFile(path, JSON.stringify(merged, null, 2));
  return merged;
}
