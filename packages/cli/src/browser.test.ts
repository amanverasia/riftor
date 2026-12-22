import { expect, test } from "bun:test";
import type { DiscoveredBrowserRuntime } from "@riftor/server";
import { type BrowserCommandDeps, renderProgressBar, runBrowserCommand } from "./browser.ts";

function harness(runtime: DiscoveredBrowserRuntime, opts: { isTty?: boolean; installFails?: boolean } = {}) {
  const out: string[] = [];
  const progress: string[] = [];
  const installs: string[] = [];
  const deps: Partial<BrowserCommandDeps> = {
    env: { RIFTOR_DATA_DIR: "/tmp/riftor-data" },
    discover: () => runtime,
    install: async (dir, onProgress) => {
      installs.push(dir);
      onProgress({ stage: "downloading", percent: 40, detail: "Downloaded 30.0 MB" });
      if (opts.installFails) throw new Error("HTTP 503");
      onProgress({ stage: "ready", percent: 100, detail: "ready" });
      return { executablePath: `${dir}/chrome-headless-shell`, version: "140.0.1" };
    },
    out: (line) => out.push(line),
    progress: (chunk) => progress.push(chunk),
    isTty: opts.isTty ?? false,
  };
  return { deps, out, progress, installs };
}

const NONE: DiscoveredBrowserRuntime = { found: false, source: "none", canInstall: true };
const SYSTEM: DiscoveredBrowserRuntime = {
  found: true,
  source: "system",
  executablePath: "/usr/bin/chromium",
  canInstall: true,
};

test("renderProgressBar clamps and fills proportionally", () => {
  expect(renderProgressBar(0)).toBe(`[${"-".repeat(28)}]   0%`);
  expect(renderProgressBar(100, "done")).toBe(`[${"#".repeat(28)}] 100%  done`);
  expect(renderProgressBar(150)).toContain("100%");
  expect(renderProgressBar(50)).toContain(`${"#".repeat(14)}${"-".repeat(14)}`);
});

test("browser install downloads into <RIFTOR_DATA_DIR>/browser-runtime when nothing is found", async () => {
  const h = harness(NONE);
  expect(await runBrowserCommand(["install"], {}, h.deps)).toBe(0);
  expect(h.installs).toEqual(["/tmp/riftor-data/browser-runtime"]);
  expect(h.out.at(-1)).toContain("Chromium 140.0.1 ready");
  expect(h.progress.join("")).toContain("downloading 40%: Downloaded 30.0 MB\n");
});

test("browser install draws a single-line bar on a terminal", async () => {
  const h = harness(NONE, { isTty: true });
  await runBrowserCommand(["install"], {}, h.deps);
  expect(h.progress[0]?.startsWith("\r  [")).toBe(true);
  expect(h.progress.at(-1)).toBe("\n");
});

test("browser install skips the download when a runtime exists unless --force", async () => {
  const h = harness(SYSTEM);
  expect(await runBrowserCommand(["install"], {}, h.deps)).toBe(0);
  expect(h.installs).toHaveLength(0);
  expect(h.out[0]).toContain("already available: /usr/bin/chromium");

  const forced = harness(SYSTEM);
  await runBrowserCommand(["install"], { force: true, dir: "/opt/rt" }, forced.deps);
  expect(forced.installs).toEqual(["/opt/rt"]);
});

test("browser install fails clearly on unsupported platforms and on download errors", async () => {
  const unsupported = harness({ found: false, source: "none", canInstall: false });
  await expect(runBrowserCommand(["install"], {}, unsupported.deps)).rejects.toThrow("RIFTOR_BROWSER_PATH");

  const failing = harness(NONE, { isTty: true, installFails: true });
  await expect(runBrowserCommand(["install"], {}, failing.deps)).rejects.toThrow("HTTP 503");
  expect(failing.progress.at(-1)).toBe("\n");
});

test("browser status reports the runtime and --json includes the runtime dir", async () => {
  const h = harness(SYSTEM);
  await runBrowserCommand([], {}, h.deps);
  expect(h.out[0]).toBe("Browser runtime: /usr/bin/chromium [system]");

  const j = harness(NONE);
  await runBrowserCommand(["status"], { json: true }, j.deps);
  expect(JSON.parse(j.out[0] ?? "{}")).toMatchObject({ runtimeDir: "/tmp/riftor-data/browser-runtime", found: false });

  await expect(runBrowserCommand(["bogus"], {}, h.deps)).rejects.toThrow("Usage: riftor browser");
});

test("browser flags are validated per subcommand", async () => {
  const h = harness(NONE);
  await expect(runBrowserCommand(["install"], { json: true }, h.deps)).rejects.toThrow(
    "Unknown flag for this command: --json",
  );
  expect(h.installs).toHaveLength(0);
  await expect(runBrowserCommand(["status"], { force: true }, h.deps)).rejects.toThrow(
    "Unknown flag for this command: --force",
  );
});
