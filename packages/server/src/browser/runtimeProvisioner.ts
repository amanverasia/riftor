import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { BrowserInstallProgress, BrowserRuntimeSource } from "@riftor/contracts";
import { CHROMIUM_PINS, PINNED_CHROMIUM_VERSION, type ChromiumPins } from "./chromiumPins.ts";

export type BrowserPlatformKey = "mac-arm64" | "mac-x64" | "linux64";

export interface BrowserManifest {
  version: string;
  platform: BrowserPlatformKey;
  executablePath: string;
  installedAt: string;
}

export interface DiscoveredBrowserRuntime {
  found: boolean;
  source: BrowserRuntimeSource;
  executablePath?: string;
  version?: string;
  canInstall: boolean;
}

export interface DiscoverBrowserOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  exists?: (path: string) => boolean;
  which?: (cmd: string) => string | null;
  readDir?: (dir: string) => string[];
  readFile?: (path: string) => string;
  /**
   * Shared managed runtime checked after `runtimeDir`, so a Chromium installed once with
   * `riftor browser install` (or `install.sh --full`) is found by the control plane and by a
   * node daemon whose own runtime dir is under its workdir.
   * Default: `<RIFTOR_DATA_DIR or ~/.riftor>/browser-runtime`.
   */
  sharedRuntimeDir?: string;
}

/** Default directory `riftor browser install` writes the managed Chromium into. */
export function defaultSharedBrowserRuntimeDir(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
): string {
  return join(env.RIFTOR_DATA_DIR?.trim() || join(homeDir, ".riftor"), "browser-runtime");
}

function readManifestRuntime(
  dir: string,
  exists: (path: string) => boolean,
  readText: (path: string) => string,
): { executablePath: string; version?: string } | null {
  const manifestPath = join(dir, "manifest.json");
  if (!exists(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readText(manifestPath)) as Partial<BrowserManifest>;
    if (typeof parsed.executablePath === "string" && parsed.executablePath.trim() && exists(parsed.executablePath)) {
      return {
        executablePath: parsed.executablePath,
        ...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
      };
    }
  } catch {
    // ignore malformed manifest
  }
  return null;
}

export interface InstallBrowserOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  metadataUrl?: string;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  extractZip?: (archivePath: string, destinationDir: string) => Promise<void>;
  onProgress?: (progress: BrowserInstallProgress) => void;
  /** Dependency override for offline tests. */
  chromiumPins?: ChromiumPins;
  /**
   * Version to install directly (skipping the Stable metadata lookup) when it
   * has a SHA-256 pin for this platform. Defaults to `PINNED_CHROMIUM_VERSION`
   * unless test pins are injected; `null` always resolves the latest Stable.
   */
  pinnedVersion?: string | null;
  env?: Record<string, string | undefined>;
}

const DEFAULT_CFT_METADATA_URL =
  "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

const SYSTEM_PATH_BINARIES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "brave-browser",
  "microsoft-edge",
  "chrome-headless-shell",
] as const;

const MACOS_APP_BINARIES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
] as const;

const LINUX_FALLBACK_BINARIES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/usr/bin/brave-browser",
  "/usr/bin/microsoft-edge",
] as const;

const PLAYWRIGHT_CANDIDATE_RELPATHS = [
  "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  "chrome-headless-shell-mac-x64/chrome-headless-shell",
  "chrome-headless-shell-linux64/chrome-headless-shell",
  "chrome-headless-shell-linux-arm64/chrome-headless-shell",
  "chrome-mac/headless_shell",
  "chrome-linux/headless_shell",
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  "chrome-linux64/chrome",
  "chrome-linux/chrome",
] as const;

export function detectPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): BrowserPlatformKey | null {
  if (platform === "darwin") {
    if (arch === "arm64") return "mac-arm64";
    if (arch === "x64" || arch === "x86_64") return "mac-x64";
    return null;
  }
  if (platform === "linux") {
    if (arch === "x64" || arch === "x86_64") return "linux64";
    return null;
  }
  return null;
}

function parsePlaywrightRevision(entryName: string): { kindRank: number; revision: number } | null {
  const headlessMatch = entryName.match(/^chromium_headless_shell-(\d+)$/);
  if (headlessMatch) {
    return { kindRank: 2, revision: Number(headlessMatch[1]) };
  }
  const fullMatch = entryName.match(/^chromium-(\d+)$/);
  if (fullMatch) {
    return { kindRank: 1, revision: Number(fullMatch[1]) };
  }
  return null;
}

/**
 * Passive discovery of an existing Chromium/Chrome runtime on the current host.
 * Never downloads binaries and never spawns child processes.
 */
export function discoverBrowserRuntime(
  runtimeDir: string,
  opts: DiscoverBrowserOptions = {},
): DiscoveredBrowserRuntime {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const homeDir = opts.homeDir ?? homedir();
  const exists = opts.exists ?? existsSync;
  const which = opts.which ?? ((cmd: string) => Bun.which(cmd));
  const readDir = opts.readDir ?? ((dir: string) => (exists(dir) ? readdirSync(dir) : []));
  const readText = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const canInstall = Boolean(detectPlatformKey(platform, arch));

  // 1. Explicit environment override
  const envPath = env.RIFTOR_BROWSER_PATH?.trim();
  if (envPath && exists(envPath)) {
    return { found: true, source: "env", executablePath: envPath, canInstall };
  }

  // 2. Managed Chrome-for-Testing manifest under <runtimeDir>/manifest.json, then the shared
  //    managed runtime written by `riftor browser install`.
  const managedDirs = [runtimeDir];
  const sharedDir = opts.sharedRuntimeDir ?? defaultSharedBrowserRuntimeDir(env, homeDir);
  if (resolve(sharedDir) !== resolve(runtimeDir)) managedDirs.push(sharedDir);
  for (const dir of managedDirs) {
    const managed = readManifestRuntime(dir, exists, readText);
    if (managed) {
      return { found: true, source: "managed", ...managed, canInstall };
    }
  }

  // 3. System Chrome / Chromium / Brave / Edge
  if (platform === "darwin") {
    for (const candidate of MACOS_APP_BINARIES) {
      if (exists(candidate)) {
        return { found: true, source: "system", executablePath: candidate, canInstall };
      }
    }
  }
  for (const bin of SYSTEM_PATH_BINARIES) {
    const resolvedBin = which(bin);
    if (resolvedBin && exists(resolvedBin)) {
      return { found: true, source: "system", executablePath: resolvedBin, canInstall };
    }
  }
  if (platform === "linux") {
    for (const candidate of LINUX_FALLBACK_BINARIES) {
      if (exists(candidate)) {
        return { found: true, source: "system", executablePath: candidate, canInstall };
      }
    }
  }

  // 4. Local Playwright cache (read-only scan)
  const cacheDirs = new Set<string>();
  const pwEnv = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (pwEnv && pwEnv !== "0") {
    cacheDirs.add(pwEnv);
  }
  cacheDirs.add(join(homeDir, "Library", "Caches", "ms-playwright"));
  cacheDirs.add(join(homeDir, ".cache", "ms-playwright"));

  for (const cacheDir of cacheDirs) {
    if (!exists(cacheDir)) continue;
    let entries: string[] = [];
    try {
      entries = readDir(cacheDir);
    } catch {
      continue;
    }

    const parsed = entries
      .map((name) => ({ name, info: parsePlaywrightRevision(name) }))
      .filter((x): x is { name: string; info: { kindRank: number; revision: number } } => x.info !== null)
      .sort((a, b) => {
        if (b.info.revision !== a.info.revision) return b.info.revision - a.info.revision;
        return b.info.kindRank - a.info.kindRank;
      });

    for (const entry of parsed) {
      const base = join(cacheDir, entry.name);
      for (const rel of PLAYWRIGHT_CANDIDATE_RELPATHS) {
        const candidate = join(base, rel);
        if (exists(candidate)) {
          return { found: true, source: "playwright_cache", executablePath: candidate, canInstall };
        }
      }
    }
  }

  return { found: false, source: "none", canInstall };
}

async function runSpawnAsync(cmd: string[]): Promise<{ code: number; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
  const stderrPromise = proc.stderr ? new Response(proc.stderr).text() : Promise.resolve("");
  const [code, stderr] = await Promise.all([proc.exited, stderrPromise]);
  return { code, stderr };
}

async function defaultExtractZip(archivePath: string, destinationDir: string): Promise<void> {
  if (Bun.which("unzip")) {
    const res = await runSpawnAsync(["unzip", "-oq", archivePath, "-d", destinationDir]);
    if (res.code === 0) return;
    if (process.platform !== "darwin") {
      throw new Error(`unzip failed (${res.code}): ${res.stderr.trim() || "unknown error"}`);
    }
  }
  if (process.platform === "darwin" && Bun.which("ditto")) {
    const res = await runSpawnAsync(["ditto", "-x", "-k", archivePath, destinationDir]);
    if (res.code === 0) return;
    throw new Error(`ditto failed (${res.code}): ${res.stderr.trim() || "unknown error"}`);
  }
  throw new Error("Neither unzip nor ditto is available to extract Chromium archive.");
}

function findShellExecutable(rootDir: string, currentDir: string, depth = 0): string | null {
  if (depth > 6) return null;
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (entry.isFile() && (entry.name === "chrome-headless-shell" || entry.name === "chrome-headless-shell.exe")) {
      const resolvedRoot = resolve(rootDir);
      const resolvedFull = resolve(full);
      if (resolvedFull.startsWith(resolvedRoot + sep)) {
        return resolvedFull;
      }
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findShellExecutable(rootDir, join(currentDir, entry.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

interface CftMetadataPayload {
  channels?: {
    Stable?: {
      version?: string;
      downloads?: {
        "chrome-headless-shell"?: Array<{ platform?: string; url?: string }>;
      };
    };
  };
}

/**
 * Downloads and installs official Chrome for Testing `chrome-headless-shell` into `<runtimeDir>`.
 * Only invoked on explicit operator/admin request (`POST /api/browser/install`), an approved
 * `"browser_install"` ApprovalRequest, or `riftor browser install` — never automatically at startup.
 */
export async function installManagedChromium(
  runtimeDir: string,
  opts: InstallBrowserOptions = {},
): Promise<{ executablePath: string; version: string; platform: BrowserPlatformKey }> {
  const platformKey = detectPlatformKey(opts.platform, opts.arch);
  if (!platformKey) {
    throw new Error(
      `Managed Chromium auto-install is unsupported on ${opts.platform ?? process.platform}/${opts.arch ?? process.arch}. Set RIFTOR_BROWSER_PATH to a local Chromium binary.`,
    );
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const extractZip = opts.extractZip ?? defaultExtractZip;
  const metadataUrl = opts.metadataUrl ?? DEFAULT_CFT_METADATA_URL;
  const report = (progress: BrowserInstallProgress) => opts.onProgress?.(progress);

  const pins = opts.chromiumPins ?? CHROMIUM_PINS;
  const allowUnverified = (opts.env ?? process.env).RIFTOR_ALLOW_UNVERIFIED_CHROMIUM === "1";
  const pinnedVersion =
    opts.pinnedVersion !== undefined ? opts.pinnedVersion : opts.chromiumPins ? null : PINNED_CHROMIUM_VERSION;
  // Default path (#141): install the pinned version, whose archive digests are
  // checked into the repo. Resolving the moving latest Stable is only done when
  // no pin exists for this platform or the operator opted into unverified installs.
  const usePinned = Boolean(pinnedVersion && !allowUnverified && pins[pinnedVersion]?.[platformKey]);
  const { version, expectedSha256 } = usePinned
    ? { version: pinnedVersion as string, expectedSha256: pins[pinnedVersion as string]?.[platformKey] }
    : await resolveLatestStable();
  const archiveUrl = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platformKey}/chrome-headless-shell-${platformKey}.zip`;

  if (expectedSha256 === undefined) {
    if (!allowUnverified) {
      throw new Error(
        `No trusted SHA-256 pin for Chromium ${version} (${platformKey}). Set RIFTOR_BROWSER_PATH to a local browser, or explicitly opt in with RIFTOR_ALLOW_UNVERIFIED_CHROMIUM=1.`,
      );
    }
    console.warn(`Warning: Installing Chromium ${version} (${platformKey}) without SHA-256 verification (RIFTOR_ALLOW_UNVERIFIED_CHROMIUM=1).`);
  } else if (!/^[a-f\d]{64}$/i.test(expectedSha256)) {
    throw new Error(`Invalid SHA-256 pin for Chromium ${version} (${platformKey}).`);
  }

  async function resolveLatestStable(): Promise<{ version: string; expectedSha256: string | undefined }> {
    report({ stage: "resolving", percent: 5, detail: `Fetching Chrome for Testing metadata (${platformKey})` });
    const metaRes = await fetchImpl(metadataUrl, { redirect: "error" });
    if (!metaRes.ok) {
      throw new Error(`Failed to fetch Chrome for Testing metadata: HTTP ${metaRes.status}`);
    }
    const meta = (await metaRes.json()) as CftMetadataPayload;
    const stable = meta.channels?.Stable;
    const stableVersion = stable?.version;
    const downloadEntry = stable?.downloads?.["chrome-headless-shell"]?.find((d) => d.platform === platformKey);
    if (typeof stableVersion !== "string" || !/^\d+(\.\d+){3}$/.test(stableVersion) || !downloadEntry?.url) {
      throw new Error(`Chrome for Testing Stable metadata missing chrome-headless-shell for ${platformKey}`);
    }

    const expectedUrl = `https://storage.googleapis.com/chrome-for-testing-public/${stableVersion}/${platformKey}/chrome-headless-shell-${platformKey}.zip`;
    if (downloadEntry.url !== expectedUrl) {
      throw new Error(`Unexpected Chromium archive URL. Expected the official Google Storage HTTPS URL for ${stableVersion} (${platformKey}).`);
    }
    return { version: stableVersion, expectedSha256: pins[stableVersion]?.[platformKey as BrowserPlatformKey] };
  }

  const stagingDir = join(runtimeDir, `.staging-${randomUUID()}`);
  const archivePath = join(stagingDir, "chrome-headless-shell.zip");
  const extractDir = join(stagingDir, "extracted");
  mkdirSync(extractDir, { recursive: true, mode: 0o700 });

  try {
    report({ stage: "downloading", percent: 15, detail: `Downloading Chrome for Testing ${version} (${platformKey})` });
    const dlRes = await fetchImpl(archiveUrl, { redirect: "error" });
    if (!dlRes.ok) {
      throw new Error(`Failed to download Chromium archive: HTTP ${dlRes.status}`);
    }

    const totalBytes = Number(dlRes.headers.get("content-length") || 0);
    if (dlRes.body) {
      const reader = dlRes.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      let lastReportedPct = 15;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          if (totalBytes > 0) {
            const pct = Math.min(75, 15 + Math.floor((received / totalBytes) * 60));
            if (pct >= lastReportedPct + 5) {
              lastReportedPct = pct;
              report({
                stage: "downloading",
                percent: pct,
                detail: `Downloaded ${(received / (1024 * 1024)).toFixed(1)} MB`,
              });
            }
          }
        }
      }
      const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      await Bun.write(archivePath, merged);
    } else {
      const buf = new Uint8Array(await dlRes.arrayBuffer());
      await Bun.write(archivePath, buf);
    }

    if (expectedSha256 !== undefined) {
      // The archive was just buffered in memory to write it, so hashing it whole is fine.
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(await Bun.file(archivePath).arrayBuffer());
      if (hasher.digest("hex") !== expectedSha256.toLowerCase()) {
        throw new Error(`Chromium archive SHA-256 mismatch for ${version} (${platformKey}).`);
      }
    }

    report({ stage: "extracting", percent: 80, detail: "Extracting chrome-headless-shell archive" });
    await extractZip(archivePath, extractDir);

    const stagedBinary = findShellExecutable(extractDir, extractDir);
    if (!stagedBinary) {
      throw new Error("Extracted Chromium archive did not contain chrome-headless-shell binary");
    }
    try {
      chmodSync(stagedBinary, 0o755);
    } catch {
      // ignore if unsupported
    }

    const relExecutable = relative(extractDir, stagedBinary);
    const targetDir = join(runtimeDir, `chromium-${version}-${platformKey}`);
    const finalExecutablePath = join(targetDir, relExecutable);

    report({ stage: "finalizing", percent: 95, detail: "Activating managed browser runtime" });
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(extractDir, targetDir);
    try {
      chmodSync(finalExecutablePath, 0o755);
    } catch {
      // ignore if unsupported
    }

    const manifest: BrowserManifest = {
      version,
      platform: platformKey,
      executablePath: finalExecutablePath,
      installedAt: new Date().toISOString(),
    };
    const manifestTmp = join(runtimeDir, `.manifest.${randomUUID()}.tmp`);
    writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(manifestTmp, join(runtimeDir, "manifest.json"));

    report({ stage: "ready", percent: 100, detail: `Chrome for Testing ${version} ready` });
    return { executablePath: finalExecutablePath, version, platform: platformKey };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}
