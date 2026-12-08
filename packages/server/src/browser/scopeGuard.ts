import { evaluateScopeHost, isIp, isIpInCidr, isIpv6, normalizeHost, type Scope } from "@riftor/contracts";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const PASSTHROUGH_PROTOCOLS = new Set(["data:", "blob:"]);

const PRIVATE_IPV4_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
] as const;

const REDACTED_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "proxy-authorization",
]);

function expandIpv6Groups(raw: string): number[] | null {
  let ip = raw.trim().toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx > 0) ip = ip.slice(0, zoneIdx);
  if (!isIpv6(ip)) return null;

  const [leftRaw = "", rightRaw] = ip.split("::");
  const hasCompression = rightRaw !== undefined;
  const leftParts = leftRaw ? leftRaw.split(":") : [];
  const rightParts = rightRaw ? rightRaw.split(":") : [];

  const convertTailIpv4 = (parts: string[]): number[] => {
    const last = parts[parts.length - 1];
    if (last && last.includes(".")) {
      const octets = last.split(".").map(Number);
      const out = parts.slice(0, -1).map((g) => parseInt(g, 16));
      out.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0));
      out.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
      return out;
    }
    return parts.map((g) => parseInt(g, 16));
  };

  const leftNums = convertTailIpv4(leftParts);
  const rightNums = convertTailIpv4(rightParts);
  if (!hasCompression) return leftNums.length === 8 ? leftNums : null;

  const missing = 8 - (leftNums.length + rightNums.length);
  if (missing < 1) return null;
  return [...leftNums, ...new Array<number>(missing).fill(0), ...rightNums];
}

function isRestrictedIpv4(ip: string): boolean {
  return PRIVATE_IPV4_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
}

/**
 * Identify private, loopback, link-local, unspecified, or cloud-metadata hosts
 * including IPv4-mapped IPv6 literals (`::ffff:127.0.0.1`, `::ffff:7f00:1`).
 */
export function isPrivateOrRestrictedHost(rawHost: string): boolean {
  let h = normalizeHost(rawHost);
  if (!h) return true;
  const zoneIdx = h.indexOf("%");
  if (zoneIdx > 0) h = h.slice(0, zoneIdx);

  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0") {
    return true;
  }

  if (isIp(h)) {
    return isRestrictedIpv4(h);
  }

  const groups = expandIpv6Groups(h);
  if (groups) {
    const allZero = groups.every((g) => g === 0);
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (allZero || isLoopback) return true;

    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isV4Mapped) {
      const g6 = groups[6]!;
      const g7 = groups[7]!;
      const mappedIp = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
      return isRestrictedIpv4(mappedIp);
    }

    const first = groups[0]!;
    // fc00::/7 Unique Local IPv6
    if ((first & 0xfe00) === 0xfc00) return true;
    // fe80::/10 Link-Local IPv6
    if ((first & 0xffc0) === 0xfe80) return true;
  }

  return false;
}

export function scrubUrlCredentials(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch {
    return urlStr;
  }
}

export function scrubBrowserHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {};
  const scrubbed: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (REDACTED_HEADER_NAMES.has(key.toLowerCase())) {
      scrubbed[key] = "[REDACTED]";
    } else {
      scrubbed[key] = value;
    }
  }
  return scrubbed;
}

export interface BrowserScopeDecision {
  allowed: boolean;
  reason?: string;
  host?: string;
}

/**
 * Evaluate whether a browser request (navigation or subresource) is allowed under the
 * engagement's scope. Never exempts loopback/private/metadata targets unless explicitly listed in-scope.
 */
export function evaluateBrowserRequestScope(
  scope: Scope,
  urlStr: string,
  resourceType: string,
): BrowserScopeDecision {
  const trimmed = (urlStr || "").trim();
  if (!trimmed) {
    return { allowed: false, reason: "Empty request URL" };
  }
  if (trimmed === "about:blank") {
    return { allowed: true };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: `Invalid URL: ${trimmed}` };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (PASSTHROUGH_PROTOCOLS.has(protocol)) {
    return { allowed: true };
  }
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    return { allowed: false, reason: `Disallowed URL scheme "${protocol}"` };
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    return { allowed: false, reason: `Could not resolve hostname from URL: ${scrubUrlCredentials(trimmed)}` };
  }

  const evaluation = evaluateScopeHost(host, scope);

  if (evaluation.verdict === "out_of_scope") {
    return { allowed: false, host, reason: evaluation.message };
  }

  if (isPrivateOrRestrictedHost(host) && evaluation.verdict !== "in_scope") {
    return {
      allowed: false,
      host,
      reason: `Blocked private/loopback/metadata host "${host}" (not explicitly in-scope)`,
    };
  }

  if (resourceType === "Document" && scope.mode === "strict" && evaluation.verdict !== "in_scope") {
    return {
      allowed: false,
      host,
      reason: `Blocked strict-mode Document navigation to unlisted host: ${evaluation.message}`,
    };
  }

  return { allowed: true, host };
}
