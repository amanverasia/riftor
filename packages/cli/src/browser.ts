import { resolve } from "node:path";
import { flagBool, flagStr } from "./args.ts";
import type { BrowserInstallProgress } from "@riftor/contracts";
import {
  defaultSharedBrowserRuntimeDir,
  type DiscoveredBrowserRuntime,
  discoverBrowserRuntime,
  installManagedChromium,
} from "@riftor/server";
import { assertKnownFlags } from "./args.ts";

export const BROWSER_USAGE = "riftor browser status [--json] [--dir <path>] | riftor browser install [--force] [--dir <path>]";

export interface BrowserCommandDeps {
  env: Record<string, string | undefined>;
  discover: (runtimeDir: string) => DiscoveredBrowserRuntime;
  install: (
    runtimeDir: string,
    onProgress: (progress: BrowserInstallProgress) => void,
  ) => Promise<{ executablePath: string; version: string }>;
  out: (line: string) => void;
  /** Progress sink; receives partial lines (with `\r`) when `isTty` is true. */
  progress: (chunk: string) => void;
  isTty: boolean;
}

const defaultDeps: BrowserCommandDeps = {
  env: process.env,
  discover: (dir) => discoverBrowserRuntime(dir),
  install: (dir, onProgress) => installManagedChromium(dir, { onProgress }),
  out: (line) => console.log(line),
  progress: (chunk) => process.stderr.write(chunk),
  isTty: Boolean(process.stderr.isTTY),
};

const BAR_WIDTH = 28;

/** Renders `[########------------]  45%  detail` for a terminal progress line. */
export function renderProgressBar(percent: number, detail = ""): string {
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((pct / 100) * BAR_WIDTH);
  const bar = `${"#".repeat(filled)}${"-".repeat(BAR_WIDTH - filled)}`;
  return `[${bar}] ${String(pct).padStart(3)}%${detail ? `  ${detail}` : ""}`;
}

function resolveRuntimeDir(flags: Record<string, string | boolean>, env: Record<string, string | undefined>): string {
  const dir = flagStr(flags, "dir");
  return resolve(dir || defaultSharedBrowserRuntimeDir(env));
}

function describeRuntime(rt: DiscoveredBrowserRuntime): string {
  return `${rt.executablePath}${rt.version ? ` (${rt.version})` : ""} [${rt.source}]`;
}

export async function runBrowserCommand(
  args: string[],
  flags: Record<string, string | boolean>,
  overrides: Partial<BrowserCommandDeps> = {},
): Promise<number> {
  const deps: BrowserCommandDeps = { ...defaultDeps, ...overrides };
  const sub = args[0] || "status";
  const runtimeDir = resolveRuntimeDir(flags, deps.env);

  if (sub === "status") {
    assertKnownFlags(flags, ["json", "dir"], "riftor browser status [--json] [--dir <path>]");
    const rt = deps.discover(runtimeDir);
    if (flagBool(flags, "json")) {
      deps.out(JSON.stringify({ runtimeDir, ...rt }, null, 2));
      return 0;
    }
    if (rt.found) {
      deps.out(`Browser runtime: ${describeRuntime(rt)}`);
    } else {
      deps.out("Browser runtime: not found");
      deps.out(
        rt.canInstall
          ? "  Run `riftor browser install` to download headless Chromium."
          : "  Managed install is unsupported on this platform; set RIFTOR_BROWSER_PATH to a Chromium binary.",
      );
    }
    return 0;
  }

  if (sub === "install") {
    assertKnownFlags(flags, ["force", "dir"], "riftor browser install [--force] [--dir <path>]");
    const existing = deps.discover(runtimeDir);
    if (existing.found && !flagBool(flags, "force")) {
      deps.out(`Browser runtime already available: ${describeRuntime(existing)}`);
      deps.out("  Use --force to download a managed Chromium anyway.");
      return 0;
    }
    if (!existing.canInstall) {
      throw new Error(
        "Managed Chromium install is unsupported on this platform. Install Chromium with your package manager or set RIFTOR_BROWSER_PATH.",
      );
    }

    deps.out(`Installing headless Chromium into ${runtimeDir}`);
    let lastLine = "";
    const onProgress = (p: BrowserInstallProgress) => {
      if (deps.isTty) {
        const line = renderProgressBar(p.percent ?? 0, p.detail ?? p.stage);
        // Pad over a longer previous line so no stale characters remain.
        deps.progress(`\r  ${line.padEnd(lastLine.length)}`);
        lastLine = line;
      } else {
        deps.progress(`  ${p.stage}${p.percent !== undefined ? ` ${p.percent}%` : ""}${p.detail ? `: ${p.detail}` : ""}\n`);
      }
    };
    try {
      const res = await deps.install(runtimeDir, onProgress);
      if (deps.isTty && lastLine) deps.progress("\n");
      deps.out(`Chromium ${res.version} ready: ${res.executablePath}`);
      return 0;
    } catch (err) {
      if (deps.isTty && lastLine) deps.progress("\n");
      throw err;
    }
  }

  throw new Error(`Usage: ${BROWSER_USAGE}`);
}
