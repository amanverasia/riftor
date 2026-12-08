import type { Scope } from "./engagement.ts";

export type ScopeVerdict = "in_scope" | "out_of_scope" | "unlisted";

export interface ScopeEvaluation {
  verdict: ScopeVerdict;
  host: string;
  matchedRule?: string;
  message: string;
}

const SAFE_TARGET_RE = /^[A-Za-z0-9._\-:\/*\[\]]+$/;

export function assertSafeTarget(target: string): void {
  if (!target || !SAFE_TARGET_RE.test(target)) {
    throw new Error(
      `BLOCKED: target "${target}" contains disallowed characters. Only letters, digits, and . _ - : / * [ ] are allowed.`,
    );
  }
}

export function isIp(str: string): boolean {
  const parts = str.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

export function isIpv6(str: string): boolean {
  if (!str || !str.includes(":")) return false;
  if (str.includes(":::")) return false;
  const doubleColonParts = str.split("::");
  if (doubleColonParts.length > 2) return false;

  const hasCompression = doubleColonParts.length === 2;
  const leftRaw = doubleColonParts[0] ?? "";
  const rightRaw = doubleColonParts[1] ?? "";

  if (leftRaw.startsWith(":") || leftRaw.endsWith(":")) return false;
  if (rightRaw.startsWith(":") || rightRaw.endsWith(":")) return false;

  const leftGroups = leftRaw ? leftRaw.split(":") : [];
  const rightGroups = rightRaw ? rightRaw.split(":") : [];

  let ipv4Groups = 0;
  const lastList = hasCompression ? rightGroups : leftGroups;
  const lastToken = lastList[lastList.length - 1];
  if (lastToken && lastToken.includes(".")) {
    if (!isIp(lastToken)) return false;
    lastList.pop();
    ipv4Groups = 2;
  }

  const hexGroupRe = /^[0-9a-f]{1,4}$/i;
  if (!leftGroups.every((g) => hexGroupRe.test(g))) return false;
  if (!rightGroups.every((g) => hexGroupRe.test(g))) return false;

  const totalGroups = leftGroups.length + rightGroups.length + ipv4Groups;
  return hasCompression ? totalGroups < 8 : totalGroups === 8;
}

export function isCidr(str: string): boolean {
  const slash = str.indexOf("/");
  if (slash <= 0) return false;
  const network = str.slice(0, slash);
  const bitsRaw = str.slice(slash + 1);
  if (!/^\d{1,2}$/.test(bitsRaw)) return false;
  const bits = Number(bitsRaw);
  return isIp(network) && bits >= 0 && bits <= 32;
}

function ipToLong(ip: string): number {
  const parts = ip.split(".").map(Number);
  return (
    (((parts[0] ?? 0) << 24) |
      ((parts[1] ?? 0) << 16) |
      ((parts[2] ?? 0) << 8) |
      (parts[3] ?? 0)) >>>
    0
  );
}

export function isIpInCidr(ip: string, cidr: string): boolean {
  if (!isIp(ip) || !isCidr(cidr)) return false;
  const [network = "", bitsStr = ""] = cidr.split("/");
  const bits = Number(bitsStr);
  // Avoid JS 32-bit shift modulo wrap when bits === 0.
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipToLong(ip) & mask) === (ipToLong(network) & mask);
}

/**
 * Strip scheme, userinfo, path, query, fragment, port, and trailing dot down to a bare host or IP.
 */
export function normalizeHost(input: string): string {
  let s = (input || "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split("#")[0]?.split("?")[0]?.split("/")[0] ?? "";
  const atIdx = s.lastIndexOf("@");
  if (atIdx >= 0) s = s.slice(atIdx + 1);
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close > 0) {
      s = s.slice(1, close);
    }
  } else if (
    /^[0-9a-f:.]+$/i.test(s) &&
    (s.includes("::") || (s.match(/:/g) ?? []).length >= 2) &&
    (!s.includes(".") || s.indexOf(".") > s.lastIndexOf(":"))
  ) {
    // Keep bare IPv6 literals ("::1", "2001:db8::1", "::ffff:127.0.0.1") intact.
  } else {
    // Take authority up to first colon: strips ":443", "--resolve host:port:ip", and ":$var".
    s = s.split(":")[0] ?? "";
  }
  s = s.replace(/\.$/, "");
  if (!s || s.includes("$") || s.includes("{") || s.includes("}")) return "";
  return s;
}

export function matchesWildcard(host: string, pattern: string): boolean {
  const raw = pattern.trim().toLowerCase();
  if (!raw.startsWith("*.")) return false;
  const suffix = normalizeHost(raw.slice(2));
  if (!suffix) return false;
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function matchesScopeEntry(host: string, entry: string): boolean {
  const h = normalizeHost(host);
  const rawEntry = (entry || "").trim().toLowerCase();
  if (!h || !rawEntry) return false;

  if (isCidr(rawEntry)) {
    return isIp(h) && isIpInCidr(h, rawEntry);
  }
  if (rawEntry.startsWith("*.")) {
    return matchesWildcard(h, rawEntry);
  }

  const normalizedEntry = normalizeHost(rawEntry);
  if (!normalizedEntry) return false;

  if (h === normalizedEntry) return true;
  if (!isIp(normalizedEntry) && h.endsWith(`.${normalizedEntry}`)) return true;
  return false;
}

export function evaluateScopeHost(
  host: string,
  scope: Scope | null | undefined,
): ScopeEvaluation {
  const normalized = normalizeHost(host);
  if (!scope) {
    return {
      verdict: "unlisted",
      host: normalized,
      message: `No scope defined for ${normalized || host}`,
    };
  }

  const outMatch = scope.outOfScope.find((rule) =>
    matchesScopeEntry(normalized, rule),
  );
  if (outMatch) {
    return {
      verdict: "out_of_scope",
      host: normalized,
      matchedRule: outMatch,
      message: `OUT OF SCOPE: ${normalized} (matched "${outMatch}")`,
    };
  }

  const inMatch = scope.inScope.find((rule) =>
    matchesScopeEntry(normalized, rule),
  );
  if (inMatch) {
    return {
      verdict: "in_scope",
      host: normalized,
      matchedRule: inMatch,
      message: `In scope: ${normalized} (matched "${inMatch}")`,
    };
  }

  return {
    verdict: "unlisted",
    host: normalized,
    message: `Unlisted host: ${normalized} — verify authorization before targeting`,
  };
}

export const INFRA_HOSTS = [
  "crt.sh",
  "api.certspotter.com",
  "certspotter.com",
  "api.shodan.io",
  "shodan.io",
  "api.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "web.archive.org",
  "archive.org",
  "otx.alienvault.com",
  "urlscan.io",
  "api.hackertarget.com",
  "dns.google",
  "cloudflare-dns.com",
  "virustotal.com",
  "www.virustotal.com",
  "censys.io",
  "search.censys.io",
  "fofa.info",
  "api.securitytrails.com",
  "rapiddns.io",
  "dnsdumpster.com",
  "threatcrowd.org",
  "api.c99.nl",
  "proxy.golang.org",
  "sum.golang.org",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "api.bufferover.run",
  "tls.bufferover.run",
  "jldc.me",
  "anubisdb.com",
  "sonar.omnisint.io",
  "api.subdomain.center",
  "chaos.projectdiscovery.io",
] as const;

/**
 * Loopback is the worker itself, not a third party: local proxies, tunnels and the
 * node's own services are addressed this way during a normal engagement. It is
 * exempt from bash operator approval while every real host remains scope-checked.
 */
export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  return h === "localhost" || h === "::1" || h === "0.0.0.0" || (isIp(h) && /^127\./.test(h));
}

/**
 * Known gTLDs and reserved/internal TLDs accepted alongside 2-letter alphabetic ccTLDs
 * before writing an extracted host into an engagement's in-scope list.
 */
const KNOWN_TLDS = new Set([
  "com", "net", "org", "io", "dev", "app", "ai", "co", "me", "info", "biz", "xyz",
  "cloud", "site", "online", "tech", "shop", "store", "blog", "page", "link",
  "gov", "edu", "mil", "int", "museum", "travel", "name", "pro", "mobi", "asia",
  "agency", "bank", "build", "center", "company", "digital", "finance",
  "foundation", "global", "health", "inc", "live", "network", "news", "one",
  "plus", "security", "services", "solutions", "studio", "systems", "team",
  "tools", "world", "zone",
  "local", "internal", "test", "example", "invalid", "localhost",
]);

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Whether a token normalizes to a real destination (valid IPv4/IPv6 or multi-label domain
 * with a 2-letter ccTLD or known TLD) rather than a code or shell fragment.
 */
export function isAddableHost(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  if (isIp(h)) return h !== "0.0.0.0";
  if (isIpv6(h)) return h !== "::";
  if (h.includes(":") || h.length > 253) return false;
  const labels = h.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (/^[a-z]{2}$/.test(tld)) return true;
  return KNOWN_TLDS.has(tld);
}

export function isInfraHost(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  return INFRA_HOSTS.some((entry) => h === entry || h.endsWith(`.${entry}`));
}

const FILE_EXTENSION_TLDS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonl",
  "ndjson",
  "md",
  "txt",
  "raw",
  "tsv",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "py",
  "pyc",
  "whl",
  "egg",
  "rb",
  "go",
  "rs",
  "c",
  "cpp",
  "h",
  "java",
  "aspx",
  "ashx",
  "asmx",
  "php",
  "jsp",
  "jspx",
  "cfm",
  "cgi",
  "pl",
  "lua",
  "yml",
  "yaml",
  "toml",
  "xml",
  "html",
  "css",
  "scss",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "woff",
  "woff2",
  "ttf",
  "eot",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "mp4",
  "mp3",
  "wav",
  "log",
  "csv",
  "sql",
  "db",
  "sqlite",
  "bak",
  "orig",
  "patch",
  "diff",
  "swp",
  "pid",
  "sock",
  "env",
  "conf",
  "cfg",
  "ini",
  "lock",
  "map",
  "zip",
  "tar",
  "gz",
  "tgz",
  "dmg",
  "pkg",
  "deb",
  "rpm",
  "apk",
  "ipa",
  "exe",
  "bin",
  "so",
  "dylib",
  "dll",
  "pem",
  "key",
  "crt",
  "csr",
  "har",
  "pcap",
  "out",
  "err",
  "tmp",
]);

const NON_HOST_LITERALS = new Set([
  "asp.net",
  "vb.net",
  "ado.net",
  "node.js",
  "next.js",
  "nuxt.js",
  "vue.js",
  "react.js",
  "evil.example",
]);

const NON_NETWORK_RIFTOR_CMDS = new Set([
  "riftor_scope",
  "riftor_asset",
  "riftor_exploration",
  "riftor_finding",
  "riftor_evidence",
  "riftor_methodology",
  "riftor_payloads",
  "riftor_notes",
  "riftor_report",
  "riftor_delegate",
  "riftor_machines",
  "riftor_sessions",
]);

const LOCAL_FILE_CMDS = new Set([
  "echo",
  "printf",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "awk",
  "sed",
  "jq",
  "sort",
  "uniq",
  "wc",
  "cut",
  "tr",
  "ls",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "chmod",
  "chown",
  "sqlite3",
  "sleep",
  "pgrep",
  "ps",
  "which",
  "command",
  "export",
  "cd",
  "pwd",
  "basename",
  "dirname",
  "mktemp",
  "tee",
  "xargs",
]);

function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    const next = cmd[i + 1];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (!quote) quote = ch;
      else if (quote === ch) quote = null;
      cur += ch;
      continue;
    }
    if (!quote) {
      if (ch === ";" || ch === "\n") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        i++;
        continue;
      }
      if (ch === "|") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function extractLeadingCommand(segment: string): string {
  const tokens = segment.trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length) {
    let tok = tokens[i]!.replace(/^[({]+/, "");
    if (!tok) {
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    const base = (tok.split("/").pop() || tok).toLowerCase();
    if (base === "env" || base === "sudo" || base === "nohup" || base === "nice") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
      if (i < tokens.length && /^\d+[smhd]?$/i.test(tokens[i]!)) i++;
      continue;
    }
    return base;
  }
  return "";
}

export function extractHostsFromCommand(cmd: string): string[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  const out = new Set<string>();

  const withoutHeredocs = cmd.replace(
    /<<-?\s*(['"]?)([A-Za-z0-9_]+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g,
    "\n",
  );

  const urlRe =
    /(?:https?|wss?|ftps?|sftp|ssh|ldaps?|rdp|smb|mysql|postgres(?:ql)?|redis|mongodb|grpc|tcp|udp|tls):\/\/([^\s'"`|;&<>()\\\/${},]+)/gi;
  const bareRe =
    /(?:^|[\s'"`=,(])((?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})/gi;

  for (const seg of splitShellSegments(withoutHeredocs)) {
    const leadingCmd = extractLeadingCommand(seg);
    if (NON_NETWORK_RIFTOR_CMDS.has(leadingCmd)) continue;

    let match: RegExpExecArray | null;
    urlRe.lastIndex = 0;
    while ((match = urlRe.exec(seg)) !== null) {
      const rawAuth = match[1] ?? "";
      const host = normalizeHost(rawAuth);
      if (host && !host.startsWith("$") && (host.includes(".") || host === "localhost")) {
        out.add(host);
      }
    }

    if (LOCAL_FILE_CMDS.has(leadingCmd)) continue;

    // Only match bare tokens not immediately preceded by '/' so local paths like /etc/hosts or poc/file.txt are skipped.
    bareRe.lastIndex = 0;
    while ((match = bareRe.exec(seg)) !== null) {
      const token = match[1] ?? "";
      const host = normalizeHost(token);
      if (!host || !host.includes(".")) continue;
      if (isIp(host)) {
        out.add(host);
        continue;
      }
      if (NON_HOST_LITERALS.has(host)) continue;
      const lastDot = host.lastIndexOf(".");
      const tld = lastDot >= 0 ? host.slice(lastDot + 1) : "";
      if (FILE_EXTENSION_TLDS.has(tld)) continue;
      out.add(host);
    }
  }

  return [...out];
}

function hostFromRawHttp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = raw.match(/^[Hh]ost:[ \t]*([^\r\n]+)/m);
  return match?.[1] ? match[1].trim() : null;
}

export function extractCaidoHosts(toolName: string, input: unknown): string[] {
  const out = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === "string" && val.trim()) {
      out.add(normalizeHost(val));
    }
  };
  if (!input || typeof input !== "object") return [];
  const obj = input as Record<string, unknown>;

  if (toolName === "caido_batch_send") {
    const reqs = Array.isArray(obj.requests) ? obj.requests : [];
    for (const item of reqs) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        add(rec.host ?? hostFromRawHttp(rec.raw));
      }
    }
  } else if (toolName === "caido_race_window_send") {
    add(obj.host);
    if (out.size === 0 && Array.isArray(obj.requests)) {
      for (const item of obj.requests) {
        if (item && typeof item === "object") {
          add(hostFromRawHttp((item as Record<string, unknown>).raw));
        }
      }
    }
  } else {
    add(obj.host ?? hostFromRawHttp(obj.raw));
  }

  return [...out].filter(Boolean);
}

/**
 * Strip wildcard prefix (and scheme/path if given) for recon CLI invocations
 * such as subfinder, nmap, dig, and curl.
 */
export function stripWildcardPrefix(target: string): string {
  const cleaned = normalizeHost(target);
  return cleaned.replace(/^\*\./, "");
}

/**
 * Verify whether a remote client IP belongs to loopback or Tailscale CGNAT/ULA space
 * (127.0.0.0/8, ::1, 100.64.0.0/10, fd7a:115c:a1e0::/48).
 */
export function isTailscaleOrLoopbackIp(rawIp: string): boolean {
  let ip = (rawIp || "").trim().toLowerCase();
  if (!ip) return false;
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx > 0) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith("::ffff:")) {
    ip = ip.slice(7);
  }

  if (ip === "::1") return true;
  if (ip.startsWith("fd7a:115c:a1e0:")) return true;

  if (isIp(ip)) {
    const parts = ip.split(".").map(Number);
    const o0 = parts[0] ?? -1;
    const o1 = parts[1] ?? -1;
    if (o0 === 127) return true;
    // Tailscale CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
    if (o0 === 100 && o1 >= 64 && o1 <= 127) return true;
  }

  return false;
}
