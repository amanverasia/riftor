import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installManagedChromium, type InstallBrowserOptions } from "./runtimeProvisioner.ts";

const version = "135.0.7049.42";
const platform = "linux64";
const archiveUrl = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-headless-shell-${platform}.zip`;
const fakeZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const pin = createHash("sha256").update(fakeZip).digest("hex");
let runtimeDir: string;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "riftor-chromium-integrity-"));
});

afterEach(() => {
  rmSync(runtimeDir, { recursive: true, force: true });
});

function fixture({
  url = archiveUrl,
  sha256 = pin,
  env = {},
}: { url?: string; sha256?: string | null; env?: InstallBrowserOptions["env"] } = {}) {
  const fetchImpl = mock(async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    if (input === archiveUrl) return new Response(fakeZip);
    expect(input).toBe("https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json");
    return Response.json({
      channels: {
        Stable: {
          version,
          downloads: { "chrome-headless-shell": [{ platform, url }] },
        },
      },
    });
  });
  const extractZip = mock(async (archivePath: string, destinationDir: string) => {
    expect(new Uint8Array(readFileSync(archivePath))).toEqual(fakeZip);
    writeFileSync(join(destinationDir, "chrome-headless-shell"), "test runtime");
  });
  const options: InstallBrowserOptions = {
    platform: "linux",
    arch: "x64",
    chromiumPins: sha256 === null ? {} : { [version]: { [platform]: sha256 } },
    fetchImpl,
    extractZip,
    env,
  };
  return { fetchImpl, extractZip, install: () => installManagedChromium(runtimeDir, options) };
}

test("a matching SHA-256 pin allows extraction and removes the staged archive", async () => {
  const { install, extractZip } = fixture();
  const result = await install();
  expect(result).toMatchObject({ version, platform });
  expect(extractZip).toHaveBeenCalledTimes(1);
  expect(readdirSync(runtimeDir).sort()).toEqual([`chromium-${version}-${platform}`, "manifest.json"]);
});

test("a SHA-256 mismatch removes the archive and preserves the active manifest even with the opt-in", async () => {
  const { install, extractZip } = fixture({
    sha256: "0".repeat(64),
    env: { RIFTOR_ALLOW_UNVERIFIED_CHROMIUM: "1" },
  });
  const manifestPath = join(runtimeDir, "manifest.json");
  writeFileSync(manifestPath, '{"version":"134.0.0.0"}');
  await expect(install()).rejects.toThrow("SHA-256 mismatch");
  expect(extractZip).not.toHaveBeenCalled();
  expect(readdirSync(runtimeDir)).toEqual(["manifest.json"]);
  expect(readFileSync(manifestPath, "utf8")).toBe('{"version":"134.0.0.0"}');
});

test("a missing pin blocks the archive download by default", async () => {
  const { install, fetchImpl, extractZip } = fixture({ sha256: null });
  await expect(install()).rejects.toThrow(/No trusted SHA-256 pin.*RIFTOR_ALLOW_UNVERIFIED_CHROMIUM=1/);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(extractZip).not.toHaveBeenCalled();
  expect(readdirSync(runtimeDir)).toEqual([]);
});

test("an invalid pin blocks the archive download even with the opt-in", async () => {
  const { install, fetchImpl, extractZip } = fixture({
    sha256: "",
    env: { RIFTOR_ALLOW_UNVERIFIED_CHROMIUM: "1" },
  });
  await expect(install()).rejects.toThrow("Invalid SHA-256 pin");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(extractZip).not.toHaveBeenCalled();
});

test("the explicit opt-in allows an unpinned download and emits a warning", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { install, extractZip } = fixture({
      sha256: null,
      env: { RIFTOR_ALLOW_UNVERIFIED_CHROMIUM: "1" },
    });
    await install();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("without SHA-256 verification"));
    expect(extractZip).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test.each([
  archiveUrl.replace("https:", "http:"),
  archiveUrl.replace("storage.googleapis.com", "storage.googleapis.com.example.test"),
  archiveUrl.replace("chrome-for-testing-public", "another-bucket"),
  archiveUrl.replace(version, "134.0.0.0"),
])("rejects an unexpected archive URL even with the opt-in (%s)", async (url) => {
  const { install, fetchImpl, extractZip } = fixture({
    url,
    sha256: null,
    env: { RIFTOR_ALLOW_UNVERIFIED_CHROMIUM: "1" },
  });
  await expect(install()).rejects.toThrow("Unexpected Chromium archive URL");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(extractZip).not.toHaveBeenCalled();
});

test("by default installs the pinned version straight from Google Storage without the moving Stable metadata", async () => {
  const { CHROMIUM_PINS, PINNED_CHROMIUM_VERSION } = await import("./chromiumPins.ts");
  const pinnedUrl = `https://storage.googleapis.com/chrome-for-testing-public/${PINNED_CHROMIUM_VERSION}/${platform}/chrome-headless-shell-${platform}.zip`;
  const seen: string[] = [];
  const fetchImpl = mock(async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    seen.push(String(input));
    return new Response(fakeZip);
  });
  const extractZip = mock(async () => {});
  // The fake archive can't match the real pin, so the default path must fail closed on the digest.
  await expect(
    installManagedChromium(runtimeDir, { platform: "linux", arch: "x64", fetchImpl, extractZip, env: {} }),
  ).rejects.toThrow(/SHA-256 mismatch/);
  expect(seen).toEqual([pinnedUrl]);
  expect(extractZip).not.toHaveBeenCalled();
  for (const key of ["mac-arm64", "mac-x64", "linux64"] as const) {
    expect(CHROMIUM_PINS[PINNED_CHROMIUM_VERSION]?.[key]).toMatch(/^[a-f0-9]{64}$/);
  }
});

test("a pinned version with a matching digest installs without fetching metadata", async () => {
  const fetchImpl = mock(async (input: string | URL | Request) => {
    expect(String(input)).toBe(archiveUrl);
    return new Response(fakeZip);
  });
  const extractZip = mock(async (_archivePath: string, destinationDir: string) => {
    writeFileSync(join(destinationDir, "chrome-headless-shell"), "test runtime");
  });
  const result = await installManagedChromium(runtimeDir, {
    platform: "linux",
    arch: "x64",
    chromiumPins: { [version]: { [platform]: pin } },
    pinnedVersion: version,
    fetchImpl,
    extractZip,
    env: {},
  });
  expect(result).toMatchObject({ version, platform });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
