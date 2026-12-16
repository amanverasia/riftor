import { describe, expect, test } from "bun:test";
import {
  assertKnownFlags,
  flagStr,
  parseCliArgs,
  parseDataDir,
  parseExpiresHours,
  parsePort,
  parseRole,
  parseScopeMode,
  parseTimeoutMs,
} from "./args.ts";

describe("parseCliArgs", () => {
  test("splits positionals, boolean flags and value flags", () => {
    const { positional, flags } = parseCliArgs(["share", "create", "alice", "--role", "viewer", "--tailscale"]);
    expect(positional).toEqual(["share", "create", "alice"]);
    expect(flags).toEqual({ role: "viewer", tailscale: true });
  });

  test("supports --key=value and turns missing values into true", () => {
    const { flags } = parseCliArgs(["--port=5000", "--role"]);
    expect(flags).toEqual({ port: "5000", role: true });
  });

  test("flagStr only returns string values", () => {
    expect(flagStr({ role: "viewer" }, "role")).toBe("viewer");
    expect(flagStr({ role: true }, "role")).toBeUndefined();
    expect(flagStr({}, "role")).toBeUndefined();
  });
});

describe("assertKnownFlags", () => {
  test("accepts allowed flags and --help", () => {
    expect(() => assertKnownFlags({ role: "viewer", help: true }, ["role"], "usage")).not.toThrow();
  });

  test("rejects unknown flags with the usage text", () => {
    expect(() => assertKnownFlags({ prot: "5000" }, ["port"], "riftor start")).toThrow(
      /Unknown flag.*--prot[\s\S]*riftor start/,
    );
  });

  test("rejects flags that belong to a different subcommand", () => {
    expect(() => assertKnownFlags({ out: "report.json" }, ["target"], "riftor engagements create")).toThrow(
      /--out/,
    );
  });
});

describe("parseDataDir", () => {
  test("tells a missing value from a missing flag", () => {
    expect(parseDataDir(undefined)).toBeUndefined();
    expect(parseDataDir("/srv/riftor")).toBe("/srv/riftor");
    expect(() => parseDataDir(true)).toThrow("Invalid --data-dir (missing value): expected a directory");
    for (const empty of ["", "  "]) expect(() => parseDataDir(empty)).toThrow("Invalid --data-dir");
  });
});

describe("parseRole", () => {
  test("defaults to operator", () => {
    expect(parseRole(undefined)).toBe("operator");
  });

  test("accepts every known role", () => {
    for (const role of ["admin", "operator", "viewer"] as const) {
      expect(parseRole(role)).toBe(role);
    }
  });

  test("rejects typos instead of coercing to operator", () => {
    expect(() => parseRole("viewr")).toThrow(/Invalid --role "viewr".*admin, operator, viewer/);
  });

  test("rejects a missing value", () => {
    expect(() => parseRole(true)).toThrow(/Invalid --role/);
  });
});

describe("parseExpiresHours", () => {
  test("undefined means no expiry", () => {
    expect(parseExpiresHours(undefined)).toBeUndefined();
  });

  test("accepts positive integers", () => {
    expect(parseExpiresHours("24")).toBe(24);
    expect(parseExpiresHours("168")).toBe(168);
  });

  test("rejects non-positive, fractional and non-numeric values", () => {
    for (const raw of ["abc", "-1", "0", "1.5", ""]) {
      expect(() => parseExpiresHours(raw)).toThrow(/Invalid --expires-hours/);
    }
  });

  test("rejects a missing value", () => {
    expect(() => parseExpiresHours(true)).toThrow(/Invalid --expires-hours/);
  });
});

describe("parsePort", () => {
  test("undefined stays undefined", () => {
    expect(parsePort(undefined)).toBeUndefined();
  });

  test("accepts the valid range boundaries", () => {
    expect(parsePort("1")).toBe(1);
    expect(parsePort("4777")).toBe(4777);
    expect(parsePort("65535")).toBe(65535);
  });

  test("rejects out-of-range, fractional and non-numeric values", () => {
    for (const raw of ["abc", "0", "-1", "65536", "1.5", ""]) {
      expect(() => parsePort(raw)).toThrow(/Invalid --port/);
    }
  });

  test("rejects a missing value", () => {
    expect(() => parsePort(true)).toThrow(/Invalid --port/);
  });

  test("uses the requested flag name in errors", () => {
    expect(() => parsePort("nope", "ssh-port")).toThrow(/Invalid --ssh-port/);
  });
});

describe("parseScopeMode", () => {
  test("defaults to strict", () => {
    expect(parseScopeMode(undefined)).toBe("strict");
  });

  test("accepts strict and flexible", () => {
    expect(parseScopeMode("strict")).toBe("strict");
    expect(parseScopeMode("flexible")).toBe("flexible");
  });

  test("rejects unknown modes instead of coercing to strict", () => {
    expect(() => parseScopeMode("audit")).toThrow(/Invalid --mode "audit".*strict, flexible/);
  });

  test("rejects a missing value", () => {
    expect(() => parseScopeMode(true)).toThrow(/Invalid --mode/);
  });
});

describe("parseTimeoutMs", () => {
  test("undefined means the default timeout", () => {
    expect(parseTimeoutMs(undefined)).toBeUndefined();
  });

  test("accepts whole and fractional seconds as milliseconds", () => {
    expect(parseTimeoutMs("15")).toBe(15_000);
    expect(parseTimeoutMs("0.5")).toBe(500);
  });

  test("rejects zero, negative and non-numeric values", () => {
    for (const raw of ["0", "-1", "abc", ""]) {
      expect(() => parseTimeoutMs(raw)).toThrow(/Invalid --timeout/);
    }
  });

  test("rejects a missing value", () => {
    expect(() => parseTimeoutMs(true)).toThrow(/Invalid --timeout/);
  });
});

describe("boolean flags", () => {
  test("--json and --version never consume the next argument", () => {
    const { positional, flags } = parseCliArgs(["engagements", "list", "--json", "--version"]);
    expect(positional).toEqual(["engagements", "list"]);
    expect(flags).toEqual({ json: true, version: true });
  });
});
