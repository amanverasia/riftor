import { describe, expect, test } from "bun:test";
import { assertProbeParamCurlSafe, buildScopedCurlCommand, type ScopedHttpRequest } from "./index.ts";

// #333: agent-supplied body/header/cookie values must never make curl read a
// local file (`-d @file`, `-H @file`, `-b <filename>` with no `=`).

function request(overrides: Partial<ScopedHttpRequest> = {}): ScopedHttpRequest {
  return {
    url: "https://app.acme.test/api/login",
    method: "POST",
    headers: ["Content-Type: application/json"],
    ...overrides,
  };
}

describe("buildScopedCurlCommand @file guards (#333)", () => {
  test("sends an @-leading body literally via --data-raw", () => {
    const cmd = buildScopedCurlCommand(request({ body: "@/etc/passwd" }));
    expect(cmd).toContain("--data-raw '@/etc/passwd'");
    expect(cmd).not.toMatch(/(^|\s)-d(\s|$)/);
  });

  test("keeps ordinary bodies on --data-raw too", () => {
    const cmd = buildScopedCurlCommand(request({ body: '{"user":"admin"}' }));
    expect(cmd).toContain(`--data-raw '{"user":"admin"}'`);
  });

  test("refuses a header starting with @ instead of reading headers from a file", () => {
    expect(() => buildScopedCurlCommand(request({ headers: ["@/etc/passwd"] }))).toThrow(/Blocked header/);
    expect(() => buildScopedCurlCommand(request({ headers: ["  @/etc/passwd"] }))).toThrow(/Blocked header/);
  });

  test("allows @ inside a header value", () => {
    const cmd = buildScopedCurlCommand(request({ headers: ["X-Contact: admin@acme.test"] }));
    expect(cmd).toContain("-H 'X-Contact: admin@acme.test'");
  });

  test("refuses a cookie without = instead of reading it as a cookie-jar file", () => {
    expect(() => buildScopedCurlCommand(request({ cookie: "/etc/passwd" }))).toThrow(/Blocked cookie/);
    expect(() => buildScopedCurlCommand(request({ cookie: "sid" }))).toThrow(/Blocked cookie/);
  });

  test("allows name=value cookies, including @ in the value", () => {
    const cmd = buildScopedCurlCommand(request({ cookie: "sid=abc; user=admin@acme.test" }));
    expect(cmd).toContain("-b 'sid=abc; user=admin@acme.test'");
  });
});

describe("assertProbeParamCurlSafe @file guards (#362)", () => {
  test("refuses a header-location param starting with @", () => {
    expect(() => assertProbeParamCurlSafe("@/etc/passwd", "header")).toThrow(/Blocked probe header param/);
    expect(() => assertProbeParamCurlSafe("  @/etc/passwd", "header")).toThrow(/Blocked probe header param/);
  });

  test("allows ordinary header params, including @ later in the name", () => {
    expect(() => assertProbeParamCurlSafe("X-Custom", "header")).not.toThrow();
    expect(() => assertProbeParamCurlSafe("X-Contact@Home", "header")).not.toThrow();
  });

  test("refuses query/body params containing @ (data-urlencode name@filename form)", () => {
    expect(() => assertProbeParamCurlSafe("@/etc/passwd", "query")).toThrow(/Blocked probe param/);
    expect(() => assertProbeParamCurlSafe("x@/etc/passwd", "body")).toThrow(/Blocked probe param/);
  });

  test("allows plain query/body params and @ in json/cookie params", () => {
    expect(() => assertProbeParamCurlSafe("q", "query")).not.toThrow();
    expect(() => assertProbeParamCurlSafe("user@name", "json")).not.toThrow();
    expect(() => assertProbeParamCurlSafe("user@name", "cookie")).not.toThrow();
  });
});
