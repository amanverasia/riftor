import { expect, test } from "bun:test";
import { defaultSharedBrowserRuntimeDir, discoverBrowserRuntime } from "./runtimeProvisioner.ts";

function fakeFs(files: Record<string, string>) {
  return {
    exists: (p: string) => p in files,
    readFile: (p: string) => {
      const v = files[p];
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    readDir: () => [],
    which: () => null,
  };
}

test("defaultSharedBrowserRuntimeDir honours RIFTOR_DATA_DIR", () => {
  expect(defaultSharedBrowserRuntimeDir({}, "/home/op")).toBe("/home/op/.riftor/browser-runtime");
  expect(defaultSharedBrowserRuntimeDir({ RIFTOR_DATA_DIR: "/data" }, "/home/op")).toBe("/data/browser-runtime");
});

test("a node daemon runtime dir falls back to the shared managed runtime from `riftor browser install`", () => {
  const exe = "/home/op/.riftor/browser-runtime/chromium-1-linux64/chrome-headless-shell";
  const fs = fakeFs({
    "/home/op/.riftor/browser-runtime/manifest.json": JSON.stringify({ executablePath: exe, version: "1.0" }),
    [exe]: "",
  });
  const rt = discoverBrowserRuntime("/home/op/.riftor-node/browser-runtime", {
    env: {},
    platform: "linux",
    arch: "x64",
    homeDir: "/home/op",
    ...fs,
  });
  expect(rt).toMatchObject({ found: true, source: "managed", executablePath: exe, version: "1.0" });
});

test("the runtime dir's own manifest wins over the shared one", () => {
  const own = "/w/browser-runtime/own/chrome-headless-shell";
  const shared = "/home/op/.riftor/browser-runtime/shared/chrome-headless-shell";
  const fs = fakeFs({
    "/w/browser-runtime/manifest.json": JSON.stringify({ executablePath: own }),
    [own]: "",
    "/home/op/.riftor/browser-runtime/manifest.json": JSON.stringify({ executablePath: shared }),
    [shared]: "",
  });
  const rt = discoverBrowserRuntime("/w/browser-runtime", { env: {}, platform: "linux", arch: "x64", homeDir: "/home/op", ...fs });
  expect(rt.executablePath).toBe(own);
});

test("a stale shared manifest is ignored", () => {
  const fs = fakeFs({
    "/home/op/.riftor/browser-runtime/manifest.json": JSON.stringify({ executablePath: "/gone/chrome" }),
  });
  const rt = discoverBrowserRuntime("/w/browser-runtime", { env: {}, platform: "linux", arch: "x64", homeDir: "/home/op", ...fs });
  expect(rt.found).toBe(false);
});
