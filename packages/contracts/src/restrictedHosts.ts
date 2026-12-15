import type { Scope } from "./engagement.ts";
import {
  evaluateScopeHost,
  isAmbiguousIpLiteral,
  isIp,
  isIpInCidr,
  isIpv6,
  matchesScopeEntry,
  normalizeHost,
} from "./scopeMatcher.ts";

/**
 * Shared private / loopback / link-local / cloud-metadata host classification.
 *
 * A host is "restricted" when it names the local machine, a private or
 * carrier-grade NAT range, a link-local range (which includes the
 * 169.254.169.254 cloud metadata endpoint), a unique-local or site-local
 * IPv6 range, or a well-known metadata hostname. Local lab targets are
 * legitimate engagement targets, so restricted hosts are not blanket-blocked:
 * callers allow them only when explicitly listed in-scope (see
 * {@link assessPrivateHost}).
 *
 * This module is pure and runtime-agnostic (no `node:dns` import) so it can
 * be bundled into the browser UI and the zero-dependency extension. DNS
 * resolution is injected by callers via {@link HostAddressResolver}.
 */

export type HostAddressResolver = (hostname: string) => Promise<readonly string[]>;

const RESTRICTED_IPV4_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
] as const;

/** Alibaba Cloud metadata endpoint; already inside 100.64.0.0/10, listed explicitly. */
const METADATA_IPV4_ADDRESSES = new Set(["100.100.100.200"]);

function expandIpv6Groups(raw: string): number[] | null {
  let ip = raw.trim().toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx > 0) ip = ip.slice(0, zoneIdx);
  if (!isIpv6(ip)) return null;

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const hasCompression = halves.length === 2;

  const convertSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (i === parts.length - 1 && part.includes(".")) {
        const octets = part.split(".").map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
        out.push(((octets[0]! << 8) | octets[1]!) & 0xffff, ((octets[2]! << 8) | octets[3]!) & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };

  const left = convertSide(halves[0] ?? "");
  const right = convertSide(halves[1] ?? "");
  if (!left || !right) return null;
  const total = left.length + right.length;
  if (hasCompression) {
    if (total > 7) return null;
    return [...left, ...new Array<number>(8 - total).fill(0), ...right];
  }
  return total === 8 ? [...left, ...right] : null;
}

function isRestrictedIpv4(ip: string): boolean {
  if (METADATA_IPV4_ADDRESSES.has(ip)) return true;
  return RESTRICTED_IPV4_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
}

function embeddedIpv4(groups: number[]): string {
  const g6 = groups[6]!;
  const g7 = groups[7]!;
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

/**
 * Whether an IP literal (IPv4, IPv6, or IPv4-mapped/compatible IPv6) falls in
 * a private, loopback, link-local, unique-local, site-local, CGNAT, or
 * cloud-metadata range. Non-IP input returns false; use
 * {@link isPrivateOrRestrictedHost} for hostnames.
 */
export function isPrivateOrRestrictedIp(rawIp: string): boolean {
  const h = normalizeHost(rawIp);
  if (!h) return true;
  if (isIp(h)) return isRestrictedIpv4(h);

  const groups = expandIpv6Groups(h);
  if (!groups) return false;

  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // :: unspecified
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return true; // ::1

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) IPv6 embed an IPv4 address.
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const firstSixZero = groups.slice(0, 6).every((g) => g === 0);
  if (isV4Mapped || firstSixZero) return isRestrictedIpv4(embeddedIpv4(groups));

  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (incl. fd00:ec2::254)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  return false;
}

function isRestrictedHostname(h: string): boolean {
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "metadata.google.internal" ||
    h.endsWith(".metadata.google.internal")
  );
}

/**
 * Whether a host literal itself is private/loopback/metadata: `localhost`
 * (and subdomains), `metadata.google.internal` (and subdomains), ambiguous
 * numeric IP spellings (octal/hex/integer forms resolvers disagree on), or a
 * restricted IP literal per {@link isPrivateOrRestrictedIp}. Ordinary domain
 * names return false here; use {@link assessPrivateHost} to also check every
 * DNS A/AAAA record the name resolves to. Empty hosts fail closed (true).
 */
export function isPrivateOrRestrictedHost(rawHost: string): boolean {
  const h = normalizeHost(rawHost);
  if (!h) return true;
  if (isRestrictedHostname(h)) return true;
  if (isAmbiguousIpLiteral(h)) return true;
  if (isIp(h) || isIpv6(h)) return isPrivateOrRestrictedIp(h);
  return false;
}

/**
 * Whether a resolved IP address is explicitly covered by an in-scope entry
 * (exact IP or CIDR) without also being covered by an out-of-scope entry.
 */
export function isIpExplicitlyInScope(rawIp: string, scope: Scope | null | undefined): boolean {
  if (!scope) return false;
  const h = normalizeHost(rawIp);
  if (!h) return false;
  if (scope.outOfScope.some((entry) => matchesScopeEntry(h, entry))) return false;
  return scope.inScope.some((entry) => matchesScopeEntry(h, entry));
}

export interface PrivateHostAssessment {
  /** Normalized host that was assessed. */
  host: string;
  /** True when the host literal itself is restricted (see {@link isPrivateOrRestrictedHost}). */
  literalRestricted: boolean;
  /** True when the literal is a restricted hostname (`localhost`, metadata name). */
  restrictedHostname: boolean;
  /** True when the host itself matches an in-scope entry (and no out-of-scope entry). */
  literalExplicitlyInScope: boolean;
  /** All addresses the host resolves to (the literal itself for IP hosts); empty when unresolved. */
  resolvedAddresses: string[];
  /** Resolved addresses that fall in restricted ranges. */
  restrictedResolvedAddresses: string[];
  /** Restricted resolved addresses not explicitly approved by an in-scope IP/CIDR listing. */
  unapprovedRestrictedAddresses: string[];
  /** Restricted resolved addresses matched by an out-of-scope entry. */
  outOfScopeResolvedAddresses: string[];
  /** True when DNS resolution was attempted but produced no addresses. */
  resolutionFailed: boolean;
  /**
   * True when the host may only be touched after operator confirmation: a
   * restricted literal that is not explicitly in-scope (and not approved via
   * its resolved addresses), or any restricted resolved address that is not
   * explicitly approved by an in-scope IP/CIDR entry.
   */
  requiresOperatorConfirmation: boolean;
  reason: string;
}

async function resolveWithTimeout(
  resolver: HostAddressResolver,
  hostname: string,
  timeoutMs: number,
): Promise<readonly string[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = Promise.resolve()
    .then(() => resolver(hostname))
    .catch(() => null);
  // Avoid an unhandled rejection if the resolver settles after the timeout wins.
  void attempt.catch(() => {});
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Assess a host against private/restricted rules, optionally resolving domain
 * names through the injected resolver and checking **every** A/AAAA record.
 *
 * Policy:
 * - Restricted IP literals and restricted hostnames require an explicit
 *   in-scope listing of the host itself (`literalExplicitlyInScope`), except
 *   that a restricted hostname whose resolved addresses are all approved by
 *   in-scope IP/CIDR entries is also allowed.
 * - For ordinary domain names, a resolved private/restricted address is
 *   approved only when that address itself is explicitly listed in-scope by
 *   exact IP or CIDR (and not out-of-scope). An in-scope hostname alone does
 *   not approve a private resolution (DNS-rebinding guard).
 * - Resolution failures/timeouts fail open for the resolved dimension only:
 *   the literal check above still applies, and no addresses are reported.
 *   Callers that need stronger guarantees must pin validated addresses at
 *   dial time.
 *
 * @param resolver Injected DNS lookup returning all A/AAAA addresses. Omit to
 *   assess the literal only.
 * @param opts.timeoutMs Bound on the injected resolver (default 2000).
 */
export async function assessPrivateHost(
  rawHost: string,
  scope: Scope | null | undefined,
  resolver?: HostAddressResolver,
  opts?: { timeoutMs?: number | undefined },
): Promise<PrivateHostAssessment> {
  const host = normalizeHost(rawHost);
  const base = {
    host,
    literalRestricted: true,
    restrictedHostname: false,
    literalExplicitlyInScope: false,
    resolvedAddresses: [] as string[],
    restrictedResolvedAddresses: [] as string[],
    unapprovedRestrictedAddresses: [] as string[],
    outOfScopeResolvedAddresses: [] as string[],
    resolutionFailed: false,
    requiresOperatorConfirmation: true,
    reason: "",
  };
  if (!host) {
    return { ...base, reason: "Empty host is treated as restricted" };
  }

  const literalRestricted = isPrivateOrRestrictedHost(host);
  const restrictedHostname = isRestrictedHostname(host);
  const literalExplicitlyInScope = scope ? evaluateScopeHost(host, scope).verdict === "in_scope" : false;
  const isIpLiteral = isIp(host) || isIpv6(host);

  let resolvedAddresses: string[] = [];
  let resolutionFailed = false;
  if (isIpLiteral) {
    resolvedAddresses = [host];
  } else if (resolver) {
    const records = await resolveWithTimeout(resolver, host, opts?.timeoutMs ?? 2000);
    if (records === null) {
      resolutionFailed = true;
    } else {
      resolvedAddresses = [...new Set(records.map((addr) => normalizeHost(addr)).filter(Boolean))];
      resolutionFailed = resolvedAddresses.length === 0;
    }
  }

  const restrictedResolvedAddresses: string[] = [];
  const unapprovedRestrictedAddresses: string[] = [];
  const outOfScopeResolvedAddresses: string[] = [];
  for (const addr of resolvedAddresses) {
    if (!isPrivateOrRestrictedIp(addr)) continue;
    restrictedResolvedAddresses.push(addr);
    const outOfScope = scope ? scope.outOfScope.some((entry) => matchesScopeEntry(addr, entry)) : false;
    if (outOfScope) {
      outOfScopeResolvedAddresses.push(addr);
      unapprovedRestrictedAddresses.push(addr);
      continue;
    }
    if (scope && isIpExplicitlyInScope(addr, scope)) continue;
    // An explicitly listed restricted hostname (localhost / metadata name)
    // approves its resolutions; ordinary in-scope domains do not (rebinding).
    if (restrictedHostname && literalExplicitlyInScope) continue;
    unapprovedRestrictedAddresses.push(addr);
  }

  const literalApprovedViaResolution =
    literalRestricted &&
    restrictedResolvedAddresses.length > 0 &&
    unapprovedRestrictedAddresses.length === 0 &&
    outOfScopeResolvedAddresses.length === 0;
  const requiresOperatorConfirmation =
    unapprovedRestrictedAddresses.length > 0 ||
    (literalRestricted && !literalExplicitlyInScope && !literalApprovedViaResolution);

  let reason = `Host "${host}" is not restricted`;
  if (requiresOperatorConfirmation) {
    const parts: string[] = [];
    if (literalRestricted && !literalExplicitlyInScope && !literalApprovedViaResolution) {
      parts.push(`"${host}" is a private/loopback/metadata host that is not explicitly in-scope`);
    }
    if (unapprovedRestrictedAddresses.length > 0) {
      parts.push(
        `"${host}" resolves to restricted address(es) ${unapprovedRestrictedAddresses.join(", ")} not explicitly listed in-scope by IP/CIDR`,
      );
    }
    if (outOfScopeResolvedAddresses.length > 0) {
      parts.push(`restricted address(es) ${outOfScopeResolvedAddresses.join(", ")} match out-of-scope entries`);
    }
    reason = parts.join("; ");
  }

  return {
    host,
    literalRestricted,
    restrictedHostname,
    literalExplicitlyInScope,
    resolvedAddresses,
    restrictedResolvedAddresses,
    unapprovedRestrictedAddresses,
    outOfScopeResolvedAddresses,
    resolutionFailed,
    requiresOperatorConfirmation,
    reason,
  };
}
