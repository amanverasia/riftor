import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { CommandResult } from "./update.ts";

/**
 * How the running `riftor` binary was installed. Source checkouts run under
 * `bun`, so they never match: `process.execPath` is the Bun binary there.
 */
export type StandaloneInstall =
  | { kind: "homebrew"; binary: string }
  | { kind: "installer"; binary: string; installDir: string };

export interface SelfUpdateDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Runs a command and captures its output. */
  run: (cmd: string[]) => Promise<CommandResult>;
  /** Runs a command with the terminal attached (for Homebrew's own progress output). */
  runInherit: (cmd: string[]) => Promise<number>;
  which: (bin: string) => string | null;
  exists: (path: string) => boolean;
  realpath: (path: string) => string;
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  /** Abort a download when no bytes arrive for this long, rather than hanging forever. */
  downloadStallMs: number;
  /** How long to wait before another attempt. */
  retryDelayMs: number;
}

export interface SelfUpdateOptions {
  checkOnly?: boolean;
  currentVersion: string;
  log?: (line: string) => void;
}

export interface SelfUpdateResult {
  install: StandaloneInstall;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  updated: boolean;
  checkedOnly: boolean;
}

async function defaultRun(cmd: string[]): Promise<CommandResult> {
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: code ?? 1, stdout, stderr };
}

async function defaultRunInherit(cmd: string[]): Promise<number> {
  const child = Bun.spawn(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return (await child.exited) ?? 1;
}

const defaultDeps: SelfUpdateDeps = {
  fetch: (url, init) => fetch(url, init),
  run: defaultRun,
  runInherit: defaultRunInherit,
  which: (bin) => Bun.which(bin),
  exists: existsSync,
  realpath: (path) => realpathSync(path),
  env: process.env,
  platform: process.platform,
  arch: process.arch,
  downloadStallMs: 20_000,
  retryDelayMs: 1_000,
};

/** Marker file installers write into a dedicated Riftor install directory (#327). */
export const INSTALL_MARKER = ".riftor-install";

const INSTALL_MARKER_CONTENT =
  "This directory is a dedicated Riftor install directory.\n" +
  "Installers and `riftor update` replace the Riftor payload here and preserve other files.\n";

/**
 * Installs from before the marker existed are recognised by the payload trio
 * (`riftor`, `riftor-extension.mjs`, `web-dist/index.html`) so they keep
 * updating; the first update under the marker scheme writes the marker.
 */
function hasLegacyPayload(dir: string, exists: (path: string) => boolean): boolean {
  return (
    exists(join(dir, "riftor")) &&
    exists(join(dir, "riftor-extension.mjs")) &&
    exists(join(dir, "web-dist", "index.html"))
  );
}

/** Directories shared with other programs; never a dedicated install dir. */
function sharedDirs(home: string): Set<string> {
  const dirs = [
    "/",
    "/bin",
    "/etc",
    "/home",
    "/opt",
    "/sbin",
    "/tmp",
    "/Users",
    "/usr",
    "/usr/bin",
    "/usr/local",
    "/usr/local/bin",
    "/usr/share",
    "/var",
  ];
  if (home) {
    dirs.push(home, join(home, ".local"), join(home, ".local", "bin"), join(home, ".local", "share"));
  }
  return new Set(dirs.map((dir) => resolve(dir)));
}

/**
 * Verifies that `installDir` is safe to replace wholesale: not a known shared
 * directory, and either missing, empty, marked with `.riftor-install`, or a
 * legacy payload-trio install. Anything else is refused untouched (#327).
 * Returns the normalized absolute path.
 */
export function assertDedicatedInstallDir(installDir: string, home: string = homedir()): string {
  let dir = resolve(installDir);
  // A symlinked install dir is checked (and replaced) at its real location.
  try {
    if (lstatSync(dir).isSymbolicLink()) dir = realpathSync(dir);
  } catch {
    // Missing (or dangling): the checks below report it precisely.
  }
  if (sharedDirs(home).has(dir)) {
    throw new Error(
      `Refusing to replace ${dir}: it is a shared directory, not a dedicated Riftor install directory. ` +
        "Point --install-dir at a directory dedicated to Riftor (default: ~/.local/share/riftor).",
    );
  }
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch {
    return dir; // Does not exist yet; creating it is safe.
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing to replace ${dir}: it exists and is not a directory.`);
  }
  if (readdirSync(dir).length === 0) return dir;
  if (isFile(join(dir, INSTALL_MARKER)) || hasLegacyPayload(dir, isFile)) return dir;
  throw new Error(
    `Refusing to replace ${dir}: it is not empty and has no ${INSTALL_MARKER} marker, ` +
      "so it does not look like a dedicated Riftor install directory. " +
      "Point --install-dir at a new or empty directory, or at an existing Riftor install.",
  );
}

/**
 * Moves unknown extra files from the replaced install (`backup`) back into the
 * new one, so files a user kept in a marked/legacy install dir survive the
 * swap. Payload files present in both stay replaced; directories present in
 * both (e.g. `web-dist`) are merged recursively.
 */
function preserveUnknownFiles(backup: string, installDir: string): void {
  for (const name of readdirSync(backup)) {
    if (name === INSTALL_MARKER) continue;
    const from = join(backup, name);
    const to = join(installDir, name);
    if (!existsSync(to) && !isSymlink(to)) {
      renameSync(from, to);
    } else if (isDirectory(from) && isDirectory(to)) {
      preserveUnknownFiles(from, to);
    }
  }
}

function isFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Takes the install lock (a sibling directory, created atomically) so two
 * installers/updaters cannot swap the same install dir at once. Returns the
 * release function. A lock left by a killed process blocks with a message
 * naming it, rather than being silently broken.
 */
function acquireInstallLock(installDir: string): () => void {
  const lock = `${installDir}.lock`;
  try {
    mkdirSync(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Another Riftor install or update appears to be in progress (lock: ${lock}). ` +
          "If none is running, remove that directory and retry.",
      );
    }
    throw err;
  }
  try {
    writeFileSync(join(lock, "pid"), `${process.pid}\n`);
  } catch {
    // The lock directory itself is the lock; the pid file is only a hint.
  }
  return () => rmSync(lock, { recursive: true, force: true });
}

/**
 * Identifies a Homebrew or installer-script install from the running binary.
 * Detection uses the binary's real location, so custom `--install-dir` values
 * and Linuxbrew prefixes work too.
 */
export function detectStandaloneInstall(
  execPath: string,
  overrides: Partial<Pick<SelfUpdateDeps, "exists" | "realpath">> = {},
): StandaloneInstall | null {
  const exists = overrides.exists ?? defaultDeps.exists;
  const realpath = overrides.realpath ?? defaultDeps.realpath;
  let binary: string;
  try {
    binary = realpath(execPath);
  } catch {
    return null;
  }
  if (basename(binary) !== "riftor") return null;
  if (binary.includes("/Cellar/riftor/")) return { kind: "homebrew", binary };
  const installDir = dirname(binary);
  if (exists(join(installDir, INSTALL_MARKER)) || hasLegacyPayload(installDir, exists)) {
    return { kind: "installer", binary, installDir };
  }
  return null;
}

/**
 * Semver comparison: numeric `major.minor.patch`, a prerelease sorts before
 * its release, and prerelease identifiers compare per semver rules (numeric
 * identifiers numerically and before alphanumeric ones; a shorter identifier
 * list first when it is a prefix of the longer). Build metadata is ignored.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const withoutBuild = v.replace(/^v/, "").split("+", 1)[0]!;
    const dash = withoutBuild.indexOf("-");
    const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const pre = dash === -1 ? null : withoutBuild.slice(dash + 1);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0], pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = pa.nums[i]! - pb.nums[i]!;
    if (diff !== 0) return Math.sign(diff);
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  const idsA = pa.pre.split(".");
  const idsB = pb.pre.split(".");
  for (let i = 0; i < Math.max(idsA.length, idsB.length); i++) {
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) return Math.sign(numA - numB);
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

function normalizeTag(version: string): string {
  if (!/^v?[A-Za-z0-9._+-]+$/.test(version)) throw new Error(`Invalid release version tag: ${version}`);
  return version.startsWith("v") ? version : `v${version}`;
}

/** The server has answered, and another attempt wouldn't change that. */
class RefusedError extends Error {}

const ATTEMPTS = 5;

/**
 * GitHub's download server has several addresses, and on some networks not all of them work. A new
 * attempt usually gets another one.
 */
async function withRetries<T>(action: () => Promise<T>, deps: SelfUpdateDeps, log: (line: string) => void): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (err) {
      if (err instanceof RefusedError || attempt === ATTEMPTS) throw err;
      log(`The connection failed. Trying again (${attempt + 1} of ${ATTEMPTS})…`);
      await Bun.sleep(deps.retryDelayMs);
    }
  }
}

function httpError(message: string, status: number): Error {
  const text = `${message} (HTTP ${status}).`;
  return status >= 500 ? new Error(text) : new RefusedError(text);
}

/**
 * Resolves the newest release tag from GitHub's `releases/latest` redirect.
 * This avoids api.github.com and its 60 requests/hour unauthenticated limit.
 */
async function resolveLatestTag(repo: string, deps: SelfUpdateDeps): Promise<string> {
  const url = `https://github.com/${repo}/releases/latest`;
  let res: Response;
  try {
    res = await deps.fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "riftor-updater" },
      signal: AbortSignal.timeout(deps.downloadStallMs),
    });
  } catch (err) {
    throw new Error(`Could not reach GitHub to check for updates (${err instanceof Error ? err.message : String(err)}).`);
  }
  const location = res.headers.get("location") ?? "";
  const match = location.match(/\/releases\/tag\/([^/?#]+)$/);
  if (!match) throw httpError(`Could not determine the latest Riftor release from ${url}`, res.status);
  return normalizeTag(decodeURIComponent(match[1]!));
}

function releaseTarget(deps: SelfUpdateDeps): { os: string; arch: string } {
  const os = deps.platform === "darwin" ? "darwin" : deps.platform === "linux" ? "linux" : null;
  const arch = deps.arch === "arm64" ? "arm64" : deps.arch === "x64" ? "x64" : null;
  if (!os || !arch) throw new Error(`No Riftor release build for ${deps.platform}-${deps.arch}.`);
  return { os, arch };
}

async function download(url: string, dest: string, deps: SelfUpdateDeps, stallMs: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), stallMs);
  };
  const stalled = () =>
    new Error(`Download stalled: no data from ${url} for ${Math.round(stallMs / 1000)}s. Check your network and retry.`);
  arm();
  try {
    const res = await deps.fetch(url, { headers: { "User-Agent": "riftor-updater" }, signal: controller.signal });
    if (!res.ok) throw httpError(`Failed to download ${url}`, res.status);
    const chunks: Uint8Array[] = [];
    if (res.body) {
      const reader = res.body.getReader();
      while (true) {
        arm();
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    }
    writeFileSync(dest, Buffer.concat(chunks));
  } catch (err) {
    if (controller.signal.aborted) throw stalled();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function expectedSha(sums: string, archiveName: string): string {
  for (const raw of sums.replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [hash = "", name = ""] = line.split(/\s+/);
    const base = name.replace(/^\*/, "").replace(/^\.\//, "").split("/").pop();
    if (base === archiveName) {
      const lower = hash.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(lower)) throw new Error(`Invalid SHA-256 checksum for ${archiveName} in SHA256SUMS.txt.`);
      return lower;
    }
  }
  throw new Error(`Checksum entry for ${archiveName} not found in SHA256SUMS.txt.`);
}

/**
 * Replaces an installer-script install in place: download the release tarball,
 * verify it against SHA256SUMS.txt (fail closed), smoke-test the new binary,
 * then swap the install directory. The `~/.local/bin` wrapper only points at
 * the install directory, so it keeps working unchanged.
 */
async function replaceInstallerBundle(
  rawInstallDir: string,
  baseUrl: string,
  expectedVersion: string,
  deps: SelfUpdateDeps,
  log: (line: string) => void,
): Promise<void> {
  const { os, arch } = releaseTarget(deps);
  const stem = `riftor-${os}-${arch}`;
  const archiveName = `${stem}.tar.gz`;
  // Refuse a shared/unmarked directory before downloading anything (#327).
  const installDir = assertDedicatedInstallDir(rawInstallDir, deps.env.HOME ?? homedir());
  const tmp = mkdtempSync(join(tmpdir(), "riftor-update-"));
  // Staging and backup are siblings of the normalized install dir.
  const staging = `${installDir}.tmp.${process.pid}`;
  const backup = `${installDir}.bak.${process.pid}`;
  mkdirSync(dirname(installDir), { recursive: true });
  const releaseLock = acquireInstallLock(installDir);
  try {
    const sumsFile = join(tmp, "SHA256SUMS.txt");
    const archiveFile = join(tmp, archiveName);
    log(`Downloading ${baseUrl}/${archiveName}…`);
    await withRetries(() => download(`${baseUrl}/SHA256SUMS.txt`, sumsFile, deps, deps.downloadStallMs), deps, log);
    await withRetries(() => download(`${baseUrl}/${archiveName}`, archiveFile, deps, deps.downloadStallMs), deps, log);

    const expected = expectedSha(await Bun.file(sumsFile).text(), archiveName);
    const actual = new Bun.CryptoHasher("sha256").update(await Bun.file(archiveFile).arrayBuffer()).digest("hex");
    if (actual !== expected) {
      throw new Error(`SHA-256 checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}.`);
    }
    log(`SHA-256 verified (${actual}).`);

    const extractDir = join(tmp, "extract");
    mkdirSync(extractDir);
    const untar = await deps.run(["tar", "-xzf", archiveFile, "-C", extractDir]);
    if (untar.code !== 0) throw new Error(`Failed to extract ${archiveName}: ${untar.stderr.trim()}`);
    const payload = deps.exists(join(extractDir, stem, "riftor")) ? join(extractDir, stem) : extractDir;
    for (const part of ["riftor", "riftor-extension.mjs", join("web-dist", "index.html")]) {
      if (!deps.exists(join(payload, part))) throw new Error(`The release archive is missing ${part}.`);
    }

    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    cpSync(join(payload, "riftor"), join(staging, "riftor"));
    cpSync(join(payload, "riftor-extension.mjs"), join(staging, "riftor-extension.mjs"));
    cpSync(join(payload, "web-dist"), join(staging, "web-dist"), { recursive: true });
    chmodSync(join(staging, "riftor"), 0o755);
    writeFileSync(join(staging, INSTALL_MARKER), INSTALL_MARKER_CONTENT);

    const smoke = await deps.run([join(staging, "riftor"), "--version"]);
    if (smoke.code !== 0 || !smoke.stdout.includes(expectedVersion)) {
      throw new Error(
        `The downloaded binary did not report version ${expectedVersion}: ${(smoke.stdout + smoke.stderr).trim() || `exit ${smoke.code}`}`,
      );
    }

    // Re-check under the lock: the directory may have changed while downloading.
    assertDedicatedInstallDir(installDir, deps.env.HOME ?? homedir());
    rmSync(backup, { recursive: true, force: true });
    const hadInstall = existsSync(installDir);
    if (hadInstall) renameSync(installDir, backup);
    try {
      renameSync(staging, installDir);
    } catch (err) {
      if (hadInstall && existsSync(backup) && !existsSync(installDir)) renameSync(backup, installDir);
      throw err;
    }
    if (hadInstall) {
      try {
        preserveUnknownFiles(backup, installDir);
      } catch (err) {
        throw new Error(
          `Riftor was updated, but some extra files could not be restored from ${backup} ` +
            `(${err instanceof Error ? err.message : String(err)}). The backup was kept; ` +
            "move anything you need from it into the install directory manually.",
        );
      }
      rmSync(backup, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
    releaseLock();
  }
}

/** The formula in Riftor's repository, which people add as a tap. */
const HOMEBREW_FORMULA = "amanverasia/riftor/riftor";

async function upgradeWithHomebrew(
  binary: string,
  expectedVersion: string,
  deps: SelfUpdateDeps,
  log: (line: string) => void,
): Promise<void> {
  if (!deps.which("brew")) throw new Error("This Riftor was installed with Homebrew, but `brew` is not on PATH.");
  log(`Upgrading with Homebrew: brew update && brew upgrade ${HOMEBREW_FORMULA}`);
  // Homebrew looks for new versions only once a day by itself. If this fails, it may be because of another tap.
  await deps.runInherit(["brew", "update"]);
  const code = await deps.runInherit(["brew", "upgrade", HOMEBREW_FORMULA]);
  if (code !== 0) throw new Error(`brew upgrade ${HOMEBREW_FORMULA} failed (exit ${code}).`);

  // The formula is updated a little after the release. Until then, Homebrew succeeds without doing anything.
  const linked = join(binary.slice(0, binary.indexOf("/Cellar/")), "opt/riftor/bin/riftor");
  const { stdout } = await deps.run([linked, "--version"]);
  const installed = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0];
  if (!installed || compareVersions(installed, expectedVersion) < 0) {
    throw new Error(`Homebrew doesn't have Riftor ${expectedVersion} yet. Please try again later.`);
  }
}

/**
 * Updates a standalone (Homebrew or installer-script) install to the latest
 * release. Never downgrades. `RIFTOR_VERSION`, `RIFTOR_REPO` and
 * `RIFTOR_RELEASE_BASE_URL` override the target the same way they do for
 * install.sh.
 */
export async function runStandaloneUpdate(
  install: StandaloneInstall,
  options: SelfUpdateOptions,
  overrides: Partial<SelfUpdateDeps> = {},
): Promise<SelfUpdateResult> {
  const deps: SelfUpdateDeps = { ...defaultDeps, ...overrides };
  const log = options.log ?? (() => {});
  const repo = deps.env.RIFTOR_REPO?.trim() || "amanverasia/riftor";
  const pinned = deps.env.RIFTOR_VERSION?.trim();

  log("Checking for the latest Riftor release…");
  const tag = pinned ? normalizeTag(pinned) : await withRetries(() => resolveLatestTag(repo, deps), deps, log);
  const latestVersion = tag.slice(1);
  const baseUrl = deps.env.RIFTOR_RELEASE_BASE_URL?.trim().replace(/\/+$/, "") ||
    `https://github.com/${repo}/releases/download/${tag}`;

  const base: SelfUpdateResult = {
    install,
    currentVersion: options.currentVersion,
    latestVersion,
    updateAvailable: compareVersions(latestVersion, options.currentVersion) > 0,
    updated: false,
    checkedOnly: Boolean(options.checkOnly),
  };
  if (!base.updateAvailable || options.checkOnly) return base;

  if (install.kind === "homebrew") {
    await upgradeWithHomebrew(install.binary, latestVersion, deps, log);
  } else {
    await replaceInstallerBundle(install.installDir, baseUrl, latestVersion, deps, log);
  }
  return { ...base, updated: true };
}

export function formatStandaloneUpdateResult(result: SelfUpdateResult): string {
  const how = result.install.kind === "homebrew" ? "Homebrew" : `installer (${result.install.installDir})`;
  if (!result.updateAvailable) {
    return `Riftor is already up to date (${result.currentVersion}; latest release ${result.latestVersion}). Install: ${how}.`;
  }
  if (result.checkedOnly) {
    return `Update available: ${result.currentVersion} → ${result.latestVersion} (${how}).\nRun \`riftor update\` to install it.`;
  }
  return [
    `Riftor updated: ${result.currentVersion} → ${result.latestVersion}`,
    `  Install: ${how}`,
    "",
    "Restart `riftor start` (and any `riftor node join` daemons) to run the new version.",
  ].join("\n");
}
