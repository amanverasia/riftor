import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoUpdateDisabledByEnv,
  findSourceRoot,
  formatUpdateResult,
  resolveSourceRoot,
  runUpdate,
  type CommandResult,
  type UpdateDeps,
} from "./update.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "riftor-cli-update-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeCheckout(version = "1.0.0"): string {
  const root = join(dir, "riftor");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "packages", "cli", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "extension"), { recursive: true });
  mkdirSync(join(root, "packages", "web"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "riftor", version }));
  return root;
}

interface FakeGitState {
  branch?: string;
  upstream?: string | null;
  head: string;
  newHead?: string;
  newVersion?: string;
  behind: number;
  ahead: number;
  dirty?: string;
  bunPath?: string | null;
  buildFails?: boolean;
}

function fakeDeps(root: string, state: FakeGitState, calls: string[]): UpdateDeps {
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  const bad = (stderr: string): CommandResult => ({ code: 1, stdout: "", stderr });

  return {
    which: (bin) => (bin === "bun" ? (state.bunPath === undefined ? "/usr/bin/bun" : state.bunPath) : null),
    exists: existsSync,
    readFile: (path) => readFileSync(path, "utf8"),
    run(cmd) {
      const line = cmd.join(" ");
      calls.push(line);
      switch (line) {
        case "git rev-parse --git-path riftor-update-pending":
          return ok(".git/riftor-update-pending\n");
        case "git rev-parse --abbrev-ref HEAD":
          return ok(`${state.branch ?? "main"}\n`);
        case "git rev-parse --abbrev-ref --symbolic-full-name @{u}":
          return state.upstream === null ? bad("fatal: no upstream configured") : ok(`${state.upstream ?? "origin/main"}\n`);
        case "git status --porcelain --untracked-files=no":
          return ok(state.dirty ?? "");
        case "git rev-parse HEAD":
          return ok(`${state.head}\n`);
        case "git fetch origin --prune":
          return ok("");
        case "git rev-list --left-right --count HEAD...origin/main":
          return ok(`${state.ahead}\t${state.behind}\n`);
        case "git merge --ff-only origin/main":
          state.head = state.newHead ?? state.head;
          state.behind = 0;
          if (state.newVersion) {
            writeFileSync(join(root, "package.json"), JSON.stringify({ name: "riftor", version: state.newVersion }));
          }
          return ok("Fast-forward\n");
        case "bun install --frozen-lockfile":
          return ok("installed\n");
        case "bun run build":
          return state.buildFails ? bad("fixture build failure") : ok("built\n");
        default:
          return bad(`unexpected command: ${line}`);
      }
    },
  };
}

describe("findSourceRoot", () => {
  test("finds the checkout from a nested package directory", () => {
    const root = makeCheckout();
    expect(findSourceRoot(join(root, "packages", "cli", "src"))).toBe(root);
  });

  test("returns null outside a Riftor checkout", () => {
    expect(findSourceRoot(dir)).toBeNull();
  });

  test("rejects an explicit --dir outside a checkout", () => {
    expect(() => resolveSourceRoot(dir, [])).toThrow(/Not a Riftor source checkout/);
  });
});

describe("autoUpdateDisabledByEnv", () => {
  test("is enabled by default and for truthy values", () => {
    expect(autoUpdateDisabledByEnv({})).toBe(false);
    expect(autoUpdateDisabledByEnv({ RIFTOR_AUTO_UPDATE: "1" })).toBe(false);
    expect(autoUpdateDisabledByEnv({ RIFTOR_AUTO_UPDATE: "true" })).toBe(false);
    expect(autoUpdateDisabledByEnv({ RIFTOR_AUTO_UPDATE: "yes" })).toBe(false);
  });

  test("accepts the documented opt-out values case-insensitively", () => {
    for (const value of ["0", "false", "off", "no", " OFF "]) {
      expect(autoUpdateDisabledByEnv({ RIFTOR_AUTO_UPDATE: value })).toBe(true);
    }
  });
});

describe("runUpdate", () => {
  test("fast-forwards, installs dependencies, builds, and reports the new version", async () => {
    const root = makeCheckout("1.0.0");
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", newHead: "bbbbbbb", behind: 2, ahead: 0, newVersion: "1.1.0" };

    const result = await runUpdate({ sourceRoot: root }, fakeDeps(root, state, calls));

    expect(result.updated).toBe(true);
    expect(result.behind).toBe(2);
    expect(result.previousVersion).toBe("1.0.0");
    expect(result.newVersion).toBe("1.1.0");
    expect(result.previousCommit).toBe("aaaaaaa");
    expect(result.newCommit).toBe("bbbbbbb");
    expect(result.dependenciesInstalled).toBe(true);
    expect(result.built).toBe(true);
    expect(calls).toContain("git merge --ff-only origin/main");
    expect(calls.indexOf("git merge --ff-only origin/main")).toBeLessThan(calls.indexOf("bun install --frozen-lockfile"));
    expect(calls.indexOf("bun install --frozen-lockfile")).toBeLessThan(calls.indexOf("bun run build"));
    expect(formatUpdateResult(result)).toContain("Restart `riftor start`");
  });

  test("--check fetches and reports without modifying the checkout", async () => {
    const root = makeCheckout("1.0.0");
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", behind: 3, ahead: 0 };

    const result = await runUpdate({ sourceRoot: root, checkOnly: true }, fakeDeps(root, state, calls));

    expect(result.checkedOnly).toBe(true);
    expect(result.updated).toBe(false);
    expect(result.behind).toBe(3);
    expect(calls).toContain("git fetch origin --prune");
    expect(calls).not.toContain("git merge --ff-only origin/main");
    expect(calls).not.toContain("bun install --frozen-lockfile");
    expect(calls).not.toContain("bun run build");
    expect(formatUpdateResult(result)).toContain("Run `riftor update`");
  });

  test("does nothing when the checkout is already up to date", async () => {
    const root = makeCheckout();
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", behind: 0, ahead: 0 };

    const result = await runUpdate({ sourceRoot: root }, fakeDeps(root, state, calls));

    expect(result.updated).toBe(false);
    expect(calls).not.toContain("git merge --ff-only origin/main");
    expect(calls).not.toContain("bun install --frozen-lockfile");
    expect(calls).not.toContain("bun run build");
    expect(formatUpdateResult(result)).toContain("already up to date");
  });

  test("refuses to pull over uncommitted tracked changes", async () => {
    const root = makeCheckout();
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", behind: 1, ahead: 0, dirty: " M packages/cli/src/index.ts\n" };

    await expect(runUpdate({ sourceRoot: root }, fakeDeps(root, state, calls))).rejects.toThrow(
      /uncommitted tracked changes[\s\S]*packages\/cli\/src\/index\.ts[\s\S]*stash/,
    );
    expect(calls).not.toContain("git merge --ff-only origin/main");
    expect(calls).not.toContain("bun install --frozen-lockfile");
  });

  test("refuses to update a diverged branch", async () => {
    const root = makeCheckout();
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", behind: 2, ahead: 1 };

    await expect(runUpdate({ sourceRoot: root }, fakeDeps(root, state, calls))).rejects.toThrow(/diverged/);
    expect(calls).not.toContain("git merge --ff-only origin/main");
  });

  test("requires an upstream and a branch", async () => {
    const root = makeCheckout();
    const detachedCalls: string[] = [];
    const noUpstreamCalls: string[] = [];

    await expect(
      runUpdate(
        { sourceRoot: root },
        fakeDeps(root, { branch: "HEAD", head: "aaaaaaa", behind: 1, ahead: 0 }, detachedCalls),
      ),
    ).rejects.toThrow(/detached HEAD/);

    await expect(
      runUpdate(
        { sourceRoot: root },
        fakeDeps(root, { upstream: null, head: "aaaaaaa", behind: 1, ahead: 0 }, noUpstreamCalls),
      ),
    ).rejects.toThrow(/has no upstream/);
  });

  test("requires Bun before changing the checkout", async () => {
    const root = makeCheckout();
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", behind: 1, ahead: 0, bunPath: null };

    await expect(runUpdate({ sourceRoot: root }, fakeDeps(root, state, calls))).rejects.toThrow(/Bun is required/);
    expect(calls).not.toContain("git merge --ff-only origin/main");
  });

  test("retries a failed rebuild when HEAD already matches the upstream", async () => {
    const root = makeCheckout();
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", newHead: "bbbbbbb", behind: 1, ahead: 0, buildFails: true };
    const deps = fakeDeps(root, state, calls);
    const pendingPath = join(root, ".git", "riftor-update-pending");

    await expect(runUpdate({ sourceRoot: root }, deps)).rejects.toThrow(/incomplete[\s\S]*fixture build failure/);
    expect(state.head).toBe("bbbbbbb");
    expect(existsSync(pendingPath)).toBe(true);
    calls.length = 0;

    await runUpdate({ sourceRoot: root, checkOnly: true }, deps);
    expect(calls).not.toContain("bun run build");
    expect(existsSync(pendingPath)).toBe(true);

    state.buildFails = false;
    const result = await runUpdate({ sourceRoot: root }, deps);
    expect(result.updated).toBe(false);
    expect(result.built).toBe(true);
    expect(calls).not.toContain("git merge --ff-only origin/main");
    expect(existsSync(pendingPath)).toBe(false);
  });

  test("rejects a second update while the first is rebuilding", async () => {
    const root = makeCheckout();
    const state: FakeGitState = { head: "aaaaaaa", newHead: "bbbbbbb", behind: 1, ahead: 0 };
    const deps = fakeDeps(root, state, []);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = runUpdate({ sourceRoot: root }, {
      ...deps,
      async run(cmd, cwd) {
        if (cmd.join(" ") === "bun run build") {
          entered.resolve();
          await release.promise;
        }
        return await deps.run(cmd, cwd);
      },
    });
    await Promise.race([entered.promise, first]);
    try {
      await expect(runUpdate({ sourceRoot: root }, deps)).rejects.toThrow(/already running/);
    } finally {
      release.resolve();
      await first;
    }
    expect(existsSync(join(root, ".git", "riftor-update-pending"))).toBe(false);
  });

  test("--no-build pulls and installs without rebuilding", async () => {
    const root = makeCheckout("1.0.0");
    const calls: string[] = [];
    const state: FakeGitState = { head: "aaaaaaa", newHead: "bbbbbbb", behind: 1, ahead: 0, newVersion: "2.0.0" };

    const result = await runUpdate({ sourceRoot: root, skipBuild: true }, fakeDeps(root, state, calls));

    expect(result.updated).toBe(true);
    expect(result.dependenciesInstalled).toBe(true);
    expect(result.built).toBe(false);
    expect(calls).toContain("bun install --frozen-lockfile");
    expect(calls).not.toContain("bun run build");
    expect(formatUpdateResult(result)).toContain("skipped (--no-build)");
  });
});
