import { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface UpdateDeps {
  run: (cmd: string[], cwd: string, signal?: AbortSignal) => CommandResult | Promise<CommandResult>;
  which: (bin: string) => string | null;
  exists: (path: string) => boolean;
  readFile: (path: string) => string;
}

export interface UpdateOptions {
  /** A directory inside the Riftor source checkout. Defaults to searching from the cwd. */
  sourceRoot?: string;
  /** Fetch and report the pending commits without changing the checkout. */
  checkOnly?: boolean;
  /** Pull and install dependencies, but skip `bun run build`. */
  skipBuild?: boolean;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export interface UpdateResult {
  root: string;
  branch: string;
  upstream: string;
  previousCommit: string;
  newCommit: string;
  previousVersion: string;
  newVersion: string;
  behind: number;
  ahead: number;
  updated: boolean;
  checkedOnly: boolean;
  dependenciesInstalled: boolean;
  built: boolean;
}

export class PendingUpdateError extends Error {}

async function defaultRun(cmd: string[], cwd: string, signal?: AbortSignal): Promise<CommandResult> {
  signal?.throwIfAborted();
  const child = Bun.spawn(cmd, {
    cwd,
    stdin: signal ? "ignore" : "inherit",
    stdout: "pipe",
    stderr: "pipe",
    ...(signal ? { signal } : {}),
    env: signal ? { ...process.env, GIT_TERMINAL_PROMPT: "0" } : process.env,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: code ?? 1, stdout, stderr };
}

const defaultDeps: UpdateDeps = {
  run: defaultRun,
  which: (bin) => Bun.which(bin),
  exists: existsSync,
  readFile: (path) => readFileSync(path, "utf8"),
};

function readPackageVersion(root: string, readFile: UpdateDeps["readFile"]): string {
  try {
    const parsed = JSON.parse(readFile(join(root, "package.json"))) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * `RIFTOR_AUTO_UPDATE=0|false|off|no` disables the startup update check, for
 * operators who pin a checkout or run offline. Unset means enabled.
 */
export function autoUpdateDisabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = (env.RIFTOR_AUTO_UPDATE ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

/**
 * Walks up from `startDir` to the nearest Riftor source checkout: a directory
 * with a `.git` entry and a root `package.json` whose name is `riftor`.
 */
export function findSourceRoot(
  startDir: string,
  exists: UpdateDeps["exists"] = existsSync,
  readFile: UpdateDeps["readFile"] = defaultDeps.readFile,
): string | null {
  let dir = resolve(startDir);
  while (true) {
    if (exists(join(dir, ".git"))) {
      try {
        const parsed = JSON.parse(readFile(join(dir, "package.json"))) as { name?: unknown };
        if (parsed.name === "riftor") return dir;
      } catch {
        // Not a Riftor checkout; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolves the checkout to update. An explicit `--dir` must point inside one;
 * otherwise the first candidate that belongs to a checkout wins (the CLI source
 * directory first, then the current working directory for standalone binaries).
 */
export function resolveSourceRoot(
  explicitDir: string | undefined,
  candidates: readonly string[],
  exists: UpdateDeps["exists"] = existsSync,
  readFile: UpdateDeps["readFile"] = defaultDeps.readFile,
): string {
  if (explicitDir) {
    const target = resolve(explicitDir);
    const found = findSourceRoot(target, exists, readFile);
    if (!found) {
      throw new Error(
        `Not a Riftor source checkout: ${target} (expected a .git directory and a root package.json named "riftor").`,
      );
    }
    return found;
  }

  for (const candidate of candidates) {
    const found = findSourceRoot(candidate, exists, readFile);
    if (found) return found;
  }

  throw new Error(
    "Could not find a Riftor install to update: this binary is not from Homebrew or install.sh, and no " +
      "source checkout was found from the current directory. Pass --dir <path> to point at a checkout, or " +
      "reinstall with `curl -fsSL https://riftor.dev/install.sh | sh`.",
  );
}

async function requireSuccess(
  deps: UpdateDeps,
  cmd: string[],
  cwd: string,
  label: string,
  signal?: AbortSignal,
): Promise<CommandResult> {
  const result = await deps.run(cmd, cwd, signal);
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/).slice(-10).join("\n");
    throw new Error(`${label} failed (exit ${result.code})${detail ? `:\n${detail}` : ""}`);
  }
  return result;
}

function emitOutput(log: (line: string) => void, result: CommandResult): void {
  const output = result.stdout.trim();
  if (output) log(output);
}

/**
 * Updates a Riftor source checkout:
 * verify repo/branch/upstream -> fast-forward -> `bun install --frozen-lockfile` -> `bun run build`.
 *
 * The working tree must have no uncommitted tracked changes, and the branch must
 * be fast-forwardable from its upstream. Nothing here touches a standalone
 * install's files or a running control plane; a restart is required after.
 */
export async function runUpdate(options: UpdateOptions = {}, overrides: Partial<UpdateDeps> = {}): Promise<UpdateResult> {
  const deps: UpdateDeps = { ...defaultDeps, ...overrides };
  const root = options.sourceRoot
    ? resolveSourceRoot(options.sourceRoot, [], deps.exists, deps.readFile)
    : resolveSourceRoot(undefined, [process.cwd()], deps.exists, deps.readFile);

  if (options.checkOnly) return await updateCheckout(root, options, deps);

  const pendingPath = resolve(root, (await requireSuccess(
    deps, ["git", "rev-parse", "--git-path", "riftor-update-pending"], root, "Locating update state",
  )).stdout.trim());

  // Git releases its own locks before install/build. Hold a worktree-local lock
  // across all three steps, with automatic release if the updater exits.
  const lock = new Database(`${pendingPath}.sqlite`, { create: true });
  try {
    lock.run("PRAGMA busy_timeout = 0");
    try {
      lock.run("BEGIN IMMEDIATE");
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "SQLITE_BUSY") {
        throw new PendingUpdateError("A Riftor update is already running in this checkout.", { cause: err });
      }
      throw err;
    }
    return await updateCheckout(root, options, deps, pendingPath);
  } catch (err) {
    if (!(err instanceof PendingUpdateError) && deps.exists(pendingPath)) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new PendingUpdateError(
        `The Riftor update in ${root} is incomplete. Run \`riftor update\` to retry.\n${reason}`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    lock.close();
  }
}

async function updateCheckout(
  root: string,
  options: UpdateOptions,
  deps: UpdateDeps,
  pendingPath?: string,
): Promise<UpdateResult> {
  const log = options.log ?? (() => {});
  const pending = Boolean(pendingPath && deps.exists(pendingPath));

  const branchResult = await requireSuccess(
    deps,
    ["git", "rev-parse", "--abbrev-ref", "HEAD"],
    root,
    "Reading the current branch",
    options.signal,
  );
  const branch = branchResult.stdout.trim();
  if (!branch || branch === "HEAD") {
    throw new Error("The checkout is on a detached HEAD. Check out a branch that tracks an upstream first.");
  }

  const upstreamResult = await deps.run(["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], root, options.signal);
  if (upstreamResult.code !== 0 || !upstreamResult.stdout.trim()) {
    throw new Error(
      `Branch "${branch}" has no upstream. Set one with:\n  git branch --set-upstream-to=origin/${branch} ${branch}`,
    );
  }
  const upstream = upstreamResult.stdout.trim();

  if (!options.checkOnly) {
    const status = await deps.run(["git", "status", "--porcelain", "--untracked-files=no"], root);
    if (status.code !== 0) {
      throw new Error(`git status failed: ${status.stderr.trim() || status.stdout.trim()}`);
    }
    const dirty = status.stdout.trim();
    if (dirty) {
      const shown = dirty.split(/\r?\n/).slice(0, 6).join("\n");
      throw new Error(
        `Refusing to update: the working tree has uncommitted tracked changes.\n${shown}\n` +
          "Commit or stash them, then run `riftor update` again.",
      );
    }
  }

  const previousVersion = readPackageVersion(root, deps.readFile);
  const previousCommit = (await requireSuccess(
    deps,
    ["git", "rev-parse", "HEAD"],
    root,
    "Reading the current commit",
    options.signal,
  )).stdout.trim();

  const remote = upstream.includes("/") ? upstream.slice(0, upstream.indexOf("/")) : "";
  if (remote) {
    log(`Fetching ${remote}…`);
    await requireSuccess(deps, ["git", "fetch", remote, "--prune"], root, `git fetch ${remote}`, options.signal);
  }

  const counts = (await requireSuccess(
    deps,
    ["git", "rev-list", "--left-right", "--count", `HEAD...${upstream}`],
    root,
    "Comparing the checkout with its upstream",
    options.signal,
  )).stdout.trim();
  const [aheadRaw = "0", behindRaw = "0"] = counts.split(/\s+/);
  const ahead = Number.parseInt(aheadRaw, 10) || 0;
  const behind = Number.parseInt(behindRaw, 10) || 0;

  const base: UpdateResult = {
    root,
    branch,
    upstream,
    previousCommit,
    newCommit: previousCommit,
    previousVersion,
    newVersion: previousVersion,
    behind,
    ahead,
    updated: false,
    checkedOnly: Boolean(options.checkOnly),
    dependenciesInstalled: false,
    built: false,
  };

  if (!pendingPath || (behind === 0 && !pending)) return base;

  if (ahead > 0 && behind > 0) {
    throw new Error(
      `Branch "${branch}" has diverged from ${upstream}: ${ahead} local commit(s) and ${behind} upstream commit(s). ` +
        "Rebase or merge the upstream branch manually, then run `riftor update` again.",
    );
  }

  if (!deps.which("bun")) {
    throw new Error(
      "Bun is required to install dependencies and rebuild after pulling. Install Bun from https://bun.sh " +
        "or re-run with --check to only inspect.",
    );
  }

  let newCommit = previousCommit;
  if (behind > 0) {
    // Record the pending work before moving HEAD, so an interrupted build can be retried.
    if (!pending) writeFileSync(pendingPath, "", { flag: "wx" });
    log(`Fast-forwarding ${branch} to ${upstream} (${behind} commit${behind === 1 ? "" : "s"})…`);
    try {
      emitOutput(log, await requireSuccess(deps, ["git", "merge", "--ff-only", upstream], root, `git merge ${upstream}`));
    } catch (err) {
      const head = await deps.run(["git", "rev-parse", "HEAD"], root);
      if (!pending && head.code === 0 && head.stdout.trim() === previousCommit) rmSync(pendingPath);
      throw err;
    }
    newCommit = (await requireSuccess(deps, ["git", "rev-parse", "HEAD"], root, "Reading the updated commit")).stdout.trim();
  } else {
    log("Retrying the incomplete update…");
  }

  log("Installing dependencies (bun install --frozen-lockfile)…");
  emitOutput(
    log,
    await requireSuccess(deps, ["bun", "install", "--frozen-lockfile"], root, "bun install --frozen-lockfile"),
  );
  if (!options.skipBuild) {
    log("Rebuilding the extension bundle, server and Web UI…");
    emitOutput(log, await requireSuccess(deps, ["bun", "run", "build"], root, "bun run build"));
  }
  rmSync(pendingPath);

  return {
    ...base,
    newCommit,
    newVersion: readPackageVersion(root, deps.readFile),
    updated: newCommit !== previousCommit,
    dependenciesInstalled: true,
    built: !options.skipBuild,
  };
}

export function formatUpdateResult(result: UpdateResult): string {
  const short = (commit: string) => (commit ? commit.slice(0, 7) : "unknown");

  if (result.checkedOnly) {
    if (result.behind > 0) {
      return (
        `Update available: ${result.previousVersion} (${short(result.previousCommit)}) → ` +
        `${result.behind} new commit${result.behind === 1 ? "" : "s"} on ${result.upstream}.\n` +
        "Run `riftor update` to pull and rebuild."
      );
    }
    const aheadNote =
      result.ahead > 0 ? ` Local branch is ${result.ahead} commit${result.ahead === 1 ? "" : "s"} ahead.` : "";
    return `Riftor is up to date with ${result.upstream} (${result.previousVersion}, ${short(result.previousCommit)}).${aheadNote}`;
  }

  if (!result.updated && result.dependenciesInstalled) {
    return result.built ? "Completed the pending Riftor update and rebuilt the artifacts." :
      "Completed the pending Riftor dependency install (build skipped with --no-build).";
  }

  if (!result.updated) {
    const aheadNote =
      result.ahead > 0
        ? ` Local branch is ${result.ahead} commit${result.ahead === 1 ? "" : "s"} ahead of ${result.upstream}.`
        : "";
    return `Riftor is already up to date (${result.previousVersion}, ${short(result.previousCommit)}).${aheadNote}`;
  }

  return [
    `Riftor updated: ${result.previousVersion} (${short(result.previousCommit)}) → ${result.newVersion} (${short(result.newCommit)})`,
    `  Source: ${result.root}`,
    `  Branch: ${result.branch} ← ${result.upstream} (${result.behind} commit${result.behind === 1 ? "" : "s"})`,
    `  Build:  ${result.built ? "extension bundle, server and Web UI rebuilt" : "skipped (--no-build)"}`,
    "",
    "Restart `riftor start` to run the new code.",
  ].join("\n");
}
