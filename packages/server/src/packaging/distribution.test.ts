import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { arch as osArch, platform as osPlatform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveBundledAssetPaths } from "../config.ts";
import { parseSha256Sums, renderHomebrewFormula } from "../../../../scripts/generate-homebrew-formula.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const INSTALL_SH_PATH = join(REPO_ROOT, "install.sh");
const INSTALL_MJS_PATH = join(REPO_ROOT, "scripts/riftor-install.mjs");

const V1110_CHECKSUMS = {
  "riftor-darwin-arm64.tar.gz": "a14648df48a12bec61227aab62fa310e9d07ad535c0060755979ca32dc946f7a",
  "riftor-darwin-x64.tar.gz": "f56f7e8a1b6389a8dbe5e690270b66ce67f0d5d0e33678e6a605de79da2e6e95",
  "riftor-linux-arm64.tar.gz": "85c4eab6301f8a42a740e02dfb5b43cd332a497f5d465a0dee021f28bcdb63cd",
  "riftor-linux-x64.tar.gz": "dc3be18594a0792007590ac03d02d49c4034a8da5dec053702852692e9706c01",
} as const;

const tempDirs: string[] = [];
const servers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCmd(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function getHostTarget(): { os: "darwin" | "linux"; arch: "arm64" | "x64"; stem: string; archiveName: string } {
  const p = osPlatform();
  const a = osArch();
  if (p !== "darwin" && p !== "linux") {
    throw new Error(`Unsupported test host OS: ${p}`);
  }
  if (a !== "arm64" && a !== "x64") {
    throw new Error(`Unsupported test host arch: ${a}`);
  }
  const stem = `riftor-${p}-${a}`;
  return { os: p, arch: a, stem, archiveName: `${stem}.tar.gz` };
}

function buildSyntheticTarball(workDir: string, stem: string, marker: string): Uint8Array {
  const srcRoot = join(workDir, `src-${marker}`);
  const bundleDir = join(srcRoot, stem);
  mkdirSync(join(bundleDir, "web-dist"), { recursive: true });

  const binPath = join(bundleDir, "riftor");
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      `printf "MARKER=${marker}\\nEXT=%s\\nWEB=%s\\nARGS=%s\\n" "\${RIFTOR_EXTENSION_PATH:-}" "\${RIFTOR_WEB_DIST:-}" "$*"`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
  chmodSync(binPath, 0o755);
  writeFileSync(join(bundleDir, "riftor-extension.mjs"), `// ${marker}\nexport default {};\n`, "utf8");
  writeFileSync(join(bundleDir, "web-dist/index.html"), `<html><body>${marker}</body></html>\n`, "utf8");

  const outArchive = join(workDir, `${stem}-${marker}.tar.gz`);
  const tarRes = Bun.spawnSync(["tar", "-C", srcRoot, "-czf", outArchive, stem], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tarRes.exitCode !== 0) {
    throw new Error(`tar failed: ${tarRes.stderr.toString()}`);
  }
  return readFileSync(outArchive);
}

function startFixtureServer() {
  const { stem, archiveName } = getHostTarget();
  const fixtureDir = makeTempDir("riftor-dist-fixture-");
  const validArchive = buildSyntheticTarball(fixtureDir, stem, "valid");
  const tamperedArchive = buildSyntheticTarball(fixtureDir, stem, "tampered");
  const validSha = createHash("sha256").update(validArchive).digest("hex");
  const shaSumsText = `${validSha}  ${archiveName}\n`;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/valid/SHA256SUMS.txt" || path === "/tampered/SHA256SUMS.txt") {
        return new Response(shaSumsText, { headers: { "Content-Type": "text/plain" } });
      }
      if (path === `/valid/${archiveName}`) {
        return new Response(validArchive, { headers: { "Content-Type": "application/gzip" } });
      }
      if (path === `/tampered/${archiveName}`) {
        return new Response(tamperedArchive, { headers: { "Content-Type": "application/gzip" } });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  servers.push(server);

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    archiveName,
    validSha,
  };
}

afterAll(() => {
  for (const srv of servers) {
    srv.stop(true);
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseSha256Sums handles standard formats, normalization, and validation errors", () => {
  const parsed = parseSha256Sums(`
# Comment line
${V1110_CHECKSUMS["riftor-darwin-arm64.tar.gz"].toUpperCase()}  ./riftor-darwin-arm64.tar.gz
${V1110_CHECKSUMS["riftor-darwin-x64.tar.gz"]} *dist/riftor-darwin-x64.tar.gz
${V1110_CHECKSUMS["riftor-linux-arm64.tar.gz"]}  riftor-linux-arm64.tar.gz
${V1110_CHECKSUMS["riftor-linux-x64.tar.gz"]}  riftor-linux-x64.tar.gz
`);

  expect(parsed).toEqual(V1110_CHECKSUMS);
  expect(() => parseSha256Sums("not-a-valid-hash  riftor-linux-x64.tar.gz")).toThrow();
  expect(() => parseSha256Sums(`${"a".repeat(63)}  riftor-linux-x64.tar.gz`)).toThrow();
  expect(() =>
    parseSha256Sums(
      `${"a".repeat(64)}  riftor-linux-x64.tar.gz\n${"b".repeat(64)}  riftor-linux-x64.tar.gz`,
    ),
  ).toThrow();
});

test("renderHomebrewFormula points every platform at its verified release archive", () => {
  const rendered = renderHomebrewFormula({
    version: "v1.11.0",
    repo: "amanverasia/riftor",
    checksums: { ...V1110_CHECKSUMS },
  });

  for (const [archive, sha256] of Object.entries(V1110_CHECKSUMS)) {
    expect(rendered).toContain(
      `url "https://github.com/amanverasia/riftor/releases/download/v1.11.0/${archive}"\n      sha256 "${sha256}"`,
    );
  }
  expect(rendered).toContain('license "Apache-2.0"');
  expect(
    renderHomebrewFormula({
      version: "1.11.0",
      repo: "amanverasia/riftor",
      checksums: { ...V1110_CHECKSUMS },
    }),
  ).toBe(rendered);
  expect(rendered).toContain('libexec.install "riftor", "riftor-extension.mjs", "web-dist"');
  expect(rendered).toContain('bin.install_symlink libexec/"riftor"');
  expect(rendered).toContain('shell_output("#{bin}/riftor --version")');

  expect(() =>
    renderHomebrewFormula({
      version: "1.11.0",
      checksums: {
        "riftor-darwin-arm64.tar.gz": V1110_CHECKSUMS["riftor-darwin-arm64.tar.gz"],
      },
    }),
  ).toThrow();

  expect(() =>
    renderHomebrewFormula({
      version: "1.11.0",
      checksums: {
        ...V1110_CHECKSUMS,
        "riftor-linux-x64.tar.gz": "deadbeef",
      },
    }),
  ).toThrow();

  expect(() =>
    renderHomebrewFormula({
      version: "not-semver",
      checksums: { ...V1110_CHECKSUMS },
    }),
  ).toThrow();

  const rubyBin = Bun.which("ruby");
  if (rubyBin) {
    const check = Bun.spawnSync([rubyBin, "-c", "-"], { stdin: Buffer.from(rendered), stdout: "pipe", stderr: "pipe" });
    expect(check.exitCode).toBe(0);
  }
});

test("install.sh passes POSIX syntax check, installs valid bundles, and rejects tampered tarballs", async () => {
  const syntax = await runCmd(["sh", "-n", INSTALL_SH_PATH]);
  expect(syntax.exitCode).toBe(0);

  const help = await runCmd(["sh", INSTALL_SH_PATH, "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("Usage: install.sh");

  const { baseUrl } = startFixtureServer();
  const root = makeTempDir("riftor-sh-install-");
  const installDir = join(root, "share/riftor");
  const binDir = join(root, "bin");

  const validRun = await runCmd([
    "sh",
    INSTALL_SH_PATH,
    "--base-url",
    `${baseUrl}/valid`,
    "--install-dir",
    installDir,
    "--bin-dir",
    binDir,
  ]);
  expect(validRun.exitCode).toBe(0);
  expect(existsSync(join(installDir, "riftor"))).toBe(true);
  expect(existsSync(join(installDir, "riftor-extension.mjs"))).toBe(true);
  expect(existsSync(join(installDir, "web-dist/index.html"))).toBe(true);
  expect(existsSync(join(binDir, "riftor"))).toBe(true);

  const wrapperRun = await runCmd([join(binDir, "riftor"), "--help"]);
  expect(wrapperRun.exitCode).toBe(0);
  const wrapperOut = wrapperRun.stdout;
  expect(wrapperOut).toContain("MARKER=valid");
  expect(wrapperOut).toContain(`EXT=${join(installDir, "riftor-extension.mjs")}`);
  expect(wrapperOut).toContain(`WEB=${join(installDir, "web-dist")}`);
  expect(wrapperOut).toContain("ARGS=--help");

  const tamperedInstallDir = join(root, "tampered-share/riftor");
  const tamperedBinDir = join(root, "tampered-bin");
  const tamperedRun = await runCmd([
    "sh",
    INSTALL_SH_PATH,
    "--base-url",
    `${baseUrl}/tampered`,
    "--install-dir",
    tamperedInstallDir,
    "--bin-dir",
    tamperedBinDir,
  ]);
  expect(tamperedRun.exitCode).not.toBe(0);
  expect(tamperedRun.stderr).toContain("checksum mismatch");
  expect(existsSync(tamperedInstallDir)).toBe(false);
  expect(existsSync(join(tamperedBinDir, "riftor"))).toBe(false);
});

test("scripts/riftor-install.mjs supports --dry-run, verified install, and checksum rejection", async () => {
  const { baseUrl } = startFixtureServer();
  const root = makeTempDir("riftor-mjs-install-");
  const dryInstallDir = join(root, "dry-share/riftor");
  const dryBinDir = join(root, "dry-bin");

  const runtimes = [process.execPath];
  const nodeBin = Bun.which("node");
  if (nodeBin) {
    runtimes.push(nodeBin);
  }

  for (const runtime of runtimes) {
    const dryRun = await runCmd([
      runtime,
      INSTALL_MJS_PATH,
      "--dry-run",
      "--base-url",
      `${baseUrl}/valid`,
      "--install-dir",
      dryInstallDir,
      "--bin-dir",
      dryBinDir,
    ]);
    expect(dryRun.exitCode).toBe(0);
    const dryOut = dryRun.stdout;
    expect(dryOut).toContain(`${baseUrl}/valid`);
    expect(dryOut).toContain(dryInstallDir);
    expect(existsSync(dryInstallDir)).toBe(false);
    expect(existsSync(join(dryBinDir, "riftor"))).toBe(false);
  }

  const installDir = join(root, "real-share/riftor");
  const binDir = join(root, "real-bin");
  const validRun = await runCmd([
    process.execPath,
    INSTALL_MJS_PATH,
    "--base-url",
    `${baseUrl}/valid`,
    "--install-dir",
    installDir,
    "--bin-dir",
    binDir,
  ]);
  expect(validRun.exitCode).toBe(0);

  const wrapperRun = await runCmd([join(binDir, "riftor"), "--help"]);
  expect(wrapperRun.exitCode).toBe(0);
  expect(wrapperRun.stdout).toContain(`EXT=${join(installDir, "riftor-extension.mjs")}`);
  expect(wrapperRun.stdout).toContain(`WEB=${join(installDir, "web-dist")}`);

  const tamperedInstallDir = join(root, "tampered-share/riftor");
  const tamperedBinDir = join(root, "tampered-bin");
  const tamperedRun = await runCmd([
    process.execPath,
    INSTALL_MJS_PATH,
    "--base-url",
    `${baseUrl}/tampered`,
    "--install-dir",
    tamperedInstallDir,
    "--bin-dir",
    tamperedBinDir,
  ]);
  expect(tamperedRun.exitCode).not.toBe(0);
  expect(tamperedRun.stderr).toContain("checksum mismatch");
  expect(existsSync(tamperedInstallDir)).toBe(false);
  expect(existsSync(join(tamperedBinDir, "riftor"))).toBe(false);
});

describe.each([
  ["install.sh", ["sh", INSTALL_SH_PATH]],
  ["riftor-install.mjs", [process.execPath, INSTALL_MJS_PATH]],
])("dedicated install directory (#327), %s", (_name, command) => {
  test("refuses a non-empty unmarked directory and leaves it untouched", async () => {
    const { baseUrl } = startFixtureServer();
    const root = makeTempDir("riftor-unmarked-");
    const installDir = join(root, "documents");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "taxes.txt"), "important\n");

    const result = await runCmd([
      ...command,
      "--base-url",
      `${baseUrl}/valid`,
      "--install-dir",
      installDir,
      "--bin-dir",
      join(root, "bin"),
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(".riftor-install");
    expect(readFileSync(join(installDir, "taxes.txt"), "utf8")).toBe("important\n");
    expect(existsSync(join(installDir, "riftor"))).toBe(false);
  });

  test("refuses a known shared directory even with a legacy payload in it", async () => {
    const { baseUrl } = startFixtureServer();
    const root = makeTempDir("riftor-shared-");
    const home = join(root, "home");
    const installDir = join(home, ".local", "bin");
    mkdirSync(join(installDir, "web-dist"), { recursive: true });
    writeFileSync(join(installDir, "riftor"), "old\n");
    writeFileSync(join(installDir, "riftor-extension.mjs"), "old\n");
    writeFileSync(join(installDir, "web-dist", "index.html"), "old\n");
    writeFileSync(join(installDir, "other-tool"), "not riftor\n");

    const result = await runCmd(
      [...command, "--base-url", `${baseUrl}/valid`, "--install-dir", installDir, "--bin-dir", join(root, "bin")],
      { env: { HOME: home } },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("shared directory");
    expect(readFileSync(join(installDir, "other-tool"), "utf8")).toBe("not riftor\n");
    expect(readFileSync(join(installDir, "riftor"), "utf8")).toBe("old\n");
  });

  test("legacy trio and marked installs keep unknown extra files and gain the marker", async () => {
    const { baseUrl } = startFixtureServer();
    const root = makeTempDir("riftor-legacy-");
    const installDir = join(root, "share/riftor");
    const binDir = join(root, "bin");
    mkdirSync(join(installDir, "web-dist"), { recursive: true });
    writeFileSync(join(installDir, "riftor"), "old\n");
    writeFileSync(join(installDir, "riftor-extension.mjs"), "old\n");
    writeFileSync(join(installDir, "web-dist", "index.html"), "old\n");
    writeFileSync(join(installDir, "keep.txt"), "mine\n");
    writeFileSync(join(installDir, ".hidden-keep"), "mine too\n");
    writeFileSync(join(installDir, "web-dist", "extra.txt"), "custom\n");

    const result = await runCmd([
      ...command,
      "--base-url",
      `${baseUrl}/valid`,
      "--install-dir",
      installDir,
      "--bin-dir",
      binDir,
    ]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(installDir, ".riftor-install"))).toBe(true);
    expect(readFileSync(join(installDir, "keep.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(installDir, ".hidden-keep"), "utf8")).toBe("mine too\n");
    expect(readFileSync(join(installDir, "web-dist", "extra.txt"), "utf8")).toBe("custom\n");
    expect(readFileSync(join(installDir, "web-dist", "index.html"), "utf8")).toContain("valid");
    expect(existsSync(`${installDir}.lock`)).toBe(false);

    // A second run over the now-marked install also preserves extras.
    const again = await runCmd([
      ...command,
      "--base-url",
      `${baseUrl}/valid`,
      "--install-dir",
      installDir,
      "--bin-dir",
      binDir,
    ]);
    expect(again.exitCode).toBe(0);
    expect(readFileSync(join(installDir, "keep.txt"), "utf8")).toBe("mine\n");
  });

  test("relative install dir with a trailing slash installs and wraps absolute paths", async () => {
    const { baseUrl } = startFixtureServer();
    const root = realpathSync(makeTempDir("riftor-relative-"));
    const result = await runCmd(
      [...command, "--base-url", `${baseUrl}/valid`, "--install-dir", "share/riftor/", "--bin-dir", "bin/"],
      { cwd: root },
    );
    expect(result.exitCode).toBe(0);
    const installDir = join(root, "share/riftor");
    expect(existsSync(join(installDir, ".riftor-install"))).toBe(true);
    const wrapperRun = await runCmd([join(root, "bin", "riftor"), "--help"]);
    expect(wrapperRun.exitCode).toBe(0);
    expect(wrapperRun.stdout).toContain(`EXT=${join(installDir, "riftor-extension.mjs")}`);
    expect(wrapperRun.stdout).toContain(`WEB=${join(installDir, "web-dist")}`);
  });
});

test("Formula/riftor.rb is what the generator writes", () => {
  const committed = readFileSync(join(REPO_ROOT, "Formula/riftor.rb"), "utf8");
  const archives = [...committed.matchAll(/\/v([^/]+)\/(riftor-[^"]+)"\s+sha256 "(\w+)"/g)];
  const checksums = Object.fromEntries(archives.map(([, , name, sha256]) => [name, sha256!]));
  expect(renderHomebrewFormula({ version: archives[0]![1]!, checksums })).toBe(committed);
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ stop: () => void server.close() });
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe.each([
  ["install.sh", ["sh", INSTALL_SH_PATH]],
  ["riftor-install.mjs", [process.execPath, INSTALL_MJS_PATH]],
])("if a connection breaks off, %s", (_name, command) => {
  async function install(baseUrl: string) {
    const root = makeTempDir("riftor-flaky-install-");
    const installDir = join(root, "share/riftor");
    const result = await runCmd([...command, "--base-url", baseUrl, "--install-dir", installDir, "--bin-dir", join(root, "bin")]);
    return { ...result, isInstalled: existsSync(join(installDir, "riftor")) };
  }

  test("tries again, but not if the server has no such file", async () => {
    const requests: string[] = [];
    const { baseUrl } = startFixtureServer();
    const address = await listen(createServer(async (req, res) => {
      requests.push(req.url!);
      const answer = await fetch(baseUrl + req.url);
      const body = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, { "Content-Length": body.length, Connection: "close" });
      // The first answer with the archive ends in the middle.
      if (requests.length === 2) res.write(body.subarray(0, body.length / 2), () => req.socket.destroy());
      else res.end(body);
    }));
    const { exitCode, stderr, isInstalled } = await install(`http://${address}/valid`);
    expect({ exitCode, isInstalled, requests: requests.length }).toEqual({ exitCode: 0, isInstalled: true, requests: 3 });
    expect(stderr).toContain("The download failed. Trying again (2 of 5)");

    expect((await install(`http://${address}/missing`)).exitCode).toBe(1);
    expect(requests.slice(3)).toEqual(["/missing/SHA256SUMS.txt"]);
  });

  test("gives up after five attempts", async () => {
    let connections = 0;
    // The connection opens, but ends before it is encrypted.
    const address = await listen(createTcpServer((socket) => {
      connections += 1;
      socket.once("data", () => socket.destroy());
    }));
    const { exitCode, stderr, isInstalled } = await install(`https://${address}`);
    expect({ exitCode, isInstalled, connections }).toEqual({ exitCode: 1, isInstalled: false, connections: 5 });
    expect(stderr).toContain("Failed to download");
  }, 15_000);
});

test("resolveBundledAssetPaths resolves symlinked binaries, adjacent assets, broken realpath, and env overrides", () => {
  const root = realpathSync(makeTempDir("riftor-asset-paths-"));
  const emptyRepoRoot = join(root, "empty-repo");
  const releaseDir = join(root, "libexec");
  const binDir = join(root, "bin");
  mkdirSync(emptyRepoRoot, { recursive: true });
  mkdirSync(join(releaseDir, "web-dist"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const targetBinary = join(releaseDir, "riftor");
  const symlinkBinary = join(binDir, "riftor");
  const bundledExt = join(releaseDir, "riftor-extension.mjs");
  const bundledWeb = join(releaseDir, "web-dist");

  writeFileSync(targetBinary, "", "utf8");
  writeFileSync(bundledExt, "", "utf8");
  symlinkSync(targetBinary, symlinkBinary);

  // Symlinked executable resolves adjacent assets via realpathSync
  const viaSymlink = resolveBundledAssetPaths(symlinkBinary, emptyRepoRoot, { env: {} });
  expect(viaSymlink.extensionBundlePath).toBe(resolve(bundledExt));
  expect(viaSymlink.webDistPath).toBe(resolve(bundledWeb));

  // Direct non-symlink executable resolves executable-adjacent assets
  const viaDirect = resolveBundledAssetPaths(targetBinary, emptyRepoRoot, { env: {} });
  expect(viaDirect.extensionBundlePath).toBe(resolve(bundledExt));
  expect(viaDirect.webDistPath).toBe(resolve(bundledWeb));

  // Throwing realpathSync falls back cleanly without crashing
  const fallback = resolveBundledAssetPaths(symlinkBinary, emptyRepoRoot, {
    env: {},
    realpath: () => {
      throw new Error("ENOENT");
    },
  });
  expect(fallback.extensionBundlePath).toBe(
    resolve(join(emptyRepoRoot, "packages/extension/dist/riftor-extension.mjs")),
  );
  expect(fallback.webDistPath).toBe(resolve(join(emptyRepoRoot, "packages/web/dist")));

  // Repo build takes precedence over bundled assets when env overrides are unset
  const builtRepoRoot = join(root, "built-repo");
  const repoExt = join(builtRepoRoot, "packages/extension/dist/riftor-extension.mjs");
  const repoWeb = join(builtRepoRoot, "packages/web/dist");
  mkdirSync(join(builtRepoRoot, "packages/extension/dist"), { recursive: true });
  mkdirSync(repoWeb, { recursive: true });
  writeFileSync(repoExt, "", "utf8");

  const fromRepo = resolveBundledAssetPaths(symlinkBinary, builtRepoRoot, { env: {} });
  expect(fromRepo.extensionBundlePath).toBe(resolve(repoExt));
  expect(fromRepo.webDistPath).toBe(resolve(repoWeb));

  // Env overrides take highest precedence
  const fromEnv = resolveBundledAssetPaths(symlinkBinary, builtRepoRoot, {
    env: {
      RIFTOR_EXTENSION_PATH: join(root, "override/ext.mjs"),
      RIFTOR_WEB_DIST: join(root, "override/web"),
    },
  });
  expect(fromEnv.extensionBundlePath).toBe(resolve(join(root, "override/ext.mjs")));
  expect(fromEnv.webDistPath).toBe(resolve(join(root, "override/web")));
});
