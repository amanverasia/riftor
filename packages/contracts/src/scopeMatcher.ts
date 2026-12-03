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
  } else {
    s = s.replace(/:\d+$/, "");
  }
  s = s.replace(/\.$/, "");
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
] as const;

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
  "md",
  "txt",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "py",
  "rb",
  "go",
  "rs",
  "c",
  "cpp",
  "h",
  "java",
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
  "pdf",
  "log",
  "csv",
  "sql",
  "db",
  "sqlite",
  "bak",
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

export function extractHostsFromCommand(cmd: string): string[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  const out = new Set<string>();

  const urlRe = /[a-z][a-z0-9+.-]*:\/\/([^\s'"`|;&<>()\\\/${}]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(cmd)) !== null) {
    const rawAuth = match[1] ?? "";
    const host = normalizeHost(rawAuth);
    if (host && !host.startsWith("$") && (host.includes(".") || host === "localhost")) {
      out.add(host);
    }
  }

  // Only match tokens not immediately preceded by '/' so local paths like /etc/hosts or poc/file.txt are skipped.
  const bareRe =
    /(?:^|[\s'"`=,(])((?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})/gi;
  while ((match = bareRe.exec(cmd)) !== null) {
    const token = match[1] ?? "";
    const host = normalizeHost(token);
    if (!host || !host.includes(".")) continue;
    if (isIp(host)) {
      out.add(host);
      continue;
    }
    const lastDot = host.lastIndexOf(".");
    const tld = lastDot >= 0 ? host.slice(lastDot + 1) : "";
    if (FILE_EXTENSION_TLDS.has(tld)) continue;
    out.add(host);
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
