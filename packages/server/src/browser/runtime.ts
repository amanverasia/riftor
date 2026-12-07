import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Browser runtime for `riftor_browser` / `riftor_dom_audit`.
 *
 * Probes run as a generated script inside this directory, which is why the
 * browser stack lives here instead of as a dependency of the zero-dependency
 * extension or the control plane.
 *
 * Default engine is Camoufox: a patched Firefox whose device identity is drawn
 * and spoofed in C++, so `navigator.webdriver` is false and no headless UA is
 * leaked. Plain Playwright Chromium is kept as the `engine=chromium` fallback.
 *
 * Everything runs through Bun: both installers shell out to `node`, which a
 * control-plane host does not necessarily have.
 *
 * Never fatal: agents report a missing browser with an actionable message.
 */
export interface BrowserRuntimeProvision {
  runtimeDir: string;
  ready: boolean;
  detail: string;
}

const CAMOUFOX_VERSION = "0.5.9";
const PLAYWRIGHT_CORE_VERSION = "1.49.1";

// Runs in a child bun process inside the runtime dir; static import cannot apply
// because Playwright is only present there after `bun install`.
const CHROMIUM_INSTALL_SCRIPT = [
  'const { registry } = await import("playwright-core/lib/server/registry/index.js");',
  'const exe = registry.findExecutable("chromium");',
  'if (!exe) throw new Error("Chromium is not a known Playwright browser in this version");',
  "await registry.install([exe], false, false);",
].join("\n");

/** Camoufox resolves its browser build relative to this variable, not the Playwright cache. */
function camoufoxEnv(runtimeDir: string): Record<string, string | undefined> {
  return {
    ...process.env,
    PLAYWRIGHT_BROWSERS_PATH: join(runtimeDir, "browsers"),
    XDG_CACHE_HOME: join(runtimeDir, "cache"),
  };
}

/** Stealth engine availability for a runtime directory, without installing anything. */
export function camoufoxStatus(runtimeDir: string): { ready: boolean; engine: string; detail: string } {
  const installDir = join(runtimeDir, "cache", "camoufox");
  const provisioned = existsSync(join(installDir, "browsers", "official"));
  if (provisioned) return { ready: true, engine: "camoufox", detail: "provisioned Camoufox build" };
  const systemFirefox = Bun.which("camoufox") ?? Bun.which("firefox");
  if (systemFirefox) return { ready: true, engine: "camoufox", detail: `system ${systemFirefox}` };
  return { ready: false, engine: "camoufox", detail: "run `riftor start` once to provision Camoufox, or set RIFTOR_BROWSER_DIR" };
}

export async function provisionBrowserRuntime(runtimeDir: string): Promise<BrowserRuntimeProvision> {
  // Test suites boot the control plane repeatedly; downloading browsers there is
  // wasted work and concurrent installs can corrupt the shared cache.
  if (process.env.NODE_ENV === "test" || process.env.RIFTOR_SKIP_BROWSER_PROVISION === "1") {
    return { runtimeDir, ready: false, detail: "browser provisioning skipped (test or RIFTOR_SKIP_BROWSER_PROVISION)" };
  }
  const env = camoufoxEnv(runtimeDir);
  try {
    mkdirSync(runtimeDir, { recursive: true });
    // Reconcile, do not just create: a runtime scaffolded by an older Riftor may list
    // a subset of these packages, and `bun install --no-save` follows the manifest.
    const pkgPath = join(runtimeDir, "package.json");
    const requiredDeps = { camoufox: CAMOUFOX_VERSION, "playwright-core": PLAYWRIGHT_CORE_VERSION };
    let manifest: Record<string, unknown> = {};
    if (existsSync(pkgPath)) {
      try {
        manifest = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      } catch {
        manifest = {};
      }
    }
    const declared = (manifest.dependencies ?? {}) as Record<string, string>;
    const missing = Object.entries(requiredDeps).filter(([name]) => declared[name] !== requiredDeps[name as keyof typeof requiredDeps]);
    if (!existsSync(pkgPath) || missing.length > 0) {
      writeFileSync(
        pkgPath,
        JSON.stringify(
          {
            ...manifest,
            name: "riftor-browser-runtime",
            private: true,
            type: "module",
            dependencies: { ...declared, ...requiredDeps },
          },
          null,
          2,
        ),
      );
    }
    // Two control-plane processes sharing a data dir would install into one cache.
    // Claim it atomically; a claim older than 15 minutes is treated as abandoned.
    const claimPath = join(runtimeDir, ".provisioning");
    try {
      writeFileSync(claimPath, String(process.pid), { flag: "wx" });
    } catch {
      const held = existsSync(claimPath) ? Bun.file(claimPath).lastModified : 0;
      if (held && Date.now() - held < 15 * 60_000) {
        return { runtimeDir, ready: false, detail: "browser provisioning already running in another process" };
      }
      rmSync(claimPath, { force: true });
    }
    try {
    const install = async (): Promise<string | null> => {
      const proc = Bun.spawn(["bun", "install", "--no-save"], { cwd: runtimeDir, stdout: "pipe", stderr: "pipe", env });
      if ((await proc.exited) !== 0) return `bun install failed: ${(await new Response(proc.stderr).text()).slice(0, 300)}`;
      return null;
    };
    const missingCamoufox = !existsSync(join(runtimeDir, "node_modules", "camoufox"));
    const missingPlaywright = !existsSync(join(runtimeDir, "node_modules", "playwright-core"));
    if (missingCamoufox || missingPlaywright || missing.length > 0) {
      const err = await install();
      if (err) return { runtimeDir, ready: false, detail: err };
    }

    const notes: string[] = [];
    if (!existsSync(join(runtimeDir, "cache", "camoufox", "browsers", "official"))) {
      const proc = Bun.spawn(["bun", "x", "camoufox", "fetch"], { cwd: runtimeDir, stdout: "pipe", stderr: "pipe", env });
      if ((await proc.exited) !== 0) {
        const tail = (await new Response(proc.stderr).text()).slice(-300);
        notes.push(`camoufox fetch failed: ${tail}`);
      }
    }
    if (!hasChromium(join(runtimeDir, "browsers"))) {
      const proc = Bun.spawn(["bun", "-e", CHROMIUM_INSTALL_SCRIPT], { cwd: runtimeDir, stdout: "pipe", stderr: "pipe", env });
      if ((await proc.exited) !== 0) {
        notes.push(`chromium install failed: ${(await new Response(proc.stderr).text()).slice(-300)}`);
      }
    }
    return notes.length === 0
      ? { runtimeDir, ready: true, detail: "Camoufox (default) + Playwright Chromium (fallback) ready" }
      : { runtimeDir, ready: false, detail: notes.join("; ") };
    } finally {
      rmSync(claimPath, { force: true });
    }
  } catch (error) {
    return { runtimeDir, ready: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function hasChromium(browsersDir: string): boolean {
  return existsSync(browsersDir) && Bun.spawnSync(["bash", "-c", `ls '${browsersDir}'/chromium-*/chrome-linux/chrome 2>/dev/null`]).exitCode === 0;
}

/** Fire-and-forget so control-plane boot never waits on a browser download. */
export function provisionBrowserRuntimeInBackground(runtimeDir: string): Promise<BrowserRuntimeProvision> {
  return provisionBrowserRuntime(runtimeDir).then((r) => {
    if (!r.ready) console.warn(`[riftor] browser tooling unavailable: ${r.detail}`);
    return r;
  });
}
