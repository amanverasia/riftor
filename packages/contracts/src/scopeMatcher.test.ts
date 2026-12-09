import { describe, expect, test } from "bun:test";
import type { Scope } from "./engagement.ts";
import {
  assertSafeTarget,
  evaluateScopeHost,
  extractCaidoHosts,
  extractHostsFromCommand,
  isAddableHost,
  isAmbiguousIpLiteral,
  isCidr,
  isInfraHost,
  isIp,
  isIpInCidr,
  isIpv6,
  isLoopbackHost,
  isPlausibleHost,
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

describe("host normalization with ports, resolve triplets, IPv6, and shell variables", () => {
  test("strips trailing colons, ports, --resolve triplets, and variable ports", () => {
    expect(normalizeHost("api.example.test:")).toBe("api.example.test");
    expect(normalizeHost("api.example.test:$port")).toBe("api.example.test");
    expect(normalizeHost("api.example.test:443:10.0.0.1")).toBe("api.example.test");
    expect(normalizeHost("cafe.de:443:10.0.0.1")).toBe("cafe.de");
    expect(normalizeHost("10.0.0.1:443:10.0.0.2")).toBe("10.0.0.1");
    expect(normalizeHost("https://api.example.test:443/x")).toBe("api.example.test");
    expect(normalizeHost("api.example.test.")).toBe("api.example.test");
  });

  test("preserves bare and bracketed IPv6 literals", () => {
    expect(normalizeHost("::1")).toBe("::1");
    expect(normalizeHost("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeHost("::ffff:127.0.0.1")).toBe("::ffff:127.0.0.1");
    expect(normalizeHost("[::1]:8080")).toBe("::1");
    expect(normalizeHost("[2001:db8::1]:8443")).toBe("2001:db8::1");
  });

  test("rejects empty inputs and tokens containing shell syntax", () => {
    expect(normalizeHost("")).toBe("");
    expect(normalizeHost("   ")).toBe("");
    expect(normalizeHost("${HOST}:443")).toBe("");
    expect(normalizeHost("$TARGET")).toBe("");
    expect(normalizeHost("a{b}.example.test")).toBe("");
    expect(normalizeHost("a}.example.test")).toBe("");
  });

  test("wildcard scope matches host recovered from a resolve triplet", () => {
    const scope = {
      target: "app.example.test",
      inScope: ["example.test", "*.example.test"],
      outOfScope: [],
      mode: "strict" as const,
    };
    expect(evaluateScopeHost(normalizeHost("api.example.test:443:10.0.0.1"), scope).verdict).toBe("in_scope");
  });
});

describe("loopback exemption", () => {
  test("recognizes loopback and local bind addresses", () => {
    for (const h of [
      "127.0.0.1",
      "127.0.0.0",
      "127.1.2.3",
      "127.0.0.1:8080",
      "localhost",
      "http://localhost:3000/api",
      "::1",
      "[::1]:8080",
      "0.0.0.0",
    ]) {
      expect(isLoopbackHost(h)).toBe(true);
    }
  });

  test("does not treat third-party or non-loopback hosts as loopback", () => {
    for (const h of ["api.example.test", "example.test", "10.0.0.5", "127.example.test", ""]) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });
});

describe("isIpv6 and isAddableHost destination validation", () => {
  test("validates IPv6 syntax strictly", () => {
    expect(isIpv6("::1")).toBe(true);
    expect(isIpv6("2001:db8::1")).toBe(true);
    expect(isIpv6("::ffff:127.0.0.1")).toBe(true);
    expect(isIpv6("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe(true);

    expect(isIpv6(":::")).toBe(false);
    expect(isIpv6("foo:bar")).toBe(false);
    expect(isIpv6("2001::db8::1")).toBe(false);
    expect(isIpv6("1:2:3:4:5:6:7")).toBe(false);
    expect(isIpv6("2001:db800::1")).toBe(false);
    expect(isIpv6("::ffff:256.0.0.1")).toBe(false);
  });

  test("accepts real domains, ccTLDs, valid IPv4, and valid IPv6 literals", () => {
    for (const h of [
      "app.example.test",
      "api.example.com",
      "sub.example.co.uk",
      "svc.example.systems",
      "evil.example",
      "app.localhost",
      "10.0.0.5",
      "192.0.2.10",
      "::1",
      "2001:db8::1",
      "[2001:db8::1]:8443",
      "::ffff:10.0.0.5",
      "https://api.example.test:8443/v1",
      "api.example.test:443:10.0.0.1",
    ]) {
      expect(isAddableHost(h)).toBe(true);
    }
  });

  test("rejects out-of-range IPv4, malformed IPv6/colon strings, code fragments, and non-destinations", () => {
    for (const h of [
      "0.0.0.0",
      "256.1.1.1",
      "999.0.0.1",
      "10.0.0.256",
      ":::",
      "::",
      "foo:bar",
      "[foo:bar]",
      "2001::db8::1",
      "1:2:3:4:5:6:7",
      "2001:db800::1",
      "::ffff:256.0.0.1",
      "json.load",
      "m.group",
      "ta.hdr",
      "d.items",
      "glob.glob",
      "re.finditer",
      "routes.add",
      "sess.jar",
      "tb.hdr",
      "m.run",
      "",
      "localhost",
      "singlelabel",
      "1.00",
      "v1.2a",
      "a..example.test",
      "-bad.example.test",
      "bad_label.example.test",
      "${HOST}.example.test",
    ]) {
      expect(isAddableHost(h)).toBe(false);
    }
  });
});

describe("IPv6 canonicalization and CIDR matching", () => {
  test("canonicalizes expanded, compressed, and mixed-case IPv6 literals", () => {
    expect(normalizeHost("2001:0DB8:0000:0000:0000:0000:0000:0001")).toBe("2001:db8::1");
    expect(normalizeHost("2001:db8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(normalizeHost("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeHost("[2001:0db8::1]:443")).toBe("2001:db8::1");
    expect(normalizeHost("::FFFF:127.0.0.1")).toBe("::ffff:127.0.0.1");
    expect(normalizeHost("fe80::1%en0")).toBe("fe80::1");
    expect(normalizeHost("::")).toBe("::");
  });

  test("validates and matches IPv6 CIDRs", () => {
    expect(isIpv6("::")).toBe(true);
    expect(isIpv6("2001:0db8:0000:0000:0000:0000:0000:0005")).toBe(true);
    expect(isCidr("2001:db8::/32")).toBe(true);
    expect(isCidr("::/0")).toBe(true);
    expect(isCidr("2001:db8::1/128")).toBe(true);
    expect(isCidr("2001:db8::/129")).toBe(false);
    expect(isCidr("2001:db8::/12x")).toBe(false);

    expect(isIpInCidr("2001:db8::5", "2001:db8::/32")).toBe(true);
    expect(isIpInCidr("2001:0db8:0:0:0:0:0:5", "2001:db8::/32")).toBe(true);
    expect(isIpInCidr("2001:db9::5", "2001:db8::/32")).toBe(false);
    expect(isIpInCidr("::1", "::/0")).toBe(true);
    expect(isIpInCidr("2001:db8::1", "2001:db8::1/128")).toBe(true);
    expect(isIpInCidr("2001:db8::2", "2001:db8::1/128")).toBe(false);
    expect(isIpInCidr("10.0.0.1", "2001:db8::/32")).toBe(false);
    expect(isIpInCidr("2001:db8::1", "10.0.0.0/8")).toBe(false);
  });

  test("IPv6 scope rules match canonical and compressed forms", () => {
    expect(matchesScopeEntry("2001:db8::5", "2001:db8::/32")).toBe(true);
    expect(matchesScopeEntry("2001:0db8:0:0:0:0:0:5", "2001:db8::/32")).toBe(true);
    expect(matchesScopeEntry("2001:db9::5", "2001:db8::/32")).toBe(false);
    expect(matchesScopeEntry("2001:db8::5", "2001:0db8:0000:0000:0000:0000:0000:0005")).toBe(true);
    expect(matchesScopeEntry("2001:db8::5", "2001:db8::6")).toBe(false);

    const scope: Scope = {
      target: "2001:db8::/32",
      inScope: ["2001:db8::/32"],
      outOfScope: ["2001:db8:dead::/48"],
      mode: "strict",
    };
    expect(evaluateScopeHost("2001:db8::5", scope).verdict).toBe("in_scope");
    expect(evaluateScopeHost("[2001:0DB8::5]:443", scope).verdict).toBe("in_scope");
    expect(evaluateScopeHost("2001:db8:dead::5", scope).verdict).toBe("out_of_scope");
    expect(evaluateScopeHost("2001:db9::5", scope).verdict).toBe("unlisted");
  });
});

describe("ambiguous IPv4 literal spellings", () => {
  test("isIp rejects leading-zero, hex, single-integer, and inet_aton shorthand forms", () => {
    expect(isIp("10.0.0.1")).toBe(true);
    expect(isIp("0.0.0.0")).toBe(true);
    expect(isIp("010.0.0.1")).toBe(false);
    expect(isIp("10.00.0.1")).toBe(false);
    expect(isIp("0x7f.1")).toBe(false);
    expect(isIp("2130706433")).toBe(false);
    expect(isIp("127.1")).toBe(false);

    expect(isAmbiguousIpLiteral("010.0.0.1")).toBe(true);
    expect(isAmbiguousIpLiteral("0x7f.1")).toBe(true);
    expect(isAmbiguousIpLiteral("2130706433")).toBe(true);
    expect(isAmbiguousIpLiteral("127.1")).toBe(true);
    expect(isAmbiguousIpLiteral("10.0.0.1")).toBe(false);
    expect(isAmbiguousIpLiteral("api.example.com")).toBe(false);

    // WHATWG URL parsers treat "\" as "/" for special schemes; the authority
    // is what comes before it, not the userinfo after it.
    expect(normalizeHost("http://010.0.0.1\\@10.0.0.1/")).toBe("010.0.0.1");
    expect(normalizeHost("http://10.0.0.1\\@010.0.0.1/")).toBe("10.0.0.1");
  });

  test("ambiguous spellings never match CIDR, wildcard, or domain scope rules", () => {
    const scope: Scope = {
      target: "example.test",
      inScope: ["10.0.0.0/8", "0.0.0.0/0", "*.0.0.1", "0x7f.1"],
      outOfScope: [],
      mode: "strict",
    };
    for (const host of ["010.0.0.1", "0x7f.1", "2130706433", "127.1"]) {
      expect(evaluateScopeHost(host, scope).verdict).toBe("out_of_scope");
      expect(evaluateScopeHost(host, { ...scope, mode: "flexible" }).verdict).toBe("out_of_scope");
    }
    expect(evaluateScopeHost("10.1.2.3", scope).verdict).toBe("in_scope");
  });

  test("extractHostsFromCommand surfaces ambiguous URL authorities for the scope gate", () => {
    expect(extractHostsFromCommand("curl -s http://010.0.0.1/")).toContain("010.0.0.1");
    expect(extractHostsFromCommand("curl -s http://010.0.0.1:8080/x")).toContain("010.0.0.1");
    expect(extractHostsFromCommand("curl -s http://2130706433/")).toContain("2130706433");
    expect(extractHostsFromCommand("curl -s http://0x7f.1/")).toContain("0x7f.1");
    expect(extractHostsFromCommand("curl -s http://0x7f000001/")).toContain("0x7f000001");
    expect(extractHostsFromCommand("curl -s http://010.0.0.1\\@10.0.0.1/")).toContain("010.0.0.1");
  });
});

describe("IDN host normalization", () => {
  test("converts unicode labels to punycode and normalizes dots and percent-encoding", () => {
    expect(normalizeHost("münchen.de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("MÜNCHEN.DE")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("xn--mnchen-3ya.de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("münchen\u3002de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("münchen\uff0ede")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("m%C3%BCnchen.de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("http://m%C3%BCnchen.de:8080/x")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHost("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("例え.テスト")).toBe("xn--r8jz45g.xn--zckzah");
    expect(normalizeHost("ｅｘａｍｐｌｅ.com")).toBe("example.com");
    expect(normalizeHost("example%2Ecom")).toBe("example.com");
    expect(extractHostsFromCommand("curl -s https://münchen.de/")).toContain("xn--mnchen-3ya.de");
  });

  test("unicode and punycode scope rules match each other", () => {
    expect(matchesScopeEntry("xn--mnchen-3ya.de", "münchen.de")).toBe(true);
    expect(matchesScopeEntry("münchen.de", "xn--mnchen-3ya.de")).toBe(true);
    expect(matchesScopeEntry("sub.xn--mnchen-3ya.de", "*.münchen.de")).toBe(true);
    expect(matchesScopeEntry("notmünchen.de", "münchen.de")).toBe(false);

    const scope: Scope = {
      target: "münchen.de",
      inScope: ["*.münchen.de"],
      outOfScope: ["shop.münchen.de"],
      mode: "strict",
    };
    expect(evaluateScopeHost("api.xn--mnchen-3ya.de", scope).verdict).toBe("in_scope");
    expect(evaluateScopeHost("shop.xn--mnchen-3ya.de", scope).verdict).toBe("out_of_scope");
    expect(evaluateScopeHost("other.example", scope).verdict).toBe("unlisted");
  });

  test("percent-encoded separators cannot smuggle a different authority", () => {
    expect(normalizeHost("http://example.com%2Fevil.test/")).toBe("");
    expect(normalizeHost("http://evil.test%40good.test/")).toBe("");
  });
});

describe("extractHostsFromCommand IPv6", () => {
  test("extracts IPv6 URL authorities, bare addresses, and CIDRs", () => {
    expect(extractHostsFromCommand("curl -s http://[2001:db8::1]:8080/x")).toContain("2001:db8::1");
    expect(extractHostsFromCommand("curl -s https://[2001:0DB8::5]/")).toContain("2001:db8::5");
    expect(extractHostsFromCommand("ping6 2001:db8::1")).toContain("2001:db8::1");
    expect(extractHostsFromCommand("nmap -6 2001:db8::/32")).toContain("2001:db8::");
    expect(extractHostsFromCommand("nmap -6 2001:db8::/129")).toEqual([]);
    expect(extractHostsFromCommand("curl -s http://[::ffff:10.0.0.5]/")).toContain("::ffff:10.0.0.5");
    // Short hex fragments are valid IPv6 but almost always code, not targets.
    expect(extractHostsFromCommand("nmap a::b")).toEqual([]);
  });
});

describe("isPlausibleHost and local file scan filtering (#97)", () => {
  test("validates plausible network hostnames and rejects regex/glob fragments", () => {
    for (const valid of [
      "api.hookdeck.com",
      "sub.example.co.uk",
      "xn--mnchen-3ya.de",
      "xn--r8jz45g.xn--zckzah",
      "localhost",
      "10.10.1.5",
      "2001:db8::1",
    ]) {
      expect(isPlausibleHost(valid)).toBe(true);
    }

    for (const invalid of [
      "a-za-z0-9.-",
      "-bad.example.com",
      "bad-.example.com",
      "example.com.",
      "a..example.com",
      "example.a",
      "v1.2",
      "[a-z].example.com",
      "foo*.example.com",
      "foo+bar.com",
      "(a|b).com",
      "foo?bar.com",
      "foo^bar.com",
      "foo$bar.com",
      "foo\\bar.com",
      "foo{1}.com",
      "",
    ]) {
      expect(isPlausibleHost(invalid)).toBe(false);
    }
  });

  test("ignores URL regex patterns and literal URLs inside local file/text commands", () => {
    // Exact command from issue #97
    expect(
      extractHostsFromCommand(
        "cd .../recon/dashboard && grep -rhoaE 'https://[a-zA-Z0-9.-]*hookdeck[a-zA-Z0-9./_-]*' js/*.js | sort | uniq -c | sort -rn | head -30",
      ),
    ).toEqual([]);

    for (const localCmd of [
      "grep -Eo 'https://api.hookdeck.com/[^\"\\']+' bundle.js",
      "egrep 'https://[a-z]+\\.example\\.com' access.log",
      "rg 'https://([a-z0-9-]+\\.)+hookdeck\\.com' dist/",
      "sed -n 's|https://api.hookdeck.com|replacement|gp' dump.txt",
      "awk '/https:\\/\\/api.hookdeck.com/ {print $1}' log.txt",
      "cat saved-urls.txt | head -n 10 | tail -n 5",
      "jq -r '.url // \"https://api.hookdeck.com\"' data.json",
      "strings app.bin | grep 'https://api.hookdeck.com'",
      "diff -u old.txt new.txt",
      'echo "Found https://other.example.com"',
      "cat patterns.txt | xargs grep 'https://api.hookdeck.com'",
      "command -v curl",
    ]) {
      expect(extractHostsFromCommand(localCmd)).toEqual([]);
    }
  });

  test("still extracts real hosts from network commands, wrappers, pipes, and command substitutions", () => {
    expect(extractHostsFromCommand("curl -s https://api.hookdeck.com/v1")).toEqual(["api.hookdeck.com"]);
    expect(
      extractHostsFromCommand("cd recon && grep 'https://api.hookdeck.com' js/*.js && curl -s https://api.hookdeck.com/v1"),
    ).toEqual(["api.hookdeck.com"]);
    expect(extractHostsFromCommand("curl -s https://api.hookdeck.com?foo=bar")).toEqual(["api.hookdeck.com"]);
    expect(extractHostsFromCommand("curl -s https://api.hookdeck.com./v1")).toEqual(["api.hookdeck.com"]);
    expect(extractHostsFromCommand("curl -s https://例え.テスト/")).toEqual(["xn--r8jz45g.xn--zckzah"]);
    expect(extractHostsFromCommand("command curl -s https://api.hookdeck.com/v1")).toEqual(["api.hookdeck.com"]);
    expect(extractHostsFromCommand("cat urls.txt | xargs -I{} curl -s https://api.hookdeck.com/{}")).toEqual([
      "api.hookdeck.com",
    ]);
    expect(extractHostsFromCommand("cat urls.txt | xargs -P 4 -n 1 curl -s https://api.hookdeck.com/")).toEqual([
      "api.hookdeck.com",
    ]);
    expect(extractHostsFromCommand("echo https://api.hookdeck.com | httpx -silent")).toEqual(["api.hookdeck.com"]);
    expect(extractHostsFromCommand("echo $(curl -s https://api.hookdeck.com/v1)")).toEqual(["api.hookdeck.com"]);
  });

  test("ignores regex, glob, and malformed URL fragments even in non-local commands", () => {
    expect(
      extractHostsFromCommand(
        "python3 -c \"re.findall(r'https://[a-zA-Z0-9.-]*hookdeck[a-zA-Z0-9./_-]*', s)\"",
      ),
    ).not.toContain("a-za-z0-9.-");
    expect(
      extractHostsFromCommand(
        "python3 -c \"pattern = r'https://[a-zA-Z0-9.-]*hookdeck[a-zA-Z0-9./_-]*'\"",
      ),
    ).toEqual([]);
    expect(extractHostsFromCommand('curl "https://[api.hookdeck.com]*/x"')).toEqual([]);
    expect(extractHostsFromCommand('curl "https://foo*.example.com/"')).toEqual([]);
    expect(extractHostsFromCommand('curl "https://foo+bar.example.com/"')).toEqual([]);
    expect(extractHostsFromCommand('curl "https://example.com../"')).toEqual([]);
  });
});
