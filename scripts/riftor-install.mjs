#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch as osArch, homedir, platform as osPlatform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO = "amanverasia/riftor";
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const TAG_RE = /^[A-Za-z0-9._+-]+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Maps Node/Bun platform & CPU architecture to Riftor release target identifiers.
 */
export function detectPlatform(platform = osPlatform(), arch = osArch()) {
  let mappedOs;
  if (platform === "darwin") {
    mappedOs = "darwin";
  } else if (platform === "linux") {
    mappedOs = "linux";
  } else {
    throw new Error(`Unsupported operating system: ${platform} (supported: darwin, linux)`);
  }

  let mappedArch;
  if (arch === "arm64" || arch === "aarch64") {
    mappedArch = "arm64";
  } else if (arch === "x64" || arch === "x86_64" || arch === "amd64") {
    mappedArch = "x64";
  } else {
    throw new Error(`Unsupported CPU architecture: ${arch} (supported: arm64, x64)`);
  }

  return { os: mappedOs, arch: mappedArch };
}

/**
 * Parses SHA256SUMS.txt lines into a map of normalized basename -> lowercase 64-hex hash.
 */
export function parseSha256SumsText(text) {
  const checksums = {};
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = trimmed.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS entry at line ${i + 1}: ${trimmed}`);
    }
    const hash = match[1].toLowerCase();
    const rawName = match[2].trim().replace(/^\*/, "").replace(/^\.\//, "");
    const fileName = rawName.split("/").pop()?.trim() ?? "";
    if (!fileName) {
      throw new Error(`Missing filename in SHA256SUMS entry at line ${i + 1}`);
    }
    if (checksums[fileName] && checksums[fileName] !== hash) {
      throw new Error(`Conflicting SHA-256 checksums for ${fileName}`);
    }
    checksums[fileName] = hash;
  }

  return checksums;
}

export function printHelp() {
  console.log(`Usage: riftor-install [options]

Install the standalone Riftor binary, extension bundle, and Web UI assets.

Options:
  --version <tag>       Release tag or version to install (default: latest release)
  --install-dir <dir>   Install directory (default: ~/.local/share/riftor)
  --bin-dir <dir>       Wrapper binary directory (default: ~/.local/bin)
  --base-url <url>      Custom release base URL containing SHA256SUMS.txt and tarballs
  --repo <owner/repo>   GitHub repository slug (default: ${DEFAULT_REPO})
  --dry-run             Print planned download URLs and target paths without writing files
  -h, --help            Show this help message

Environment overrides:
  RIFTOR_VERSION, RIFTOR_INSTALL_DIR, RIFTOR_BIN_DIR,
  RIFTOR_RELEASE_BASE_URL, RIFTOR_REPO`);
}

export function parseInstallArgs(argv, env = process.env) {
  const opts = {
    help: false,
    dryRun: false,
    version: env.RIFTOR_VERSION || "",
    installDir: env.RIFTOR_INSTALL_DIR || join(homedir(), ".local/share/riftor"),
    binDir: env.RIFTOR_BIN_DIR || join(homedir(), ".local/bin"),
    baseUrl: env.RIFTOR_RELEASE_BASE_URL || "",
    repo: env.RIFTOR_REPO || DEFAULT_REPO,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }

    const eqIndex = arg.indexOf("=");
    const key = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    let value;
    if (eqIndex >= 0) {
      value = arg.slice(eqIndex + 1);
    } else {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for option ${key}`);
      }
      value = next;
      i++;
    }

    if (!value) {
      throw new Error(`Missing value for option ${key}`);
    }

    if (key === "--version") {
      opts.version = value;
    } else if (key === "--install-dir") {
      opts.installDir = value;
    } else if (key === "--bin-dir") {
      opts.binDir = value;
    } else if (key === "--base-url") {
      opts.baseUrl = value;
    } else if (key === "--repo") {
      opts.repo = value;
    } else {
      throw new Error(`Unknown option: ${key} (run with --help for usage)`);
    }
  }

  return opts;
}

function quoteShellSingle(value) {
  return value.replace(/'/g, "'\\''");
}

function assertSafeTargetDir(dirPath, label) {
  const resolved = resolve(dirPath);
  if (!resolved || resolved === "/") {
    throw new Error(`Refusing invalid ${label}: ${dirPath}`);
  }
  return resolved;
}

/**
 * Downloads a file, with up to five attempts. GitHub's download server has several addresses, and on
 * some networks not all of them work. A new attempt usually gets another one.
 */
async function download(url, headers = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let problem;
    let isFinal = attempt === 5;
    try {
      const res = await fetch(url, { headers: { "User-Agent": "riftor-installer", ...headers } });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      problem = `HTTP ${res.status}`;
      isFinal ||= res.status < 500;
    } catch (err) {
      // Node only says "fetch failed". The reason is in the cause.
      problem = err.cause?.message || err.message;
    }
    if (isFinal) throw new Error(`Failed to download ${url} (${problem})`);
    console.error(`  The download failed. Trying again (${attempt + 1} of 5)`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
  }
}

async function resolveReleaseBaseUrl({ baseUrl, version, repo }) {
  if (baseUrl) {
    return {
      releaseBaseUrl: baseUrl.replace(/\/+$/, ""),
      tag: version || "custom",
    };
  }

  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid GitHub repository "${repo}" (expected owner/repo)`);
  }

  let rawVersion = version.trim();
  if (!rawVersion) {
    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    const payload = JSON.parse((await download(apiUrl, { Accept: "application/vnd.github+json" })).toString("utf8"));
    rawVersion = typeof payload?.tag_name === "string" ? payload.tag_name.trim() : "";
    if (!rawVersion) {
      throw new Error(`Could not determine latest release tag from ${apiUrl}`);
    }
  }

  if (!TAG_RE.test(rawVersion)) {
    throw new Error(`Invalid release version tag: ${rawVersion}`);
  }

  const tag = rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
  return {
    releaseBaseUrl: `https://github.com/${repo}/releases/download/${tag}`,
    tag,
  };
}

function isInPath(dirPath, pathEnv = process.env.PATH || "") {
  const target = resolve(dirPath);
  const delimiter = process.platform === "win32" ? ";" : ":";
  return pathEnv
    .split(delimiter)
    .filter(Boolean)
    .some((entry) => resolve(entry) === target);
}

/**
 * Downloads, verifies, stages, and installs the Riftor standalone release bundle.
 */
export async function installRiftor(options) {
  const { os, arch } = detectPlatform();
  const installDir = assertSafeTargetDir(options.installDir, "--install-dir");
  const binDir = assertSafeTargetDir(options.binDir, "--bin-dir");

  const { releaseBaseUrl, tag } = await resolveReleaseBaseUrl({
    baseUrl: options.baseUrl,
    version: options.version,
    repo: options.repo,
  });

  const archiveStem = `riftor-${os}-${arch}`;
  const archiveName = `${archiveStem}.tar.gz`;
  const archiveUrl = `${releaseBaseUrl}/${archiveName}`;
  const sumsUrl = `${releaseBaseUrl}/SHA256SUMS.txt`;
  const wrapperPath = join(binDir, "riftor");

  if (options.dryRun) {
    console.log("Riftor install dry run:");
    console.log(`  Target:      ${os}-${arch}`);
    console.log(`  Release:     ${tag}`);
    console.log(`  Checksums:   ${sumsUrl}`);
    console.log(`  Archive:     ${archiveUrl}`);
    console.log(`  Install dir: ${installDir}`);
    console.log(`  Wrapper bin: ${wrapperPath}`);
    return {
      dryRun: true,
      os,
      arch,
      tag,
      archiveUrl,
      sumsUrl,
      installDir,
      wrapperPath,
    };
  }

  console.log(`Installing Riftor (${os}-${arch})...`);
  console.log(`  Checksums: ${sumsUrl}`);
  console.log(`  Archive:   ${archiveUrl}`);

  const checksums = parseSha256SumsText((await download(sumsUrl)).toString("utf8"));
  const expectedSha = checksums[archiveName];
  if (!expectedSha || !SHA256_HEX_RE.test(expectedSha)) {
    throw new Error(`Checksum entry for ${archiveName} not found in SHA256SUMS.txt`);
  }

  const archiveBuffer = await download(archiveUrl);
  const actualSha = createHash("sha256").update(archiveBuffer).digest("hex").toLowerCase();

  if (actualSha !== expectedSha.toLowerCase()) {
    throw new Error(
      `SHA-256 checksum mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`,
    );
  }

  console.log(`  SHA-256:   ${actualSha} (verified)`);

  const tempRoot = mkdtempSync(join(tmpdir(), "riftor-install-"));
  let stagingDir = "";
  let backupDir = "";

  try {
    const archivePath = join(tempRoot, archiveName);
    const extractDir = join(tempRoot, "extract");
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, archiveBuffer);

    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const nestedPayload = join(extractDir, archiveStem);
    const payloadDir = existsSync(join(nestedPayload, "riftor")) ? nestedPayload : extractDir;

    const srcBinary = join(payloadDir, "riftor");
    const srcExt = join(payloadDir, "riftor-extension.mjs");
    const srcWebIndex = join(payloadDir, "web-dist", "index.html");
    const srcWebDir = join(payloadDir, "web-dist");

    if (!existsSync(srcBinary)) {
      throw new Error("Missing riftor binary in extracted archive");
    }
    if (!existsSync(srcExt)) {
      throw new Error("Missing riftor-extension.mjs in extracted archive");
    }
    if (!existsSync(srcWebIndex)) {
      throw new Error("Missing web-dist/index.html in extracted archive");
    }

    mkdirSync(dirname(installDir), { recursive: true });
    mkdirSync(binDir, { recursive: true });

    stagingDir = `${installDir}.tmp-${process.pid}`;
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });

    cpSync(srcBinary, join(stagingDir, "riftor"));
    cpSync(srcExt, join(stagingDir, "riftor-extension.mjs"));
    cpSync(srcWebDir, join(stagingDir, "web-dist"), { recursive: true });
    chmodSync(join(stagingDir, "riftor"), 0o755);

    if (existsSync(installDir)) {
      backupDir = `${installDir}.bak-${process.pid}`;
      rmSync(backupDir, { recursive: true, force: true });
      renameSync(installDir, backupDir);
    }

    try {
      renameSync(stagingDir, installDir);
      stagingDir = "";
    } catch (err) {
      if (backupDir && existsSync(backupDir)) {
        try {
          renameSync(backupDir, installDir);
        } catch {
          // Best-effort restore
        }
      }
      throw err;
    }

    if (backupDir && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
      backupDir = "";
    }

    const escapedInstallDir = quoteShellSingle(installDir);
    const wrapperContent = [
      "#!/bin/sh",
      "set -eu",
      `export RIFTOR_EXTENSION_PATH='${escapedInstallDir}/riftor-extension.mjs'`,
      `export RIFTOR_WEB_DIST='${escapedInstallDir}/web-dist'`,
      `exec '${escapedInstallDir}/riftor' "$@"`,
      "",
    ].join("\n");

    const wrapperTmp = join(binDir, `.riftor.tmp-${process.pid}`);
    writeFileSync(wrapperTmp, wrapperContent, { encoding: "utf8", mode: 0o755 });
    chmodSync(wrapperTmp, 0o755);
    renameSync(wrapperTmp, wrapperPath);

    console.log("");
    console.log("Riftor installed successfully!");
    console.log(`  Bundle:  ${installDir}`);
    console.log(`  Wrapper: ${wrapperPath}`);

    if (!isInPath(binDir)) {
      console.log("");
      console.log(`Note: ${binDir} is not in your PATH.`);
      console.log("Add it to your shell profile:");
      console.log(`  export PATH="${binDir}:$PATH"`);
    } else {
      console.log("");
      console.log("Run `riftor --help` to get started.");
    }

    return {
      dryRun: false,
      os,
      arch,
      tag,
      archiveUrl,
      sumsUrl,
      sha256: actualSha,
      installDir,
      wrapperPath,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    if (stagingDir && existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  (async () => {
    const parsed = parseInstallArgs(process.argv.slice(2));
    if (parsed.help) {
      printHelp();
      return;
    }
    await installRiftor(parsed);
  })().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
