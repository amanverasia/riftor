import { lookup } from "node:dns/promises";
import {
  assessPrivateHost,
  evaluateScopeHost,
  isPrivateOrRestrictedHost,
  normalizeHost,
  type HostAddressResolver,
  type Scope,
} from "@riftor/contracts";

export { isPrivateOrRestrictedHost };

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const PASSTHROUGH_PROTOCOLS = new Set(["data:", "blob:"]);

const DEFAULT_RESOLVE_TIMEOUT_MS = 500;

/** Default DNS resolver: every A/AAAA record for a hostname (empty on failure). */
export async function defaultHostAddressResolver(hostname: string): Promise<string[]> {
  try {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((record) => record.address);
  } catch {
    return [];
  }
}

const REDACTED_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "proxy-authorization",
]);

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

/**
 * {@link evaluateBrowserRequestScope} plus a DNS check: for **every** request
 * type (Document navigations and subresources alike), domain hosts are
 * resolved through the injected resolver and every A/AAAA record is checked
 * against the restricted ranges. A resolved private/metadata address blocks
 * the request unless that address itself is explicitly listed in-scope by
 * exact IP/CIDR, so an in-scope hostname that rebinds to 127.0.0.1 or
 * 169.254.169.254 cannot reach local services.
 *
 * In the managed browser this is the **pre-flight** check run from the CDP
 * `Fetch.requestPaused` handler: it adds resource-type-aware rules (strict-mode
 * Document navigation) and produces operator-visible blocked-request logging.
 * It is not the enforcement point for DNS: every browser context dials through
 * a per-context pinning proxy (`pinningProxy.ts`) that resolves the host once,
 * vets every address with the same rules, and connects only to a vetted IP,
 * so a rebinding answer handed to Chromium after this check can never be
 * dialed. Resolution failures/timeouts therefore fail open here (the literal
 * check still applies) to avoid spurious blocks from the short pre-flight
 * timeout; the proxy fails closed on the same condition.
 */
export async function evaluateBrowserRequestScopeAsync(
  scope: Scope,
  urlStr: string,
  resourceType: string,
  opts?: { resolver?: HostAddressResolver | undefined; timeoutMs?: number | undefined },
): Promise<BrowserScopeDecision> {
  const syncDecision = evaluateBrowserRequestScope(scope, urlStr, resourceType);
  if (!syncDecision.allowed || !syncDecision.host) return syncDecision;

  const assessment = await assessPrivateHost(syncDecision.host, scope, opts?.resolver ?? defaultHostAddressResolver, {
    timeoutMs: opts?.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS,
  });
  if (assessment.requiresOperatorConfirmation) {
    return {
      allowed: false,
      host: syncDecision.host,
      reason: `Blocked private/loopback/metadata resolution for "${syncDecision.host}": ${assessment.reason}`,
    };
  }
  return syncDecision;
}
