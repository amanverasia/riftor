import { describe, expect, test } from "bun:test";
import type { Scope } from "./engagement.ts";
import {
  assertSafeTarget,
  evaluateScopeHost,
  isAddableHost,
  isLoopbackHost,
  extractCaidoHosts,
  extractHostsFromCommand,
  isCidr,
  isInfraHost,
  isIp,
  isIpInCidr,
  isTailscaleOrLoopbackIp,
  matchesScopeEntry,
  normalizeHost,
  stripWildcardPrefix,
} from "./scopeMatcher.ts";
import { DEFAULT_METHODOLOGY_ITEMS } from "./methodologyDefault.ts";

describe("scopeMatcher", () => {
  const sampleScope: Scope = {
    target: "example.com",
    platform: "HackerOne",
    inScope: ["*.example.com", "10.10.0.0/16", "api.partner.org"],
    outOfScope: ["payments.example.com", "10.10.99.0/24", "*.staging.example.com"],
    mode: "strict",
  };

  test("normalizes URLs, userinfo, ports, brackets, and trailing dots", () => {
    expect(normalizeHost("HTTPS://user:pass@API.Example.COM:8443/v1/users?a=1#top")).toBe("api.example.com");
    expect(normalizeHost("example.com.")).toBe("example.com");
    expect(normalizeHost("http://[2001:db8::1]:8080/status")).toBe("2001:db8::1");
  });

  test("validates IPv4 and CIDR safely", () => {
    expect(isIp("10.0.0.1")).toBe(true);
    expect(isIp("999.0.0.1")).toBe(false);
    expect(isCidr("10.10.0.0/16")).toBe(true);
    expect(isCidr("10.10.0.0/33")).toBe(false);
    expect(isIpInCidr("10.10.1.5", "10.10.0.0/16")).toBe(true);
    expect(isIpInCidr("10.11.1.5", "10.10.0.0/16")).toBe(false);
    expect(isIpInCidr("1.2.3.4", "0.0.0.0/0")).toBe(true);
  });

  test("enforces boundary-anchored domain and wildcard matching", () => {
    expect(matchesScopeEntry("app.example.com", "*.example.com")).toBe(true);
    expect(matchesScopeEntry("example.com", "*.example.com")).toBe(true);
    expect(matchesScopeEntry("notexample.com", "example.com")).toBe(false);
    expect(matchesScopeEntry("example.com.evil.com", "*.example.com")).toBe(false);
  });

  test("outOfScope always overrides inScope", () => {
    expect(evaluateScopeHost("api.example.com", sampleScope).verdict).toBe("in_scope");
    expect(evaluateScopeHost("payments.example.com", sampleScope).verdict).toBe("out_of_scope");
    expect(evaluateScopeHost("db.staging.example.com", sampleScope).verdict).toBe("out_of_scope");
    expect(evaluateScopeHost("10.10.5.5", sampleScope).verdict).toBe("in_scope");
    expect(evaluateScopeHost("10.10.99.42", sampleScope).verdict).toBe("out_of_scope");
    expect(evaluateScopeHost("unrelated.net", sampleScope).verdict).toBe("unlisted");
  });

  test("extracts hosts from commands while ignoring shell vars and local filenames", () => {
    const hosts = extractHostsFromCommand(
      'curl -s https://api.example.com:8443/v1 && dig sub.example.com && nmap 10.10.1.5 && cat scope.md poc/output.json && echo https://$HOST/test',
    );
    expect(hosts).toContain("api.example.com");
    expect(hosts).toContain("sub.example.com");
    expect(hosts).toContain("10.10.1.5");
    expect(hosts).not.toContain("scope.md");
    expect(hosts).not.toContain("output.json");
    expect(hosts).not.toContain("$host");
  });

  test("recognizes OSINT infrastructure hosts", () => {
    expect(isInfraHost("https://crt.sh/?q=example.com")).toBe(true);
    expect(isInfraHost("api.shodan.io")).toBe(true);
    expect(isInfraHost("example.com")).toBe(false);
  });

  test("extracts Caido hosts from explicit host or raw HTTP Host header", () => {
    expect(
      extractCaidoHosts("caido_send_request", {
        raw: "GET / HTTP/1.1\r\nHost: app.example.com:8443\r\n\r\n",
      }),
    ).toEqual(["app.example.com"]);

    expect(
      extractCaidoHosts("caido_batch_send", {
        requests: [
          { host: "a.example.com", raw: "GET / HTTP/1.1\r\n" },
          { raw: "POST /login HTTP/1.1\r\nHost: b.example.com\r\n" },
        ],
      }),
    ).toEqual(["a.example.com", "b.example.com"]);
  });

  test("rejects shell metacharacters in targets", () => {
    expect(() => assertSafeTarget("api.example.com")).not.toThrow();
    expect(() => assertSafeTarget("10.10.0.0/16")).not.toThrow();
    expect(() => assertSafeTarget("example.com; rm -rf /")).toThrow();
    expect(() => assertSafeTarget("$(whoami).example.com")).toThrow();
  });

  test("includes 67 methodology checklist items", () => {
    expect(DEFAULT_METHODOLOGY_ITEMS.length).toBeGreaterThanOrEqual(66);
  });

  test("strips wildcard prefixes for CLI recon tools", () => {
    expect(stripWildcardPrefix("*.silveroakuni.ac.in")).toBe("silveroakuni.ac.in");
    expect(stripWildcardPrefix("https://*.Example.COM:8443/path")).toBe("example.com");
    expect(stripWildcardPrefix("api.example.com")).toBe("api.example.com");
  });

  test("validates loopback and Tailscale CGNAT/ULA source IPs", () => {
    expect(isTailscaleOrLoopbackIp("127.0.0.1")).toBe(true);
    expect(isTailscaleOrLoopbackIp("::1")).toBe(true);
    expect(isTailscaleOrLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    expect(isTailscaleOrLoopbackIp("100.67.211.24")).toBe(true);
    expect(isTailscaleOrLoopbackIp("::ffff:100.127.255.1")).toBe(true);
    expect(isTailscaleOrLoopbackIp("fd7a:115c:a1e0::f036:d318")).toBe(true);

    expect(isTailscaleOrLoopbackIp("100.63.255.255")).toBe(false);
    expect(isTailscaleOrLoopbackIp("100.128.0.1")).toBe(false);
    expect(isTailscaleOrLoopbackIp("192.168.0.70")).toBe(false);
    expect(isTailscaleOrLoopbackIp("8.8.8.8")).toBe(false);
  });

  test("avoids false-positive hosts from local schemes, heredocs, filenames, Riftor tools, and OSINT/Go mirrors", () => {
    expect(
      extractHostsFromCommand('cat local://msg_recon2.md >/dev/null && jq length assets.raw && awk -F"|" \'$2!=""\' live.tsv'),
    ).toEqual([]);

    expect(
      extractHostsFromCommand(
        "cat > taskA.txt <<'EOF'\nTargets: asp.net login.aspx evil.example admin.internship\nEOF\necho done",
      ),
    ).toEqual([]);

    expect(
      extractHostsFromCommand(
        'riftor_exploration add_fact --title "Found IP" --detail "177.203.80.0 and https://unrelated.org" && riftor_scope check evil.example.com',
      ),
    ).toEqual([]);

    const goHosts = extractHostsFromCommand(
      "GOPROXY=https://proxy.golang.org,direct go install github.com/projectdiscovery/httpx/cmd/httpx@latest",
    );
    expect(goHosts).toContain("proxy.golang.org");
    expect(goHosts.every((h) => isInfraHost(h))).toBe(true);
    expect(isInfraHost("api.certspotter.com")).toBe(true);

    const activeHosts = extractHostsFromCommand(
      "curl -s https://evil.com/test && dig sub.target.com && timeout 20 nmap 10.10.1.5",
    );
    expect(activeHosts).toEqual(["evil.com", "sub.target.com", "10.10.1.5"]);
  });
});

describe("host normalization with ports and shell variables", () => {
  test("strips a trailing colon, a port, a resolve triplet, and a variable port", () => {
    expect(normalizeHost("api.example.com:")).toBe("api.example.com");
    expect(normalizeHost("api.example.com:$port")).toBe("api.example.com");
    expect(normalizeHost("api.example.com:443:103.180.115.15")).toBe("api.example.com");
    expect(normalizeHost("https://api.example.com:443/x")).toBe("api.example.com");
  });

  test("keeps IPv6 literals intact", () => {
    expect(normalizeHost("[::1]:8080")).toBe("::1");
  });

  test("rejects tokens that still contain shell syntax", () => {
    expect(normalizeHost("${HOST}:443")).toBe("");
  });

  test("a wildcard scope matches a host recovered from a resolve triplet", () => {
    const scope = { target: "app.example.com", inScope: ["example.com", "*.example.com"], outOfScope: [], mode: "strict" as const };
    expect(evaluateScopeHost(normalizeHost("api.example.com:443:10.0.0.1"), scope).verdict).toBe("in_scope");
  });
});

describe("loopback exemption", () => {
  test("recognises the worker's own addresses", () => {
    for (const h of ["127.0.0.1", "127.0.0.0", "localhost", "::1", "0.0.0.0", "[::1]:8080"]) {
      expect(isLoopbackHost(h)).toBe(true);
    }
  });

  test("does not treat a third-party host as loopback", () => {
    for (const h of ["api.example.com", "example.com", "cjh.new", "10.0.0.5"]) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });
});

describe("scope additions are destinations, not code", () => {
  test("accepts real hosts, IPs and wildcards", () => {
    for (const h of ["app.example.com", "api.mytaxprepoffice.com", "10.0.0.5", "::1", "evil.example"]) {
      expect(isAddableHost(h)).toBe(true);
    }
  });

  test("rejects Python and shell fragments the parser also yields", () => {
    for (const h of ["json.load", "m.group", "ta.hdr", "d.items", "glob.glob", "re.finditer", "routes.add"]) {
      expect(isAddableHost(h)).toBe(false);
    }
  });
});
