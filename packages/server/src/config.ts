import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BindMode } from "@riftor/contracts";
import { type Loose, omitUndefined } from "@riftor/contracts";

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
  /** Write one JSON line per HTTP request to stderr. */
  logRequests?: boolean;
}

function ensurePrivateFile(path: string, content: string) {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

/** Tightens an existing config/secrets file to 0600 when it is group/world accessible. */
function tightenPrivatePermissions(path: string): void {
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      chmodSync(path, 0o600);
    }
  } catch {
    // Best effort: some platforms/filesystems have no POSIX permissions.
  }
}

interface CorruptBackup {
  backupPath: string;
}

const corruptBackups = new Map<string, CorruptBackup>();

/**
 * Copies an unreadable config/secrets file next to itself (never destroying the
 * original) and returns the backup path. Repeated reads of the same corrupt file
 * reuse the first backup instead of piling up copies.
 */
function preserveCorruptFile(path: string): { backupPath: string; created: boolean } {
  const existing = corruptBackups.get(path);
  if (existing && existsSync(existing.backupPath)) {
    try {
      const current = readFileSync(path);
      const previous = readFileSync(existing.backupPath);
      if (current.equals(previous)) {
        return { backupPath: existing.backupPath, created: false };
      }
    } catch {
      // Fall through and make a fresh backup.
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backupPath = `${path}.corrupt-${stamp}`;
  let suffix = 1;
  while (existsSync(backupPath)) {
    backupPath = `${path}.corrupt-${stamp}-${suffix++}`;
  }
  copyFileSync(path, backupPath);
  try {
    chmodSync(backupPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  corruptBackups.set(path, { backupPath });
  return { backupPath, created: true };
}

function readJsonObject(path: string): { value?: Record<string, unknown>; error?: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "expected a JSON object" };
    }
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function warnCorruptSecrets(path: string, reason: string, backupPath: string): void {
  console.error(
    `[riftor] WARNING: ${path} is corrupt (${reason}). It was preserved at ${backupPath}; ` +
      `the stored credentials were NOT loaded and will not be silently discarded. ` +
      `Restore the backup (or fix the JSON) to recover them.`,
  );
}

export interface ResolveBundledAssetPathsOptions {
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
}

export interface BundledAssetPaths {
  extensionBundlePath: string;
  webDistPath: string;
}

/**
 * Resolves paths to the extension bundle and Web UI assets across env overrides,
 * repository builds, executable-adjacent assets, and symlink-resolved executable dirs.
 */
export function resolveBundledAssetPaths(
  execPath: string,
  repoRoot: string,
  opts: ResolveBundledAssetPathsOptions = {},
): BundledAssetPaths {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const realpath = opts.realpath ?? realpathSync;

  const repoExtensionPath = join(repoRoot, "packages/extension/dist/riftor-extension.mjs");
  const repoWebDistPath = join(repoRoot, "packages/web/dist");

  const execDir = dirname(execPath);
  const execDirs = [execDir];
  try {
    const realDir = dirname(realpath(execPath));
    if (realDir !== execDir) {
      execDirs.push(realDir);
    }
  } catch {
    // Ignore broken or non-existent symlink targets
  }

  const findBundled = (relativeName: string): string | undefined => {
    for (const dir of execDirs) {
      const candidate = join(dir, relativeName);
      if (exists(candidate)) {
        return candidate;
      }
    }
    return undefined;
  };

  const envExtensionPath = env.RIFTOR_EXTENSION_PATH?.trim();
  const extensionBundlePath = resolve(
    envExtensionPath
      ? envExtensionPath
      : exists(repoExtensionPath)
        ? repoExtensionPath
        : (findBundled("riftor-extension.mjs") ?? repoExtensionPath),
  );

  const envWebDistPath = env.RIFTOR_WEB_DIST?.trim();
  const webDistPath = resolve(
    envWebDistPath
      ? envWebDistPath
      : exists(repoWebDistPath)
        ? repoWebDistPath
        : (findBundled("web-dist") ?? repoWebDistPath),
  );

  return { extensionBundlePath, webDistPath };
}

/**
 * Validates the bind port before any config side effects. Port 0 (ephemeral)
 * stays supported for `start`/embedding; client commands reject it because
 * there is no fixed port to connect to.
 */
function resolvePort(override: number | undefined): number {
  if (override !== undefined) {
    if (!Number.isInteger(override) || override < 0 || override > 65535) {
      throw new Error(`Invalid port "${override}": expected an integer between 0 and 65535`);
    }
    return override;
  }
  const raw = process.env.RIFTOR_PORT;
  if (!raw) return 4777;
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
    throw new Error(`Invalid RIFTOR_PORT "${raw}": expected an integer between 0 and 65535`);
  }
  return Number(raw);
}

/**
 * Mints the master token on first start, exclusively: the config file is
 * created with `wx`, so when two processes race against a fresh data
 * directory exactly one wins and the other adopts the winner's persisted
 * token instead of overwriting it (which would invalidate saved links and
 * leave the running server with a token that is not on disk).
 */
function createOrAdoptMasterToken(configPath: string): string {
  const minted = randomBytes(32).toString("hex");
  try {
    writeFileSync(configPath, JSON.stringify({ authToken: minted }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    try {
      chmodSync(configPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    return minted;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  // Lost the race: adopt the winner's token. The winner creates the file
  // before writing it, so briefly retry while its write lands.
  for (let attempt = 0; attempt < 200; attempt++) {
    const read = readJsonObject(configPath);
    const persistedToken = read.value?.authToken;
    if (!read.error && typeof persistedToken === "string" && persistedToken.trim().length > 0) {
      return persistedToken;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  const read = readJsonObject(configPath);
  const reason = read.error ?? 'missing a non-empty "authToken"';
  const { backupPath } = preserveCorruptFile(configPath);
  throw new Error(
    `Riftor cannot read ${configPath}: ${reason}.\n` +
      `The file was preserved at ${backupPath} and NO new auth token was generated.\n` +
      `Fix the JSON in ${configPath} to restore access, or deliberately delete it to mint a new token ` +
      `(links using the old master token will stop working). ` +
      `Separately issued access tokens remain valid until they expire or are revoked.`,
  );
}

export function loadConfig(
  overrides: Loose<Partial<{
    dataDir: string;
    host: string;
    port: number;
    authToken: string;
    dbPath: string;
    tailscale: boolean;
    bindMode: BindMode;
    logRequests: boolean;
  }>> = {},
): RiftorConfig {
  const port = resolvePort(overrides.port);
  const dataDir = resolve(overrides.dataDir || process.env.RIFTOR_DATA_DIR || join(homedir(), ".riftor"));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const configPath = join(dataDir, "config.json");
  const hasConfigFile = existsSync(configPath);
  if (hasConfigFile) {
    tightenPrivatePermissions(configPath);
  }
  let token = overrides.authToken || process.env.RIFTOR_AUTH_TOKEN || "";

  if (!token) {
    if (hasConfigFile) {
      const read = readJsonObject(configPath);
      const persistedToken = read.value?.authToken;
      if (!read.error && typeof persistedToken === "string" && persistedToken.trim().length > 0) {
        token = persistedToken;
      } else {
        const reason = read.error ?? 'missing a non-empty "authToken"';
        const { backupPath } = preserveCorruptFile(configPath);
        throw new Error(
          `Riftor cannot read ${configPath}: ${reason}.\n` +
            `The file was preserved at ${backupPath} and NO new auth token was generated.\n` +
            `Fix the JSON in ${configPath} to restore access, or deliberately delete it to mint a new token ` +
            `(links using the old master token will stop working). ` +
            `Separately issued access tokens remain valid until they expire or are revoked.`,
        );
      }
    }
    if (!token) {
      token = createOrAdoptMasterToken(configPath);
    }
  }

  const repoRoot = resolve(import.meta.dir, "../../..");
  const { extensionBundlePath, webDistPath } = resolveBundledAssetPaths(process.execPath, repoRoot);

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
    port,
    bindMode,
    authToken: token,
    extensionBundlePath,
    webDistPath,
    logRequests: overrides.logRequests ?? /^(?:1|true)$/i.test(process.env.RIFTOR_LOG_REQUESTS ?? ""),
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
    tightenPrivatePermissions(path);
    const read = readJsonObject(path);
    if (read.error) {
      const { backupPath, created } = preserveCorruptFile(path);
      if (created) warnCorruptSecrets(path, read.error, backupPath);
    } else {
      fromFile = read.value as RiftorSecrets;
    }
  }
  const webhookCooldownSec =
    typeof fromFile.webhookCooldownSec === "number" &&
    Number.isFinite(fromFile.webhookCooldownSec) &&
    fromFile.webhookCooldownSec >= 0
      ? fromFile.webhookCooldownSec
      : undefined;
  return omitUndefined<RiftorSecrets>({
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
  });
}

export function saveSecrets(dataDir: string, update: Loose<RiftorSecrets>): RiftorSecrets {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "secrets.json");
  let existing: RiftorSecrets = {};
  if (existsSync(path)) {
    tightenPrivatePermissions(path);
    const read = readJsonObject(path);
    if (read.error) {
      const { backupPath, created } = preserveCorruptFile(path);
      if (created) warnCorruptSecrets(path, read.error, backupPath);
    } else {
      existing = read.value as RiftorSecrets;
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
  if (update.burpMcpUrl === "") {
    delete merged.burpMcpUrl;
  } else if (typeof merged.burpMcpUrl === "string") {
    const trimmed = merged.burpMcpUrl.trim();
    if (trimmed) merged.burpMcpUrl = trimmed;
    else delete merged.burpMcpUrl;
  }
  if (update.burpMcpToken === "") {
    delete merged.burpMcpToken;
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
