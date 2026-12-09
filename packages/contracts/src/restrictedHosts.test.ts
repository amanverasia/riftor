import { describe, expect, test } from "bun:test";
import type { Scope } from "./engagement.ts";
import {
  assessPrivateHost,
  isIpExplicitlyInScope,
  isPrivateOrRestrictedHost,
  isPrivateOrRestrictedIp,
  type HostAddressResolver,
} from "./restrictedHosts.ts";

const flexScope: Scope = {
  target: "*.acme.test",
  inScope: ["*.acme.test"],
  outOfScope: ["payments.acme.test"],
  mode: "flexible",
};

describe("isPrivateOrRestrictedIp IPv4 ranges", () => {
  test("classifies loopback, RFC1918, CGNAT/Tailscale, link-local, and unspecified ranges", () => {
    for (const ip of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.0",
      "100.100.100.200",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.0.9",
      "169.254.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.255.255",
    ]) {
      expect(isPrivateOrRestrictedIp(ip), ip).toBe(true);
    }
  });

  test("does not classify public addresses just outside restricted ranges", () => {
    for (const ip of [
      "8.8.8.8",
      "1.1.1.1",
      "11.0.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "126.255.255.255",
      "128.0.0.1",
      "169.253.0.1",
      "169.255.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.0.1",
      "192.169.0.1",
    ]) {
      expect(isPrivateOrRestrictedIp(ip), ip).toBe(false);
    }
  });
});

describe("isPrivateOrRestrictedIp IPv6 ranges", () => {
  test("classifies loopback, unspecified, ULA, link-local, and site-local ranges", () => {
    for (const ip of [
      "::",
      "::1",
      "fc00::1",
      "fd00::1",
      "fdff:ffff::1",
      "fd00:ec2::254",
      "fe80::1",
      "febf:ffff::1",
      "fec0::1",
      "feff:ffff::1",
    ]) {
      expect(isPrivateOrRestrictedIp(ip), ip).toBe(true);
    }
  });

  test("does not classify public IPv6 addresses", () => {
    for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "ff02::1"]) {
      expect(isPrivateOrRestrictedIp(ip), ip).toBe(false);
    }
    // Just outside fc00::/7 (fbff) and fe80::/10 + fec0::/10 boundary neighbors.
    expect(isPrivateOrRestrictedIp("fbff::1")).toBe(false);
  });

  test("unwraps IPv4-mapped and IPv4-compatible IPv6 literals", () => {
    expect(isPrivateOrRestrictedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrRestrictedIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateOrRestrictedIp("::ffff:a9fe:a9fe")).toBe(true); // 169.254.169.254
    expect(isPrivateOrRestrictedIp("::ffff:6440:1")).toBe(true); // 100.64.0.1
    expect(isPrivateOrRestrictedIp("::ffff:808:808")).toBe(false); // 8.8.8.8
    expect(isPrivateOrRestrictedIp("::ffff:8.8.8.8")).toBe(false);
    expect(isPrivateOrRestrictedIp("::a00:1")).toBe(true); // ::10.0.0.1 compatible
    expect(isPrivateOrRestrictedIp("::808:808")).toBe(false); // ::8.8.8.8 compatible
  });
});

describe("isPrivateOrRestrictedHost", () => {
  test("flags localhost, metadata hostnames, restricted literals, and ambiguous spellings", () => {
    for (const host of [
      "localhost",
      "api.localhost",
      "http://localhost:4777/api",
      "metadata.google.internal",
      "foo.metadata.google.internal",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "100.100.100.200",
      "[::1]:8080",
      "::ffff:127.0.0.1",
      "fd00:ec2::254",
      "010.0.0.1",
      "2130706433",
      "",
    ]) {
      expect(isPrivateOrRestrictedHost(host), host).toBe(true);
    }
  });

  test("allows ordinary domains and public IP literals", () => {
    for (const host of ["example.com", "app.acme.test", "8.8.8.8", "2606:4700:4700::1111", "metadata.google.com.evil.test"]) {
      expect(isPrivateOrRestrictedHost(host), host).toBe(false);
    }
  });
});

describe("isIpExplicitlyInScope", () => {
  test("requires an exact-IP/CIDR in-scope match and honours out-of-scope exclusions", () => {
    const scope: Scope = {
      target: "lab",
      inScope: ["127.0.0.0/8", "*.acme.test"],
      outOfScope: ["127.0.0.53"],
      mode: "flexible",
    };
    expect(isIpExplicitlyInScope("127.0.0.1", scope)).toBe(true);
    expect(isIpExplicitlyInScope("127.0.0.53", scope)).toBe(false);
    expect(isIpExplicitlyInScope("10.0.0.1", scope)).toBe(false);
    expect(isIpExplicitlyInScope("127.0.0.1", null)).toBe(false);
    // A domain entry alone never approves a bare IP.
    expect(isIpExplicitlyInScope("127.0.0.1", flexScope)).toBe(false);
  });
});

describe("assessPrivateHost", () => {
  const rebindingResolver: HostAddressResolver = async (hostname) =>
    hostname === "sneaky.acme.test" ? ["127.0.0.1"] : ["93.184.215.14"];

  test("blocks DNS rebinding: in-scope hostname resolving to loopback requires confirmation", async () => {
    const assessment = await assessPrivateHost("sneaky.acme.test", flexScope, rebindingResolver);
    expect(assessment.literalRestricted).toBe(false);
    expect(assessment.literalExplicitlyInScope).toBe(true);
    expect(assessment.resolvedAddresses).toEqual(["127.0.0.1"]);
    expect(assessment.unapprovedRestrictedAddresses).toEqual(["127.0.0.1"]);
    expect(assessment.requiresOperatorConfirmation).toBe(true);
    expect(assessment.reason).toContain("127.0.0.1");
  });

  test("approves a private resolution when the IP/CIDR itself is explicitly in-scope", async () => {
    const scope: Scope = { ...flexScope, inScope: ["*.acme.test", "127.0.0.0/8"] };
    const assessment = await assessPrivateHost("sneaky.acme.test", scope, rebindingResolver);
    expect(assessment.requiresOperatorConfirmation).toBe(false);
  });

  test("flags mixed A/AAAA answers where any record is restricted (checks ALL records)", async () => {
    const mixed: HostAddressResolver = async () => ["93.184.215.14", "::1", "169.254.169.254"];
    const assessment = await assessPrivateHost("mixed.acme.test", flexScope, mixed);
    expect(assessment.requiresOperatorConfirmation).toBe(true);
    expect(assessment.unapprovedRestrictedAddresses).toEqual(["::1", "169.254.169.254"]);
  });

  test("allows public resolutions and literal public IPs without confirmation", async () => {
    const domain = await assessPrivateHost("app.acme.test", flexScope, rebindingResolver);
    expect(domain.requiresOperatorConfirmation).toBe(false);
    expect(domain.resolutionFailed).toBe(false);

    const literal = await assessPrivateHost("8.8.8.8", flexScope, rebindingResolver);
    expect(literal.resolvedAddresses).toEqual(["8.8.8.8"]);
    expect(literal.requiresOperatorConfirmation).toBe(false);
  });

  test("requires confirmation for restricted literals not explicitly in-scope, allows listed lab hosts", async () => {
    const blocked = await assessPrivateHost("100.64.0.1", flexScope);
    expect(blocked.literalRestricted).toBe(true);
    expect(blocked.requiresOperatorConfirmation).toBe(true);

    const labScope: Scope = {
      target: "127.0.0.1",
      inScope: ["127.0.0.0/8"],
      outOfScope: [],
      mode: "flexible",
    };
    const allowed = await assessPrivateHost("127.0.0.1", labScope);
    expect(allowed.requiresOperatorConfirmation).toBe(false);

    const localhostScope: Scope = {
      target: "localhost",
      inScope: ["localhost"],
      outOfScope: [],
      mode: "flexible",
    };
    const localhost = await assessPrivateHost("localhost", localhostScope, async () => ["127.0.0.1"]);
    expect(localhost.requiresOperatorConfirmation).toBe(false);
  });

  test("never approves a private resolution matched by an out-of-scope CIDR, even if also in-scope", async () => {
    const scope: Scope = {
      target: "*.acme.test",
      inScope: ["*.acme.test", "10.0.0.0/8"],
      outOfScope: ["10.9.0.0/16"],
      mode: "flexible",
    };
    const resolver: HostAddressResolver = async () => ["10.9.9.9"];
    const assessment = await assessPrivateHost("app.acme.test", scope, resolver);
    expect(assessment.outOfScopeResolvedAddresses).toEqual(["10.9.9.9"]);
    expect(assessment.requiresOperatorConfirmation).toBe(true);
  });

  test("fails open on the resolved dimension when the resolver throws or times out", async () => {
    const throwing: HostAddressResolver = async () => {
      throw new Error("ENOTFOUND");
    };
    const thrown = await assessPrivateHost("app.acme.test", flexScope, throwing);
    expect(thrown.resolutionFailed).toBe(true);
    expect(thrown.requiresOperatorConfirmation).toBe(false);

    const hanging: HostAddressResolver = () => new Promise<readonly string[]>(() => {});
    const timedOut = await assessPrivateHost("app.acme.test", flexScope, hanging, { timeoutMs: 20 });
    expect(timedOut.resolutionFailed).toBe(true);
    expect(timedOut.requiresOperatorConfirmation).toBe(false);
  });

  test("with no scope, restricted literals and private resolutions require confirmation", async () => {
    const literal = await assessPrivateHost("169.254.169.254", null);
    expect(literal.requiresOperatorConfirmation).toBe(true);

    const resolved = await assessPrivateHost("sneaky.acme.test", null, rebindingResolver);
    expect(resolved.requiresOperatorConfirmation).toBe(true);
    expect(resolved.unapprovedRestrictedAddresses).toEqual(["127.0.0.1"]);
  });

  test("does not invoke the resolver for IP-literal hosts", async () => {
    let calls = 0;
    const resolver: HostAddressResolver = async () => {
      calls += 1;
      return ["8.8.8.8"];
    };
    await assessPrivateHost("10.0.0.5", flexScope, resolver);
    expect(calls).toBe(0);
  });
});
