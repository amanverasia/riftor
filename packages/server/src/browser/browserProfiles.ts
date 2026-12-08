import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { BrowserCookie, BrowserProfileMeta, BrowserStorageState } from "@riftor/contracts";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENGAGEMENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function ensureDirPrivate(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

function writeFilePrivateAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

export function validateEngagementIdForProfiles(engagementId: string): string {
  const clean = typeof engagementId === "string" ? engagementId.trim() : "";
  if (
    !clean ||
    clean.includes("/") ||
    clean.includes("\\") ||
    clean.includes("..") ||
    !ENGAGEMENT_ID_RE.test(clean)
  ) {
    throw new Error(`Invalid engagementId for browser profile store: "${engagementId}"`);
  }
  return clean;
}

export function validateProfileName(name: string): string {
  const clean = typeof name === "string" ? name.trim() : "";
  if (
    !clean ||
    clean.includes("/") ||
    clean.includes("\\") ||
    clean.includes("..") ||
    !PROFILE_NAME_RE.test(clean)
  ) {
    throw new Error(
      `Invalid browser profile name "${name}". Use lowercase alphanumeric, '.', '_', or '-' (1-64 chars, starting with [a-z0-9]).`,
    );
  }
  return clean;
}

function normalizeCookie(raw: unknown): BrowserCookie | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.name !== "string" || typeof c.value !== "string" || typeof c.domain !== "string") {
    return null;
  }
  const sameSite =
    c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None" ? c.sameSite : undefined;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: typeof c.path === "string" && c.path ? c.path : "/",
    ...(typeof c.expires === "number" && Number.isFinite(c.expires) ? { expires: c.expires } : {}),
    ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
    ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
}

function normalizeStorageState(state: BrowserStorageState): BrowserStorageState {
  const cookies: BrowserCookie[] = [];
  if (Array.isArray(state?.cookies)) {
    for (const raw of state.cookies) {
      const normalized = normalizeCookie(raw);
      if (normalized) cookies.push(normalized);
    }
  }
  const origins: BrowserStorageState["origins"] = [];
  if (Array.isArray(state?.origins)) {
    for (const rawOrigin of state.origins) {
      if (!rawOrigin || typeof rawOrigin !== "object" || typeof rawOrigin.origin !== "string") continue;
      const items: Array<{ name: string; value: string }> = [];
      if (Array.isArray(rawOrigin.localStorage)) {
        for (const kv of rawOrigin.localStorage) {
          if (kv && typeof kv === "object" && typeof kv.name === "string" && typeof kv.value === "string") {
            items.push({ name: kv.name, value: kv.value });
          }
        }
      }
      origins.push({ origin: rawOrigin.origin, localStorage: items });
    }
  }
  return { cookies, origins };
}

function summarizeDomains(state: BrowserStorageState): string[] {
  const domains = new Set<string>();
  for (const c of state.cookies) {
    const dom = c.domain.replace(/^\./, "").trim().toLowerCase();
    if (dom) domains.add(dom);
  }
  for (const o of state.origins) {
    try {
      const host = new URL(o.origin).hostname.toLowerCase();
      if (host) domains.add(host);
    } catch {
      // ignore invalid origin
    }
  }
  return [...domains].sort();
}

/**
 * Per-engagement storageState (`cookies` + `origins[].localStorage`) store.
 * Stores files with `0o600` permissions inside `0o700` directories and never exposes
 * raw secrets via `list()`.
 */
export class BrowserProfileStore {
  private readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = resolve(dataDir, "browser-profiles");
  }

  private engagementDir(engagementId: string): string {
    const safeEng = validateEngagementIdForProfiles(engagementId);
    const dir = resolve(this.rootDir, safeEng);
    if (!dir.startsWith(this.rootDir + sep)) {
      throw new Error("Profile directory path escapes root");
    }
    return dir;
  }

  private profilePath(engagementId: string, name: string): { dir: string; filePath: string; name: string; engagementId: string } {
    const safeEng = validateEngagementIdForProfiles(engagementId);
    const safeName = validateProfileName(name);
    const dir = this.engagementDir(safeEng);
    const filePath = resolve(dir, `${safeName}.json`);
    if (!filePath.startsWith(dir + sep)) {
      throw new Error("Profile file path escapes engagement directory");
    }
    return { dir, filePath, name: safeName, engagementId: safeEng };
  }

  list(engagementId: string): BrowserProfileMeta[] {
    const safeEng = validateEngagementIdForProfiles(engagementId);
    const dir = this.engagementDir(safeEng);
    if (!existsSync(dir)) return [];

    const out: BrowserProfileMeta[] = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      const name = entry.slice(0, -5);
      if (!PROFILE_NAME_RE.test(name)) continue;
      const filePath = join(dir, entry);
      try {
        const raw = readFileSync(filePath, "utf8");
        const parsed = normalizeStorageState(JSON.parse(raw) as BrowserStorageState);
        const st = statSync(filePath);
        out.push({
          name,
          engagementId: safeEng,
          updatedAt: st.mtime.toISOString(),
          cookieCount: parsed.cookies.length,
          originCount: parsed.origins.length,
          domains: summarizeDomains(parsed),
          sizeBytes: st.size,
        });
      } catch {
        // skip unreadable/corrupt profile files
      }
    }

    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
  }

  load(engagementId: string, name: string): BrowserStorageState | null {
    const { filePath } = this.profilePath(engagementId, name);
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    return normalizeStorageState(JSON.parse(raw) as BrowserStorageState);
  }

  save(engagementId: string, name: string, state: BrowserStorageState): BrowserProfileMeta {
    const { dir, filePath, name: safeName, engagementId: safeEng } = this.profilePath(engagementId, name);
    ensureDirPrivate(this.rootDir);
    ensureDirPrivate(dir);
    const normalized = normalizeStorageState(state);
    const serialized = JSON.stringify(normalized, null, 2);
    writeFilePrivateAtomic(filePath, serialized);
    const st = statSync(filePath);
    return {
      name: safeName,
      engagementId: safeEng,
      updatedAt: st.mtime.toISOString(),
      cookieCount: normalized.cookies.length,
      originCount: normalized.origins.length,
      domains: summarizeDomains(normalized),
      sizeBytes: st.size,
    };
  }

  delete(engagementId: string, name: string): boolean {
    const { filePath } = this.profilePath(engagementId, name);
    if (!existsSync(filePath)) return false;
    rmSync(filePath, { force: true });
    return true;
  }

  deleteAllForEngagement(engagementId: string): void {
    const dir = this.engagementDir(engagementId);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
