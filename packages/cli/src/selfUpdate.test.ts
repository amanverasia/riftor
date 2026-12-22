import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareVersions,
  detectStandaloneInstall,
  formatStandaloneUpdateResult,
  runStandaloneUpdate,
  type SelfUpdateDeps,
  type StandaloneInstall,
} from "./selfUpdate.ts";

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "riftor-self-update-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeBundle(target: string, version: string): void {
  mkdirSync(join(target, "web-dist"), { recursive: true });
  writeFileSync(join(target, "riftor"), `#!/bin/sh\necho "riftor ${version}"\n`);
  chmodSync(join(target, "riftor"), 0o755);
  writeFileSync(join(target, "riftor-extension.mjs"), `// extension ${version}\n`);
  writeFileSync(join(target, "web-dist", "index.html"), `<!-- ${version} -->\n`);
}

/** Builds a release dir like GitHub's: riftor-<os>-<arch>.tar.gz plus SHA256SUMS.txt. */
function makeRelease(version: string, opts: { corruptSum?: boolean } = {}): Map<string, Uint8Array> {
  const stem = "riftor-linux-x64";
  const src = join(dir, `release-src-${version}`);
  writeBundle(join(src, stem), version);
  const archive = join(dir, `${stem}-${version}.tar.gz`);
  const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", src, stem]);
  if (tar.exitCode !== 0) throw new Error(tar.stderr.toString());
  const bytes = new Uint8Array(readFileSync(archive));
  const sha = opts.corruptSum ? "0".repeat(64) : new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return new Map([
    [`${stem}.tar.gz`, bytes],
    ["SHA256SUMS.txt", new TextEncoder().encode(`${sha}  ${stem}.tar.gz\n`)],
  ]);
}

function fakeDeps(
  files: Map<string, Uint8Array>,
  latestTag: string,
  calls: string[],
  extra: Partial<SelfUpdateDeps> = {},
): Partial<SelfUpdateDeps> {
  return {
    platform: "linux",
    arch: "x64",
    env: {},
    retryDelayMs: 0,
    async fetch(url) {
      calls.push(`fetch ${url}`);
      if (url === "https://github.com/amanverasia/riftor/releases/latest") {
        return new Response(null, {
          status: 302,
          headers: { location: `https://github.com/amanverasia/riftor/releases/tag/${latestTag}` },
        });
      }
      const name = url.split("/").pop()!;
      const body = url.includes(`/download/${latestTag}/`) ? files.get(name) : undefined;
      return body ? new Response(body) : new Response("not found", { status: 404 });
    },
    which: (bin) => (bin === "brew" ? "/opt/homebrew/bin/brew" : null),
    ...extra,
  };
}

describe("detectStandaloneInstall", () => {
  test("recognises an installer-script bundle by its sibling assets", () => {
    const installDir = join(dir, "share", "riftor");
    writeBundle(installDir, "1.0.0");
    expect(detectStandaloneInstall(join(installDir, "riftor"))).toEqual({
      kind: "installer",
      binary: join(installDir, "riftor"),
      installDir,
    });
  });

  test("recognises a Homebrew keg, including Linuxbrew prefixes", () => {
    for (const binary of [
      "/opt/homebrew/Cellar/riftor/1.7.1/libexec/riftor",
      "/home/linuxbrew/.linuxbrew/Cellar/riftor/1.7.1/libexec/riftor",
    ]) {
      expect(detectStandaloneInstall(binary, { realpath: (p) => p, exists: () => false })).toEqual({
        kind: "homebrew",
        binary,
      });
    }
  });

  test("recognises a marked install dir even without the legacy payload trio", () => {
    const installDir = join(dir, "share", "riftor");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "riftor"), "");
    writeFileSync(join(installDir, ".riftor-install"), "marker\n");
    expect(detectStandaloneInstall(join(installDir, "riftor"))).toEqual({
      kind: "installer",
      binary: join(installDir, "riftor"),
      installDir,
    });
  });

  test("returns null when running from source under bun or a bare binary", () => {
    expect(detectStandaloneInstall("/usr/local/bin/bun", { realpath: (p) => p, exists: () => true })).toBeNull();
    const bare = join(dir, "bin");
    mkdirSync(bare);
    writeFileSync(join(bare, "riftor"), "");
    expect(detectStandaloneInstall(join(bare, "riftor"))).toBeNull();
    expect(detectStandaloneInstall(join(dir, "missing", "riftor"))).toBeNull();
  });
});

describe("compareVersions", () => {
  test("orders numerically and puts prereleases first", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("v1.7.2", "1.7.2")).toBe(0);
    expect(compareVersions("1.7.1", "1.7.2")).toBe(-1);
    expect(compareVersions("1.8.0-rc.1", "1.8.0")).toBe(-1);
  });

  test("compares prerelease identifiers per semver rules", () => {
    expect(compareVersions("1.8.0-rc.10", "1.8.0-rc.2")).toBe(1);
    expect(compareVersions("1.8.0-beta.11", "1.8.0-beta.2")).toBe(1);
    expect(compareVersions("1.8.0-alpha-1", "1.8.0-alpha-2")).toBe(-1);
    expect(compareVersions("1.8.0-alpha", "1.8.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.8.0-alpha.1", "1.8.0-alpha.beta")).toBe(-1);
    expect(compareVersions("1.0.0+build", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-rc.1+build.5", "1.0.0-rc.1")).toBe(0);
  });
});

describe("runStandaloneUpdate (installer)", () => {
  function installer(version = "1.0.0"): StandaloneInstall & { kind: "installer" } {
    const installDir = join(dir, "share", "riftor");
    writeBundle(installDir, version);
    return { kind: "installer", binary: join(installDir, "riftor"), installDir };
  }

  test("downloads, verifies and swaps in the latest release", async () => {
    const install = installer("1.0.0");
    const calls: string[] = [];
    const logs: string[] = [];
    const result = await runStandaloneUpdate(
      install,
      { currentVersion: "1.0.0", log: (l) => logs.push(l) },
      fakeDeps(makeRelease("1.1.0"), "v1.1.0", calls),
    );
    expect(result).toMatchObject({ updated: true, updateAvailable: true, latestVersion: "1.1.0" });
    expect(readFileSync(join(install.installDir, "riftor-extension.mjs"), "utf8")).toContain("1.1.0");
    expect(readFileSync(join(install.installDir, "web-dist", "index.html"), "utf8")).toContain("1.1.0");
    expect(logs.some((l) => l.startsWith("SHA-256 verified"))).toBe(true);
    // No leftover staging or backup directories next to the install.
    expect(existsSync(`${install.installDir}.tmp.${process.pid}`)).toBe(false);
    expect(existsSync(`${install.installDir}.bak.${process.pid}`)).toBe(false);
    expect(formatStandaloneUpdateResult(result)).toContain("Riftor updated: 1.0.0 → 1.1.0");
  });

  test("is a no-op when already on the latest release and never downgrades", async () => {
    const install = installer("1.1.0");
    for (const current of ["1.1.0", "1.2.0"]) {
      const calls: string[] = [];
      const result = await runStandaloneUpdate(install, { currentVersion: current }, fakeDeps(new Map(), "v1.1.0", calls));
      expect(result.updated).toBe(false);
      expect(result.updateAvailable).toBe(false);
      expect(calls).toEqual(["fetch https://github.com/amanverasia/riftor/releases/latest"]);
    }
  });

  test("--check reports without downloading", async () => {
    const install = installer("1.0.0");
    const calls: string[] = [];
    const result = await runStandaloneUpdate(
      install,
      { currentVersion: "1.0.0", checkOnly: true },
      fakeDeps(makeRelease("1.1.0"), "v1.1.0", calls),
    );
    expect(result).toMatchObject({ updateAvailable: true, updated: false, checkedOnly: true });
    expect(calls).toHaveLength(1);
    expect(formatStandaloneUpdateResult(result)).toContain("Update available: 1.0.0 → 1.1.0");
    expect(readFileSync(join(install.installDir, "riftor-extension.mjs"), "utf8")).toContain("1.0.0");
  });

  test("fails closed on a checksum mismatch and leaves the install untouched", async () => {
    const install = installer("1.0.0");
    await expect(
      runStandaloneUpdate(install, { currentVersion: "1.0.0" }, fakeDeps(makeRelease("1.1.0", { corruptSum: true }), "v1.1.0", [])),
    ).rejects.toThrow("SHA-256 checksum mismatch");
    expect(readFileSync(join(install.installDir, "riftor-extension.mjs"), "utf8")).toContain("1.0.0");
  });

  test("refuses a binary that does not report the expected version", async () => {
    const install = installer("1.0.0");
    // The archive holds a 1.0.5 build while the release claims 1.1.0.
    const files = makeRelease("1.0.5");
    await expect(
      runStandaloneUpdate(install, { currentVersion: "1.0.0" }, fakeDeps(files, "v1.1.0", [])),
    ).rejects.toThrow("did not report version 1.1.0");
    expect(readFileSync(join(install.installDir, "riftor-extension.mjs"), "utf8")).toContain("1.0.0");
  });

  test("aborts a stalled download instead of hanging and leaves the install untouched", async () => {
    const install = installer("1.0.0");
    const hanging = fakeDeps(makeRelease("1.1.0"), "v1.1.0", [], { downloadStallMs: 50 });
    const realFetch = hanging.fetch!;
    hanging.fetch = (url, init) =>
      url.endsWith(".tar.gz")
        ? new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
        : realFetch(url, init);
    await expect(runStandaloneUpdate(install, { currentVersion: "1.0.0" }, hanging)).rejects.toThrow("Download stalled");
    expect(readFileSync(join(install.installDir, "riftor-extension.mjs"), "utf8")).toContain("1.0.0");
  });

  test("tries up to five times if a connection breaks off", async () => {
    const install = installer("1.0.0");
    const calls: string[] = [];
    const logs: string[] = [];
    const deps = fakeDeps(makeRelease("1.1.0"), "v1.1.0", calls);
    const realFetch = deps.fetch!;
    // The second request works, and for the archive only the fifth.
    deps.fetch = async (url, init) => {
      const response = await realFetch(url, init);
      const attempts = calls.filter((call) => call === `fetch ${url}`).length;
      if (attempts < (url.endsWith(".tar.gz") ? 5 : 2)) throw new Error("The socket connection was closed unexpectedly");
      return response;
    };
    const update = () => runStandaloneUpdate(install, { currentVersion: "1.0.0", log: (line) => logs.push(line) }, deps);
    expect((await update()).updated).toBe(true);
    expect(calls.map((call) => call.split("/").pop())).toEqual([
      "latest", "latest", "SHA256SUMS.txt", "SHA256SUMS.txt", ...Array(5).fill("riftor-linux-x64.tar.gz"),
    ]);
    expect(logs.filter((line) => line.includes("Trying again")).at(-1)).toBe("The connection failed. Trying again (5 of 5)…");

    deps.fetch = async () => {
      throw new Error("The socket connection was closed unexpectedly");
    };
    await expect(update()).rejects.toThrow("Could not reach GitHub to check for updates");
  });

  test("doesn't try again if the server says that there is no such release", async () => {
    const calls: string[] = [];
    const deps = fakeDeps(new Map(), "v1.1.0", calls);
    await expect(runStandaloneUpdate(installer("1.0.0"), { currentVersion: "1.0.0" }, deps)).rejects.toThrow("SHA256SUMS.txt (HTTP 404)");
    expect(calls).toHaveLength(2);
  });

  test("writes the install marker and preserves unknown extra files (#327)", async () => {
    const install = installer("1.0.0"); // Legacy trio, no marker yet.
    writeFileSync(join(install.installDir, "keep.txt"), "mine\n");
    mkdirSync(join(install.installDir, "notes"), { recursive: true });
    writeFileSync(join(install.installDir, "notes", "todo.txt"), "later\n");
    writeFileSync(join(install.installDir, "web-dist", "extra.txt"), "custom\n");
    const result = await runStandaloneUpdate(
      install,
      { currentVersion: "1.0.0" },
      fakeDeps(makeRelease("1.1.0"), "v1.1.0", []),
    );
    expect(result.updated).toBe(true);
    expect(existsSync(join(install.installDir, ".riftor-install"))).toBe(true);
    expect(readFileSync(join(install.installDir, "keep.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(install.installDir, "notes", "todo.txt"), "utf8")).toBe("later\n");
    expect(readFileSync(join(install.installDir, "web-dist", "extra.txt"), "utf8")).toBe("custom\n");
    expect(readFileSync(join(install.installDir, "web-dist", "index.html"), "utf8")).toContain("1.1.0");
    expect(existsSync(`${install.installDir}.lock`)).toBe(false);
  });

  test("refuses a shared directory and an unmarked non-empty directory (#327)", async () => {
    // A legacy trio extracted into ~/.local/bin must not be swapped wholesale.
    const sharedDir = join(dir, ".local", "bin");
    writeBundle(sharedDir, "1.0.0");
    writeFileSync(join(sharedDir, "other-tool"), "not riftor\n");
    await expect(
      runStandaloneUpdate(
        { kind: "installer", binary: join(sharedDir, "riftor"), installDir: sharedDir },
        { currentVersion: "1.0.0" },
        fakeDeps(makeRelease("1.1.0"), "v1.1.0", [], { env: { HOME: dir } }),
      ),
    ).rejects.toThrow("shared directory");
    expect(readFileSync(join(sharedDir, "other-tool"), "utf8")).toBe("not riftor\n");
    expect(readFileSync(join(sharedDir, "riftor-extension.mjs"), "utf8")).toContain("1.0.0");

    const unmarkedDir = join(dir, "documents");
    mkdirSync(unmarkedDir, { recursive: true });
    writeFileSync(join(unmarkedDir, "taxes.txt"), "important\n");
    await expect(
      runStandaloneUpdate(
        { kind: "installer", binary: join(unmarkedDir, "riftor"), installDir: unmarkedDir },
        { currentVersion: "1.0.0" },
        fakeDeps(makeRelease("1.1.0"), "v1.1.0", []),
      ),
    ).rejects.toThrow("no .riftor-install marker");
    expect(readFileSync(join(unmarkedDir, "taxes.txt"), "utf8")).toBe("important\n");
  });

  test("refuses to update while another install holds the lock (#327)", async () => {
    const install = installer("1.0.0");
    mkdirSync(`${install.installDir}.lock`, { recursive: true });
    await expect(
      runStandaloneUpdate(install, { currentVersion: "1.0.0" }, fakeDeps(makeRelease("1.1.0"), "v1.1.0", [])),
    ).rejects.toThrow("in progress");
    expect(readFileSync(join(install.installDir, "riftor-extension.mjs"), "utf8")).toContain("1.0.0");
    // The other process's lock is left alone.
    expect(existsSync(`${install.installDir}.lock`)).toBe(true);
  });

  test("honours RIFTOR_VERSION and RIFTOR_RELEASE_BASE_URL like install.sh", async () => {
    const install = installer("1.0.0");
    const files = makeRelease("1.1.0");
    const calls: string[] = [];
    const deps = fakeDeps(files, "v1.1.0", calls, {
      env: { RIFTOR_VERSION: "1.1.0", RIFTOR_RELEASE_BASE_URL: "https://mirror.example/riftor/download/v1.1.0/" },
    });
    const result = await runStandaloneUpdate(install, { currentVersion: "1.0.0" }, deps);
    expect(result.updated).toBe(true);
    expect(calls.every((c) => c.startsWith("fetch https://mirror.example/riftor/download/v1.1.0/"))).toBe(true);
  });
});

describe("runStandaloneUpdate (homebrew)", () => {
  const install: StandaloneInstall = { kind: "homebrew", binary: "/opt/homebrew/Cellar/riftor/1.0.0/libexec/riftor" };

  test("upgrades the formula, and notices if Homebrew doesn't have the new version yet", async () => {
    const commands: string[] = [];
    let installed = "1.1.0";
    const update = () => runStandaloneUpdate(
      install,
      { currentVersion: "1.0.0" },
      fakeDeps(new Map(), "v1.1.0", [], {
        // Another tap that can't be reached makes `brew update` fail.
        runInherit: async (cmd) => (commands.push(cmd.join(" ")), cmd[1] === "update" ? 1 : 0),
        run: async (cmd) => (commands.push(cmd.join(" ")), { code: 0, stdout: `riftor ${installed}\n`, stderr: "" }),
      }),
    );
    expect((await update()).updated).toBe(true);
    expect(commands).toEqual([
      "brew update", "brew upgrade amanverasia/riftor/riftor", "/opt/homebrew/opt/riftor/bin/riftor --version",
    ]);

    installed = "1.0.0";
    await expect(update()).rejects.toThrow("Homebrew doesn't have Riftor 1.1.0 yet");
  });

  test("surfaces a brew failure and requires brew on PATH", async () => {
    await expect(
      runStandaloneUpdate(install, { currentVersion: "1.0.0" }, fakeDeps(new Map(), "v1.1.0", [], { runInherit: async () => 1 })),
    ).rejects.toThrow("failed (exit 1)");
    await expect(
      runStandaloneUpdate(install, { currentVersion: "1.0.0" }, fakeDeps(new Map(), "v1.1.0", [], { which: () => null })),
    ).rejects.toThrow("`brew` is not on PATH");
  });
});
