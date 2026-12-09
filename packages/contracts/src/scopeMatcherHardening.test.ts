import { describe, expect, test } from "bun:test";
import {
  evaluateScopeHost,
  isIpv6,
  isIpInCidr,
  matchesScopeEntry,
  normalizeHost,
  validateScopeEntries,
  type Scope,
} from "./index.ts";

function scope(inScope: string[], outOfScope: string[] = []): Scope {
  return { target: "t", inScope, outOfScope, mode: "strict" };
}

describe("IPv4-mapped IPv6", () => {
  test("matches IPv4 exact and CIDR rules in both spellings", () => {
    for (const host of ["::ffff:10.0.0.5", "::ffff:a00:5", "[::ffff:10.0.0.5]"]) {
      expect(evaluateScopeHost(host, scope(["10.0.0.0/8"])).verdict).toBe("in_scope");
      expect(evaluateScopeHost(host, scope(["10.0.0.5"])).verdict).toBe("in_scope");
      expect(evaluateScopeHost(host, scope(["10.0.0.5/32"])).verdict).toBe("in_scope");
      expect(evaluateScopeHost(host, scope(["10.0.0.5"])).verdict).toBe("in_scope");
    }
  });

  test("out-of-scope IPv4 rules catch the mapped form", () => {
    for (const host of ["::ffff:10.0.0.5", "::ffff:a00:5"]) {
      expect(evaluateScopeHost(host, scope(["10.0.0.0/8"], ["10.0.0.5"])).verdict).toBe("out_of_scope");
      expect(evaluateScopeHost(host, scope(["0.0.0.0/0"], ["10.0.0.0/24"])).verdict).toBe("out_of_scope");
    }
  });

  test("mapped entries match plain IPv4 hosts and non-matching addresses stay unlisted", () => {
    expect(matchesScopeEntry("10.0.0.5", "::ffff:a00:5")).toBe(true);
    expect(isIpInCidr("10.1.2.3", "::ffff:10.0.0.0/104")).toBe(true);
    expect(evaluateScopeHost("::ffff:11.0.0.5", scope(["10.0.0.0/8"])).verdict).toBe("unlisted");
  });
});

describe("malformed CIDR entries", () => {
  test("never become exact-host rules", () => {
    expect(matchesScopeEntry("10.10.99.0", "10.10.99.0/33")).toBe(false);
    expect(matchesScopeEntry("10.10.99.0", "10.10.99.0/")).toBe(false);
    expect(matchesScopeEntry("10.10.99.0", "10.10.99.0/2x")).toBe(false);
    expect(evaluateScopeHost("10.10.99.0", scope(["10.10.99.0/33"])).verdict).toBe("unlisted");
  });

  test("trailing comma/whitespace junk is trimmed so the out-of-scope CIDR still applies", () => {
    const s = scope(["10.0.0.0/8"], ["10.10.99.0/24,"]);
    expect(evaluateScopeHost("10.10.99.42", s).verdict).toBe("out_of_scope");
    expect(evaluateScopeHost("10.10.98.42", s).verdict).toBe("in_scope");
    expect(evaluateScopeHost("10.10.99.42", scope(["10.10.99.0/24 ;"])).verdict).toBe("in_scope");
  });

  test("validateScopeEntries flags CIDR-looking invalid entries only", () => {
    const warnings = validateScopeEntries({
      inScope: ["10.0.0.0/8", "example.com", "*.acme.test", "https://example.com/path", "example.com/path", "10.10.99.0/24,"],
      outOfScope: ["10.0.0.0/33", "2001:db8::/129", "1.2.3.4/"],
    });
    expect(warnings.map((w) => w.entry)).toEqual(["10.0.0.0/33", "2001:db8::/129", "1.2.3.4/"]);
    expect(warnings.every((w) => w.list === "outOfScope" && w.message.includes("CIDR"))).toBe(true);
  });
});

describe("normalizeHost trailing dots", () => {
  test("strips every trailing dot", () => {
    expect(normalizeHost("example.com...")).toBe("example.com");
    expect(normalizeHost("example.com..")).toBe("example.com");
    expect(normalizeHost("https://example.com....:443/x")).toBe("example.com");
    expect(evaluateScopeHost("app.example.com...", scope(["*.example.com"])).verdict).toBe("in_scope");
    expect(evaluateScopeHost("example.com...", scope([], ["example.com"])).verdict).toBe("out_of_scope");
  });
});

describe("parseIpv6 embedded IPv4", () => {
  test("rejects a dotted-quad in a non-final position", () => {
    expect(isIpv6("1.2.3.4::")).toBe(false);
    expect(isIpv6("1.2.3.4::1")).toBe(false);
    expect(isIpv6("::1.2.3.4:1")).toBe(false);
    expect(isIpv6("1:2:3:4:5:1.2.3.4:6:7")).toBe(false);
  });

  test("still accepts a dotted-quad as the final group", () => {
    expect(isIpv6("::ffff:1.2.3.4")).toBe(true);
    expect(isIpv6("::1.2.3.4")).toBe(true);
    expect(isIpv6("1:2:3:4:5:6:1.2.3.4")).toBe(true);
    expect(isIpv6("64:ff9b::192.0.2.33")).toBe(true);
  });
});
