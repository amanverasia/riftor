/**
 * Live browser streamer, executed on the worker by the node daemon.
 *
 * Launches the stealth browser and writes one NDJSON line per frame to stdout:
 *   {"ts": 1700000000000, "mime": "image/jpeg", "data": "<base64>"}
 * The node forwards those lines to the control plane, which keeps the latest
 * frame for the Mission Control "Browser" tab to poll.
 *
 * Screenshots rather than CDP screencast, because Camoufox is a Firefox build and
 * Playwright exposes no screencast API there; ~1 fps is enough to watch a hunt.
 *
 * Usage: bun liveStreamer.ts <url> [engine] [width] [height] [fps]
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [url, engineArg, widthArg, heightArg, fpsArg] = process.argv.slice(2);
const engine = engineArg === "chromium" ? "chromium" : "camoufox";
const width = Number(widthArg) || 1366;
const height = Number(heightArg) || 768;
const fps = Math.max(0.5, Math.min(4, Number(fpsArg) || 1));
const runtimeDir = process.env.RIFTOR_BROWSER_DIR || join(homedir(), ".riftor", "browser-runtime");

// Camoufox resolves its build through the user cache dir; point that at the
// provisioned build so a launch never falls back to a GitHub download.
const cacheDir = join(runtimeDir, "cache");
if (existsSync(join(cacheDir, "camoufox", "browsers", "official"))) {
  process.env.XDG_CACHE_HOME = cacheDir;
}

function chromiumExecutable(): string | undefined {
  const explicit = process.env.RIFTOR_BROWSER_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const browsersDir = join(runtimeDir, "browsers");
  if (!existsSync(browsersDir)) return undefined;
  for (const entry of readdirSync(browsersDir)) {
    if (!entry.startsWith("chromium-")) continue;
    const candidate = join(browsersDir, entry, "chrome-linux", "chrome");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function launch(): Promise<{ browser: any; page: any }> {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(runtimeDir, "browsers");
  if (engine === "camoufox") {
    try {
      const { Camoufox } = await import("camoufox");
      const browser = await Camoufox({ headless: true, os: "linux", humanize: true, geoip: false });
      const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true });
      return { browser, page: await context.newPage() };
    } catch (error) {
      emit({ status: "fallback", detail: String(error instanceof Error ? error.message : error) });
    }
  }
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumExecutable(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true });
  return { browser, page: await context.newPage() };
}

const { browser, page } = await launch();
emit({ status: "started", engine, url });

try {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
} catch (error) {
  emit({ status: "error", detail: String(error instanceof Error ? error.message : error) });
}

let running = true;
const stop = async () => {
  running = false;
  await browser.close().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

const intervalMs = Math.round(1000 / fps);
for (;;) {
  if (!running) break;
  try {
    const buffer = await page.screenshot({ type: "jpeg", quality: 60 });
    emit({ ts: Date.now(), mime: "image/jpeg", data: Buffer.from(buffer).toString("base64"), url: page.url() });
  } catch (error) {
    emit({ status: "error", detail: String(error instanceof Error ? error.message : error) });
  }
  await Bun.sleep(intervalMs);
}
