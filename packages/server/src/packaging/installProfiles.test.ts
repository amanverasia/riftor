import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch as osArch, platform as osPlatform, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const INSTALL_SH_PATH = join(resolve(import.meta.dir, "../../../.."), "install.sh");

const tempDirs: string[] = [];
const servers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

afterAll(() => {
  for (const srv of servers) srv.stop(true);
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Stub `riftor` binaries. Each appends its argv to $STUB_LOG. */
const STUBS = {
  // A release that has `riftor browser install`.
  modern: [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "${STUB_LOG}"',
    'if [ "$1" = "help" ]; then echo "  riftor browser install [--force]"; exit 0; fi',
    'if [ "$1" = "browser" ]; then echo "Chromium 1.2.3 ready"; exit 0; fi',
    "exit 0",
  ],
  // A release from before `riftor browser`.
  legacy: ["#!/bin/sh", 'printf "%s\\n" "$*" >> "${STUB_LOG}"', 'if [ "$1" = "help" ]; then echo "riftor start"; fi', "exit 0"],
  // `riftor browser install` fails (e.g. offline).
  failing: [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "${STUB_LOG}"',
    'if [ "$1" = "help" ]; then echo "  riftor browser install [--force]"; exit 0; fi',
    'if [ "$1" = "browser" ]; then echo "network down" >&2; exit 1; fi',
    "exit 0",
  ],
} as const;

type StubName = keyof typeof STUBS;

function hostStem(): { stem: string; archiveName: string } {
  const p = osPlatform();
  const a = osArch();
  if ((p !== "darwin" && p !== "linux") || (a !== "arm64" && a !== "x64")) {
    throw new Error(`Unsupported test host: ${p}/${a}`);
  }
  const stem = `riftor-${p}-${a}`;
  return { stem, archiveName: `${stem}.tar.gz` };
}

function buildTarball(workDir: string, stem: string, stub: StubName): Uint8Array {
  const srcRoot = join(workDir, `src-${stub}`);
  const bundleDir = join(srcRoot, stem);
  mkdirSync(join(bundleDir, "web-dist"), { recursive: true });
  const binPath = join(bundleDir, "riftor");
  writeFileSync(binPath, `${STUBS[stub].join("\n")}\n`, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  writeFileSync(join(bundleDir, "riftor-extension.mjs"), "export default {};\n");
  writeFileSync(join(bundleDir, "web-dist/index.html"), "<html></html>\n");
  const out = join(workDir, `${stub}.tar.gz`);
  const res = Bun.spawnSync(["tar", "-C", srcRoot, "-czf", out, stem], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`tar failed: ${res.stderr.toString()}`);
  return readFileSync(out);
}

const fixture = (() => {
  const { stem, archiveName } = hostStem();
  const dir = makeTempDir("riftor-profile-fixture-");
  const archives = new Map<string, { bytes: Uint8Array; sums: string }>();
  for (const stub of Object.keys(STUBS) as StubName[]) {
    const bytes = buildTarball(dir, stem, stub);
    const sha = createHash("sha256").update(bytes).digest("hex");
    archives.set(stub, { bytes, sums: `${sha}  ${archiveName}\n` });
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const [, stub, file] = new URL(req.url).pathname.split("/");
      const entry = stub ? archives.get(stub) : undefined;
      if (entry && file === "SHA256SUMS.txt") return new Response(entry.sums);
      if (entry && file === archiveName) return new Response(entry.bytes);
      return new Response("Not Found", { status: 404 });
    },
  });
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.port}` };
})();

async function runInstaller(stub: StubName, extraArgs: string[], extraEnv: Record<string, string> = {}) {
  const root = makeTempDir("riftor-profile-");
  const stubLog = join(root, "stub.log");
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: root,
    TMPDIR: root,
    STUB_LOG: stubLog,
    ...extraEnv,
  };
  const proc = Bun.spawn(
    [
      "sh",
      INSTALL_SH_PATH,
      "--base-url",
      `${fixture.baseUrl}/${stub}`,
      "--install-dir",
      join(root, "share/riftor"),
      "--bin-dir",
      join(root, "bin"),
      ...extraArgs,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", env },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const calls = existsSync(stubLog) ? readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean) : [];
  return { exitCode, stdout, stderr, calls, root };
}

test("install.sh defaults to the minimal profile without a terminal and never prompts", async () => {
  const res = await runInstaller("modern", []);
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("Profile: minimal");
  expect(res.stdout).not.toContain("Choose an install profile");
  expect(res.stdout).toContain("[1/3] Downloading");
  expect(res.stdout).toContain("[3/3] Installing");
  expect(res.calls).not.toContain("browser install");
});

test("install.sh --full runs `riftor browser install` through the wrapper", async () => {
  const res = await runInstaller("modern", ["--full"]);
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("Profile: full");
  expect(res.stdout).toContain("[4/4] Setting up the Riftor Browser");
  expect(res.stdout).toContain("Chromium 1.2.3 ready");
  expect(res.calls).toContain("browser install");
  expect(res.stdout).not.toContain("Note: Chromium setup");
});

test("RIFTOR_INSTALL_PROFILE=full selects the full profile", async () => {
  const res = await runInstaller("modern", [], { RIFTOR_INSTALL_PROFILE: "full" });
  expect(res.exitCode).toBe(0);
  expect(res.calls).toContain("browser install");
});

test("--minimal overrides RIFTOR_INSTALL_PROFILE", async () => {
  const res = await runInstaller("modern", ["--minimal"], { RIFTOR_INSTALL_PROFILE: "full" });
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("Profile: minimal");
  expect(res.calls).not.toContain("browser install");
});

test("install.sh --full still succeeds on releases without `riftor browser`", async () => {
  const res = await runInstaller("legacy", ["--full"]);
  expect(res.exitCode).toBe(0);
  expect(res.calls).not.toContain("browser install");
  expect(res.stdout).toContain("cannot pre-install Chromium");
  expect(existsSync(join(res.root, "bin/riftor"))).toBe(true);
});

test("install.sh --full keeps the install when Chromium setup fails", async () => {
  const res = await runInstaller("failing", ["--full"]);
  expect(res.exitCode).toBe(0);
  expect(res.calls).toContain("browser install");
  expect(res.stdout).toContain("Riftor installed successfully!");
  expect(res.stdout).toContain("Retry with: riftor browser install");
  expect(existsSync(join(res.root, "share/riftor/riftor"))).toBe(true);
});

test("install.sh rejects an unknown install profile", async () => {
  const res = await runInstaller("modern", [], { RIFTOR_INSTALL_PROFILE: "everything" });
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toContain("Invalid install profile");
});
