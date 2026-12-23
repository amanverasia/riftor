import type { Scope } from "./engagement.ts";
import { trimEndMatching } from "./text.ts";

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

const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;

/**
 * Strict dotted-quad IPv4. Leading-zero octets are rejected on purpose: URL
 * resolvers disagree on whether "010" is decimal 10 or octal 8, so an
 * ambiguous literal must never be treated as a specific address.
 */
function parseIpv4(str: string): number[] | null {
  const parts = str.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!IPV4_PART_RE.test(part)) return null;
    const num = Number(part);
    if (num > 255) return null;
    out.push(num);
  }
  return out;
}

export function isIp(str: string): boolean {
  return parseIpv4(str) !== null;
}

function parseHexGroup(part: string): number | null {
  if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
  return parseInt(part, 16);
}

/**
 * Parse an IPv6 literal into eight 16-bit groups, or null when invalid.
 * A zone identifier ("fe80::1%en0") is ignored.
 */
function parseIpv6(str: string): number[] | null {
  let s = (str || "").trim().toLowerCase();
  const zoneIdx = s.indexOf("%");
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s || !s.includes(":") || s.includes(":::")) return null;

  const halves = s.split("::");
  if (halves.length > 2) return null;
  const hasCompression = halves.length === 2;

  // An embedded dotted-quad is only valid as the very last group of the
  // whole address, so it may only appear in the right side when compressed
  // ("::1.2.3.4") or in the single side otherwise.
  const parseSide = (side: string, isLastSide: boolean): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.includes(".")) {
        if (!isLastSide || i !== parts.length - 1) return null;
        const v4 = parseIpv4(part);
        if (!v4) return null;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      const group = parseHexGroup(part);
      if (group === null) return null;
      groups.push(group);
    }
    return groups;
  };

  const left = parseSide(halves[0] ?? "", !hasCompression);
  const right = parseSide(halves[1] ?? "", true);
  if (!left || !right) return null;
  const total = left.length + right.length;

  if (hasCompression) {
    if (total > 7) return null;
    return [...left, ...new Array<number>(8 - total).fill(0), ...right];
  }
  return total === 8 ? [...left, ...right] : null;
}

export function isIpv6(str: string): boolean {
  return parseIpv6(str) !== null;
}

/** RFC 5952 canonical text form: lowercase, longest zero run compressed. */
function formatIpv6(groups: number[]): string {
  if (
    groups.length === 8 &&
    groups.slice(0, 5).every((g) => g === 0) &&
    groups[5] === 0xffff
  ) {
    const v4 = [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff];
    return `::ffff:${v4.join(".")}`;
  }

  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < groups.length; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < groups.length && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }

  const hex = groups.map((g) => g.toString(16));
  if (bestLen >= 2) {
    const left = hex.slice(0, bestStart).join(":");
    const right = hex.slice(bestStart + bestLen).join(":");
    return `${left}::${right}`;
  }
  return hex.join(":");
}

/**
 * If `ip` is an IPv4-mapped IPv6 address (::ffff:a.b.c.d or ::ffff:a00:5),
 * return the embedded IPv4 dotted-quad; otherwise return null.
 */
function mappedIpv4(ip: string): string | null {
  const g = parseIpv6(ip);
  if (!g || !g.slice(0, 5).every((x) => x === 0) || g[5] !== 0xffff) return null;
  return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
}

/** Collapse IPv4-mapped IPv6 to IPv4 so both spellings compare equal. */
function unmapIp(ip: string): string {
  return mappedIpv4(ip) ?? ip;
}

export function isCidr(str: string): boolean {
  const slash = str.indexOf("/");
  if (slash <= 0) return false;
  const network = str.slice(0, slash);
  const bitsRaw = str.slice(slash + 1);
  if (!/^\d{1,3}$/.test(bitsRaw)) return false;
  const bits = Number(bitsRaw);
  if (parseIpv4(network)) return bits >= 0 && bits <= 32;
  if (parseIpv6(network)) return bits >= 0 && bits <= 128;
  return false;
}

function ipToLong(ip: string): number {
  const parts = parseIpv4(ip) ?? [0, 0, 0, 0];
  return (
    ((parts[0]! << 24) |
      (parts[1]! << 16) |
      (parts[2]! << 8) |
      parts[3]!) >>>
    0
  );
}

export function isIpInCidr(rawIp: string, cidr: string): boolean {
  if (!isCidr(cidr)) return false;
  const slash = cidr.indexOf("/");
  let network = cidr.slice(0, slash);
  let bits = Number(cidr.slice(slash + 1));
  let ip = unmapIp(rawIp);

  // A CIDR written with a mapped network ("::ffff:10.0.0.0/104") is an IPv4
  // network in disguise: the first 96 bits are the fixed mapped prefix.
  const mappedNet = mappedIpv4(network);
  if (mappedNet && !parseIpv4(network) && bits >= 96) {
    network = mappedNet;
    bits -= 96;
  }

  const v4Ip = parseIpv4(ip);
  const v4Net = parseIpv4(network);
  if (v4Ip && v4Net) {
    // Avoid JS 32-bit shift modulo wrap when bits === 0.
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (ipToLong(ip) & mask) === (ipToLong(network) & mask);
  }

  const v6Ip = parseIpv6(ip);
  const v6Net = parseIpv6(network);
  if (!v6Ip || !v6Net) return false;

  const fullGroups = Math.floor(bits / 16);
  for (let i = 0; i < fullGroups; i++) {
    if (v6Ip[i] !== v6Net[i]) return false;
  }
  const remainder = bits % 16;
  if (remainder) {
    const mask = (0xffff << (16 - remainder)) & 0xffff;
    if ((v6Ip[fullGroups]! & mask) !== (v6Net[fullGroups]! & mask)) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* IDNA / punycode (RFC 3492) without a runtime dependency             */
/* ------------------------------------------------------------------ */

const PUNYCODE_BASE = 36;
const PUNYCODE_TMIN = 1;
const PUNYCODE_TMAX = 26;
const PUNYCODE_SKEW = 38;
const PUNYCODE_DAMP = 700;
const PUNYCODE_INITIAL_BIAS = 72;
const PUNYCODE_INITIAL_N = 128;

function punycodeAdapt(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / PUNYCODE_DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > ((PUNYCODE_BASE - PUNYCODE_TMIN) * PUNYCODE_TMAX) >> 1) {
    d = Math.floor(d / (PUNYCODE_BASE - PUNYCODE_TMIN));
    k += PUNYCODE_BASE;
  }
  return k + Math.floor(((PUNYCODE_BASE - PUNYCODE_TMIN + 1) * d) / (d + PUNYCODE_SKEW));
}

function punycodeDigitToChar(digit: number): string {
  return String.fromCharCode(digit < 26 ? 97 + digit : 22 + digit);
}

function punycodeCharToDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 22;
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97;
  return PUNYCODE_BASE;
}

function punycodeEncode(input: string): string {
  const codePoints = Array.from(input, (ch) => ch.codePointAt(0)!);
  const output: string[] = [];
  for (const cp of codePoints) if (cp < 0x80) output.push(String.fromCharCode(cp));

  const basicLength = output.length;
  let handled = basicLength;
  if (basicLength > 0) output.push("-");

  let n = PUNYCODE_INITIAL_N;
  let delta = 0;
  let bias = PUNYCODE_INITIAL_BIAS;

  while (handled < codePoints.length) {
    let next = Infinity;
    for (const cp of codePoints) if (cp >= n && cp < next) next = cp;

    delta += (next - n) * (handled + 1);
    n = next;

    for (const cp of codePoints) {
      if (cp < n) {
        delta++;
      } else if (cp === n) {
        let q = delta;
        for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
          const t =
            k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
          if (q < t) break;
          const qMinusT = q - t;
          const baseMinusT = PUNYCODE_BASE - t;
          output.push(punycodeDigitToChar(t + (qMinusT % baseMinusT)));
          q = Math.floor(qMinusT / baseMinusT);
        }
        output.push(punycodeDigitToChar(q));
        bias = punycodeAdapt(delta, handled + 1, handled === basicLength);
        delta = 0;
        handled++;
      }
    }
    delta++;
    n++;
  }
  return output.join("");
}

function punycodeDecode(input: string): string {
  const output: number[] = [];
  const delimiter = input.lastIndexOf("-");
  let pos = 0;
  if (delimiter > 0) {
    for (let i = 0; i < delimiter; i++) output.push(input.charCodeAt(i));
    pos = delimiter + 1;
  }

  let n = PUNYCODE_INITIAL_N;
  let i = 0;
  let bias = PUNYCODE_INITIAL_BIAS;

  while (pos < input.length) {
    const oldI = i;
    let weight = 1;
    for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
      if (pos >= input.length) throw new Error("invalid punycode");
      const digit = punycodeCharToDigit(input.charCodeAt(pos++));
      if (digit >= PUNYCODE_BASE) throw new Error("invalid punycode");
      i += digit * weight;
      const t =
        k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
      if (digit < t) break;
      weight *= PUNYCODE_BASE - t;
      if (!Number.isSafeInteger(weight)) throw new Error("punycode overflow");
    }
    const outLength = output.length + 1;
    bias = punycodeAdapt(i - oldI, outLength, oldI === 0);
    n += Math.floor(i / outLength);
    i %= outLength;
    if (n > 0x10ffff) throw new Error("invalid punycode");
    output.splice(i, 0, n);
    i++;
  }
  return String.fromCodePoint(...output);
}

/**
 * Map one host label to its canonical ASCII form using the same
 * compatibility-normalization + punycode scheme URL parsers use.
 */
function toAsciiLabel(label: string): string {
  if (!label) return label;
  const mapped = label.normalize("NFKC").toLowerCase().normalize("NFC");
  if (/^[\x00-\x7f]*$/.test(mapped)) {
    if (!mapped.startsWith("xn--")) return mapped;
    try {
      const decoded = punycodeDecode(mapped.slice(4));
      if (decoded) return `xn--${punycodeEncode(decoded.normalize("NFC"))}`;
    } catch {
      // Not a decodable punycode label; keep it verbatim.
    }
    return mapped;
  }
  const encoded = punycodeEncode(mapped);
  return encoded ? `xn--${encoded}` : mapped;
}

function toAsciiHost(host: string): string {
  return host.split(".").map(toAsciiLabel).join(".");
}

function percentDecode(input: string): string {
  return input.replace(/(?:%[0-9a-f]{2})+/gi, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

/**
 * Strip scheme, userinfo, path, query, fragment, port, and trailing dot down to a
 * bare host or IP. IPv6 literals are returned in RFC 5952 canonical form and
 * internationalized labels in punycode, so equivalent spellings compare equal.
 */
export function normalizeHost(input: string): string {
  let s = (input || "").trim().toLowerCase();
  if (!s) return "";
  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(s);
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split("#")[0]?.split("?")[0] ?? "";
  // WHATWG URL parsers treat "\" as "/" for special schemes, so a backslash
  // ends the authority just like a slash does.
  s = (hadScheme ? s.split(/[/\\]/)[0] : s.split("/")[0]) ?? "";
  const atIdx = s.lastIndexOf("@");
  if (atIdx >= 0) s = s.slice(atIdx + 1);

  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close > 0) s = s.slice(1, close);
  } else if (s.includes(":")) {
    const v6 = parseIpv6(s);
    if (v6) return formatIpv6(v6);
    // Take authority up to first colon: strips ":443", "--resolve host:port:ip", and ":$var".
    s = s.split(":")[0] ?? "";
  }

  s = trimEndMatching(s, /\./);
  if (!s) return "";

  if (s.includes(":")) {
    const v6 = parseIpv6(s);
    if (v6) return formatIpv6(v6);
  }

  s = percentDecode(s);
  s = s.replace(/[\u3002\uff0e\uff61]/g, ".");
  if (!s || /[$%{}]/.test(s)) return "";
  if (/[\u0000-\u0020\u007f]/.test(s) || /[/@?#\\]/.test(s)) return "";
  return trimEndMatching(toAsciiHost(s), /\./);
}

/**
 * Numeric host spellings that resolvers disagree on: leading-zero octal
 * ("010.0.0.1"), single-integer ("2130706433"), hex ("0x7f.1"), and inet_aton
 * shorthand ("127.1"). They are never treated as a specific IP and never match
 * CIDR, domain, or wildcard scope rules.
 */
export function isAmbiguousIpLiteral(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  if (isIp(h) || isIpv6(h)) return false;
  const labels = h.split(".");
  return labels.every((label) => /^(?:0x[0-9a-f]+|\d+)$/.test(label));
}

export function matchesWildcard(host: string, pattern: string): boolean {
  const raw = pattern.trim().toLowerCase();
  if (!raw.startsWith("*.")) return false;
  const suffix = normalizeHost(raw.slice(2));
  if (!suffix) return false;
  return host === suffix || host.endsWith(`.${suffix}`);
}

/**
 * Strip whitespace and stray list separators (",", ";") that commonly trail a
 * pasted scope entry ("10.10.99.0/24,").
 */
function cleanScopeEntry(entry: string): string {
  return trimEndMatching(entry || "", /[\s,;]/).replace(/^[\s,;]+/, "");
}

/**
 * True when an entry is meant to be an IP range (an IP/number-ish left side
 * followed by "/") but is not a valid CIDR. Such entries must never degrade
 * into an exact-host rule.
 */
export function isInvalidCidrEntry(entry: string): boolean {
  const e = cleanScopeEntry(entry).toLowerCase();
  const slash = e.indexOf("/");
  if (slash <= 0 || isCidr(e)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(e)) return false; // URL, not a range
  const left = e.slice(0, slash);
  const right = e.slice(slash + 1);
  const ipish = isIp(left) || isIpv6(left) || /^[0-9.]+$/.test(left) || (left.includes(":") && /^[0-9a-f:.]+$/.test(left));
  // "1.2.3.0/", "1.2.3.0/33", "1.2.3.0/24x": range-looking, not a URL path.
  return ipish && !right.includes("/") && (right === "" || /^\d/.test(right));
}

export interface ScopeEntryWarning {
  list: "inScope" | "outOfScope";
  entry: string;
  message: string;
}

/**
 * Validate engagement scope entries. Returns one warning per entry that looks
 * like a CIDR range but is not a valid one; callers should reject these.
 */
export function validateScopeEntries(scope: {
  inScope?: readonly string[];
  outOfScope?: readonly string[];
}): ScopeEntryWarning[] {
  const warnings: ScopeEntryWarning[] = [];
  for (const list of ["inScope", "outOfScope"] as const) {
    for (const entry of scope[list] ?? []) {
      if (typeof entry === "string" && isInvalidCidrEntry(entry)) {
        warnings.push({
          list,
          entry,
          message: `${list} entry "${entry}" looks like a CIDR range but is not valid (expected e.g. 10.0.0.0/8 or 2001:db8::/32)`,
        });
      }
    }
  }
  return warnings;
}

export function matchesScopeEntry(host: string, entry: string): boolean {
  const h = normalizeHost(host);
  const rawEntry = cleanScopeEntry(entry).toLowerCase();
  if (!h || !rawEntry) return false;

  if (isCidr(rawEntry)) {
    return (isIp(h) || isIpv6(h)) && isIpInCidr(h, rawEntry);
  }
  // Never let a malformed range quietly become an exact-host rule.
  if (isInvalidCidrEntry(rawEntry)) return false;

  // Ambiguous numeric spellings must not inherit a domain or wildcard match.
  if (isAmbiguousIpLiteral(h)) return false;

  if (rawEntry.startsWith("*.")) {
    return matchesWildcard(h, rawEntry);
  }

  const normalizedEntry = normalizeHost(rawEntry);
  if (!normalizedEntry) return false;

  if (h === normalizedEntry) return true;
  // IPv4-mapped IPv6 and plain IPv4 spellings of the same address are equal.
  if ((isIp(normalizedEntry) || isIpv6(normalizedEntry)) && (isIp(h) || isIpv6(h))) {
    return unmapIp(h) === unmapIp(normalizedEntry);
  }
  if (!isIp(normalizedEntry) && !isIpv6(normalizedEntry) && h.endsWith(`.${normalizedEntry}`)) {
    return true;
  }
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

  // Never guess what an ambiguous numeric spelling resolves to (octal vs
  // decimal, hex, 32-bit integer). Treat it as out of scope so the gate always
  // prompts, even in flexible mode.
  if (isAmbiguousIpLiteral(normalized)) {
    return {
      verdict: "out_of_scope",
      host: normalized,
      message: `OUT OF SCOPE: ${normalized} is an ambiguous IP literal (octal/hex/integer forms are not trusted)`,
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

/** Pentest-lab / private-network pseudo-TLDs accepted for bare command tokens. */
const BARE_LAB_TLDS = new Set([
  "htb", "thm", "lan", "corp", "home", "intranet", "localdomain", "lab", "ctf", "vl",
]);

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REGEX_META_RE = /[\[\](){}*+?|^$\\]/;
const PLAUSIBLE_TLD_RE = /^(?:[a-z]{2,}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/;

/**
 * Whether a host string is a plausible network target (valid IPv4/IPv6,
 * `localhost`, or RFC-1123 multi-label hostname with an alphabetic or punycode
 * TLD and no trailing dot or regex/glob metacharacters).
 */
export function isPlausibleHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (REGEX_META_RE.test(host)) return false;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
  const h = host.toLowerCase();
  if (h === "localhost") return true;
  if (isIp(h) || isIpv6(h)) return true;
  if (h.includes(":")) return false;
  const labels = h.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) return false;
  const tld = labels[labels.length - 1] ?? "";
  return PLAUSIBLE_TLD_RE.test(tld);
}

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
  "strings",
  "diff",
]);

/**
 * Heredoc recipients whose stdin is provably data, not code. Narrower than
 * LOCAL_FILE_CMDS: sqlite3 (`.shell`), awk (`-f -`, `system()`) and sed
 * (`-f -`, `e`) can execute their stdin, so their heredoc bodies are
 * scanned like interpreter bodies. Their data-heredoc false positives are
 * acceptable fail-closed.
 */
const HEREDOC_DATA_SINK_CMDS = new Set(
  [...LOCAL_FILE_CMDS].filter((c) => c !== "sqlite3" && c !== "awk" && c !== "sed"),
);

/** Local output generators whose arguments can still feed a downstream network tool via a pipe. */
const DATA_PIPE_CMDS = new Set(["echo", "printf"]);

const XARGS_VALUE_FLAGS = new Set([
  "-I",
  "-L",
  "-n",
  "-P",
  "-d",
  "-E",
  "-s",
  "-a",
  "-J",
  "--max-args",
  "--max-procs",
  "--max-lines",
  "--delimiter",
  "--arg-file",
  "--eof",
]);

function splitShellPipelines(cmd: string): string[][] {
  const pipelines: string[][] = [];
  let curPipeline: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flushSeg = () => {
    const trimmed = cur.trim();
    if (trimmed) curPipeline.push(trimmed);
    cur = "";
  };
  const flushPipeline = () => {
    flushSeg();
    if (curPipeline.length > 0) pipelines.push(curPipeline);
    curPipeline = [];
  };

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
        flushPipeline();
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        flushPipeline();
        i++;
        continue;
      }
      // A single unquoted `&` backgrounds the current command and starts a
      // new one, but `2>&1`, `<&3`, `&>`/`&>>` and `|&` are not separators.
      const prev = cmd[i - 1];
      if (ch === "&" && next !== ">" && prev !== ">" && prev !== "<" && prev !== "|") {
        flushPipeline();
        continue;
      }
      if (ch === "|") {
        flushSeg();
        continue;
      }
    }
    cur += ch;
  }
  flushPipeline();
  return pipelines;
}

function hasUnquotedCommandSubstitution(seg: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (!quote) quote = ch;
      else if (quote === ch) quote = null;
      continue;
    }
    if (quote !== "'") {
      if (ch === "`") return true;
      if (ch === "$" && seg[i + 1] === "(") return true;
    }
  }
  return false;
}

function extractLeadingCommand(segment: string): string {
  const tokens = segment.trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!.replace(/^[({]+/, "");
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
    if (base === "command") {
      i++;
      let isLookup = false;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (/[vV]/.test(flag)) isLookup = true;
      }
      if (isLookup) return "command";
      continue;
    }
    if (base === "xargs") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (XARGS_VALUE_FLAGS.has(flag) && i < tokens.length) {
          i++;
        }
      }
      if (i >= tokens.length) return "echo";
      continue;
    }
    return base;
  }
  return "";
}

function isNumericHostToken(host: string): boolean {
  return host
    .split(".")
    .every((label) => /^(?:0x[0-9a-f]+|\d+)$/.test(label));
}

/**
 * Validates the raw URL authority before `normalizeHost` strips brackets/ports
 * so regex classes like `[a-zA-Z0-9.-]*` are not mistaken for bracketed IPv6.
 */
function hasValidRawUrlAuthority(rawAuth: string): boolean {
  const withoutQuery = rawAuth.split("#")[0]?.split("?")[0] ?? "";
  if (!withoutQuery) return false;
  const atIdx = withoutQuery.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? withoutQuery.slice(atIdx + 1) : withoutQuery;
  if (!hostPort) return false;
  if (hostPort.startsWith("[")) {
    const bracketMatch = hostPort.match(/^\[([^\]]+)\](?::(?:\d*))?$/);
    if (!bracketMatch) return false;
    return isIpv6(bracketMatch[1] ?? "");
  }
  const rawHost = hostPort.includes(":") ? (hostPort.split(":")[0] ?? "") : hostPort;
  if (!rawHost || REGEX_META_RE.test(rawHost)) return false;
  if (rawHost.endsWith("..")) return false;
  return true;
}

export function extractHostsFromCommand(cmd: string): string[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  const out = new Set<string>();

  // Heredoc bodies are data only when every command on the heredoc's command
  // line is a non-executing local/Riftor sink (`cat > notes.txt <<EOF`).
  // When the body feeds an interpreter or shell (`bash <<EOF`,
  // `python3 - <<EOF`, `cat <<EOF | bash`) — or any command we cannot prove
  // is a data sink — the body is code, so it stays in the text and its hosts
  // are extracted like any other command. Stripping it unconditionally let
  // an interpreter heredoc reach out-of-scope/private hosts with no prompt.
  const withoutHeredocs = cmd.replace(
    /(?<!<)<<-?(?!<)\s*(['"]?)([A-Za-z0-9_]+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g,
    (match, _quote: string, _delimiter: string, offset: number) => {
      const lineStart = cmd.lastIndexOf("\n", offset - 1) + 1;
      const lineEnd = cmd.indexOf("\n", offset);
      const headerLine = cmd.slice(lineStart, lineEnd === -1 ? cmd.length : lineEnd);
      const leadingCmds = splitShellPipelines(headerLine).flatMap((pipeline) =>
        pipeline.map(extractLeadingCommand),
      );
      const dataSinkOnly =
        leadingCmds.length > 0 &&
        leadingCmds.every(
          (c) => HEREDOC_DATA_SINK_CMDS.has(c) || NON_NETWORK_RIFTOR_CMDS.has(c),
        );
      // Keep the header line either way so other commands on it are checked.
      return dataSinkOnly ? `${headerLine}\n` : match;
    },
  );

  const urlRe =
    /(?:https?|wss?|ftps?|sftp|ssh|ldaps?|rdp|smb|mysql|postgres(?:ql)?|redis|mongodb|grpc|tcp|udp|tls):\/\/([^\s'"`|;&<>()\\\/${},]+)/gi;
  const bareRe =
    /(?:^|[\s'"`=,(])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]+|[a-z]{2,})|(?:\d{1,3}\.){3}\d{1,3})/gi;

  // Explicit remote-target syntaxes whose host is not preceded by a bare-token
  // delimiter, so the regexes above miss them: `user@host[:path]` (ssh/scp/
  // rsync/git), `//host/share` (smbclient, UNC, protocol-relative URLs), and
  // `@host` server tokens (dig `@10.10.99.1`). The host token also covers
  // bracketed IPv6 and ambiguous numeric spellings, surfaced like URL hosts.
  const tokenBoundary = "(?:^|[\\s'\"`=,(;|&:-])";
  const explicitHostToken =
    "(?:\\[[^\\]\\s'\"`]+\\]|" +
    "(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:xn--[a-z0-9-]+|[a-z]{2,})|" +
    "(?:0x[0-9a-f]+|\\d+)(?:\\.(?:0x[0-9a-f]+|\\d+))*)";
  const hostBoundary = "(?![A-Za-z0-9-]|\\.[A-Za-z0-9]|\\.\\.)";
  const userAtHostRe = new RegExp(
    tokenBoundary + "(?:[A-Za-z0-9._%+\\-$]+@)(" + explicitHostToken + ")" + hostBoundary,
    "gi",
  );
  const slashSlashHostRe = new RegExp(
    tokenBoundary + "//(?:[A-Za-z0-9._%+\\-$]+@)?(" + explicitHostToken + ")" + hostBoundary,
    "gi",
  );
  const atHostRe = new RegExp(tokenBoundary + "@(" + explicitHostToken + ")" + hostBoundary, "gi");

  const addExplicitHost = (rawHost: string, rejectFileExtensions = false) => {
    const host = normalizeHost(rawHost);
    if (!host || host.startsWith("$") || host === "::") return;
    // Bracketed authorities must be genuine IPv6, not `[regex]` fragments.
    if (rawHost.startsWith("[") && !isIpv6(host)) return;
    if (NON_HOST_LITERALS.has(host)) return;
    if (rejectFileExtensions && !isIp(host) && !isIpv6(host)) {
      const tld = host.slice(host.lastIndexOf(".") + 1);
      if (FILE_EXTENSION_TLDS.has(tld)) return;
    }
    if (isPlausibleHost(host) || isNumericHostToken(host)) out.add(host);
  };

  for (const pipeline of splitShellPipelines(withoutHeredocs)) {
    const leadingCmds = pipeline.map(extractLeadingCommand);

    for (let idx = 0; idx < pipeline.length; idx++) {
      const seg = pipeline[idx]!;
      const leadingCmd = leadingCmds[idx] ?? "";
      if (NON_NETWORK_RIFTOR_CMDS.has(leadingCmd)) continue;

      if (LOCAL_FILE_CMDS.has(leadingCmd)) {
        const feedsNonLocalPipe =
          DATA_PIPE_CMDS.has(leadingCmd) &&
          leadingCmds
            .slice(idx + 1)
            .some((c) => Boolean(c) && !LOCAL_FILE_CMDS.has(c) && !NON_NETWORK_RIFTOR_CMDS.has(c));
        if (!feedsNonLocalPipe && !hasUnquotedCommandSubstitution(seg)) continue;
      }

      let match: RegExpExecArray | null;
      urlRe.lastIndex = 0;
      while ((match = urlRe.exec(seg)) !== null) {
        const rawAuth = match[1] ?? "";
        if (!hasValidRawUrlAuthority(rawAuth)) continue;
        const host = normalizeHost(rawAuth);
        if (host && !host.startsWith("$") && (isPlausibleHost(host) || isNumericHostToken(host))) {
          out.add(host);
        }
      }

      // `user@host[:path]`, `//host/share`, and `@host` (dig server) tokens.
      // A host immediately followed by `(` is a call target, not a remote host.
      for (const [re, rejectFileExtensions] of [
        [userAtHostRe, false],
        [slashSlashHostRe, false],
        [atHostRe, true],
      ] as const) {
        re.lastIndex = 0;
        while ((match = re.exec(seg)) !== null) {
          if (seg[match.index + match[0].length] === "(") continue;
          addExplicitHost(match[1] ?? "", rejectFileExtensions);
        }
      }

      // Bare IPv6 addresses and IPv6 CIDRs (IPv6 URLs are handled above).
      for (const token of seg.split(/\s+/)) {
        if (!token.includes(":")) continue;
        const cleaned = token.replace(/^[(\[{'"]+/, "").replace(/[)\]}'",;]+$/, "");
        const slash = cleaned.indexOf("/");
        const addr = slash >= 0 ? cleaned.slice(0, slash) : cleaned;
        const bits = slash >= 0 ? cleaned.slice(slash + 1) : "";
        // Skip short hex-colon fragments like "a::b" that are valid IPv6 but are
        // far more likely to be code or shell syntax.
        const hexGroups = addr.split(":").filter(Boolean);
        if (!bits && hexGroups.length < 3 && !hexGroups.some((g) => g.length >= 2)) continue;
        const host = normalizeHost(addr);
        if (!host || host === "::" || !isIpv6(host)) continue;
        if (bits && !(/^\d{1,3}$/.test(bits) && Number(bits) <= 128)) continue;
        out.add(host);
      }

      // Only match bare tokens not immediately preceded by '/' so local paths like /etc/hosts or poc/file.txt are skipped.
      bareRe.lastIndex = 0;
      while ((match = bareRe.exec(seg)) !== null) {
        const token = match[1] ?? "";
        const host = normalizeHost(token);
        if (!host || !host.includes(".")) continue;
        // A token immediately followed by `(` is a call target (`res.send(`),
        // not a bare remote host. A trailing alphanumeric/`-`/dot-label means
        // the capture is only a prefix of a longer token, so skip it too.
        const afterIdx = match.index + match[0].length;
        if (seg[afterIdx] === "(") continue;
        const afterCh = seg[afterIdx] ?? "";
        const afterNext = seg[afterIdx + 1] ?? "";
        if (/[A-Za-z0-9-]/.test(afterCh) || (afterCh === "." && /[A-Za-z0-9.]/.test(afterNext))) continue;
        if (isIp(host)) {
          out.add(host);
          continue;
        }
        if (NON_HOST_LITERALS.has(host)) continue;
        const lastDot = host.lastIndexOf(".");
        const tld = lastDot >= 0 ? host.slice(lastDot + 1) : "";
        if (FILE_EXTENSION_TLDS.has(tld)) continue;
        // Bare tokens carry no syntax proving they are remote targets, so
        // require addable-host plausibility (known/cc/punycode TLD). This
        // rejects code fragments such as `obj.value` and `d.items` while
        // keeping real hosts such as `api.example.com`.
        if (
          !isAddableHost(host) &&
          !(tld.startsWith("xn--") && isPlausibleHost(host)) &&
          !(BARE_LAB_TLDS.has(tld) && isPlausibleHost(host))
        )
          continue;
        out.add(host);
      }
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
