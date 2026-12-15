import type { SessionErrorCategory } from "@riftor/contracts";

const PROVIDER_AUTH_PATTERNS: readonly (string | RegExp)[] = [
  /(?:^|\D)401(?:\D|$)/,
  "authentication_error",
  "invalid_api_key",
  "api key",
  "api_key",
  "expired token",
  "invalid credential",
  "credential",
  "unauthorized",
  "not authenticated",
  "login required",
  "oauth",
  "access token expired",
];

const MACHINE_OFFLINE_PATTERNS: readonly (string | RegExp)[] = [
  "is offline",
  "node offline",
  "disconnected",
  "node rpc timeout",
  "connection lost",
  "broken pipe",
  "econnrefused",
  "ehostunreach",
  "enetunreach",
];

const APPROVAL_BLOCKED_PATTERNS: readonly (string | RegExp)[] = [
  "approval gate",
  "awaiting approval",
  "out_of_scope",
  "denied by operator",
];

const PROVIDER_RUNTIME_PATTERNS: readonly (string | RegExp)[] = [
  /(?:^|\D)(?:429|500|502|503|529)(?:\D|$)/,
  "rate limit",
  "overloaded",
  "context length",
  "model not found",
  "provider error",
  "exited with code",
  "timed out",
  "timeout",
  "enoent",
  "spawn",
];

function matchesAny(text: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const pattern of patterns) {
    if (typeof pattern === "string") {
      if (text.includes(pattern)) return true;
    } else if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Classify a raw runtime or provider error message into a structured
 * `SessionErrorCategory` so Mission Control can surface targeted remediation.
 */
export function classifySessionError(message: string | null | undefined): SessionErrorCategory {
  if (!message) return "unknown";
  const normalized = message.trim().toLowerCase();
  if (!normalized) return "unknown";
  // First, because the name of the node can contain any of the words that the patterns look for.
  if (/^remote node ".*" (?:is offline|disconnected)$/.test(normalized)) return "machine_offline";

  if (matchesAny(normalized, PROVIDER_AUTH_PATTERNS)) return "provider_auth";
  if (matchesAny(normalized, MACHINE_OFFLINE_PATTERNS)) return "machine_offline";
  if (matchesAny(normalized, APPROVAL_BLOCKED_PATTERNS)) return "approval_blocked";
  if (matchesAny(normalized, PROVIDER_RUNTIME_PATTERNS)) return "provider_runtime";
  return "unknown";
}
