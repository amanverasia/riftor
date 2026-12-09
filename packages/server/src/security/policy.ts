import {
  evaluateScopeHost,
  extractHostsFromCommand,
  isInfraHost,
  isPrivateOrRestrictedHost,
  type NoiseProfile,
  type Scope,
} from "@riftor/contracts";

export interface CommandPolicyDecision {
  action: "allow" | "ask" | "block";
  reason: string;
  matchedHosts: string[];
}

const DANGEROUS_PATTERNS: ReadonlyArray<{ label: string; re: RegExp; action: "ask" | "block" }> = [
  { label: "destructive rm -rf root/home", re: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(\/|\*|~\/?\b)/i, action: "block" },
  { label: "filesystem wipe/format (mkfs/dd)", re: /\b(mkfs\.[a-z0-9]+|dd\s+if=.*of=\/dev\/)/i, action: "block" },
  { label: "fork bomb", re: /:\(\)\s*\{.*:\|:&\s*\}/, action: "block" },
  { label: "network flood / DoS utility", re: /(--flood\b|\bhping3\b|\bslowloris\b)/i, action: "ask" },
  { label: "high-rate masscan (>5000 pps)", re: /\bmasscan\b.*--rate[=\s]+([5-9]\d{3,}|\d{5,})/i, action: "ask" },
];

export function evaluateCommandPolicy(
  command: string,
  scope: Scope | null | undefined,
  _noiseProfile: NoiseProfile = "balanced",
): CommandPolicyDecision {
  const matchedHosts = extractHostsFromCommand(command);

  for (const pat of DANGEROUS_PATTERNS) {
    if (pat.re.test(command)) {
      return {
        action: pat.action,
        reason: `Dangerous command detected: ${pat.label}`,
        matchedHosts,
      };
    }
  }

  if (scope) {
    for (const host of matchedHosts) {
      if (isInfraHost(host)) continue;
      const evalRes = evaluateScopeHost(host, scope);
      if (evalRes.verdict === "out_of_scope") {
        return {
          action: "block",
          reason: evalRes.message,
          matchedHosts,
        };
      }
      if (evalRes.verdict === "unlisted" && scope.mode === "strict") {
        return {
          action: "ask",
          reason: evalRes.message,
          matchedHosts,
        };
      }
      // No loopback exemption: a private/loopback/metadata literal that is not
      // explicitly in-scope needs operator approval even in flexible mode.
      // (Sync literal check only; DNS-resolved checks run in the extension.)
      if (isPrivateOrRestrictedHost(host) && evalRes.verdict !== "in_scope") {
        return {
          action: "ask",
          reason: `Private/loopback/metadata host "${host}" is not explicitly in-scope`,
          matchedHosts,
        };
      }
    }
  }

  return {
    action: "allow",
    reason: "Allowed by engagement policy",
    matchedHosts,
  };
}

export function frameUntrustedOutput(text: string, nonce: string, source: string): string {
  const sanitized = text.replaceAll(`END_RIFTOR_UNTRUSTED_${nonce}`, "END_RIFTOR_UNTRUSTED_REDACTED");
  return `<<<RIFTOR_UNTRUSTED_${nonce} source="${source}">>>\n${sanitized}\n<<<END_RIFTOR_UNTRUSTED_${nonce}>>>`;
}

export interface NoiseFlags {
  nmapTiming: string;
  ffufRate: string;
  nucleiRateLimit: string;
  feroxThreads: string;
}

export function noiseFlagsForProfile(profile: NoiseProfile): NoiseFlags {
  switch (profile) {
    case "quiet":
      return {
        nmapTiming: "-T2 --max-retries 1",
        ffufRate: "-rate 10 -t 5",
        nucleiRateLimit: "-rl 10 -c 5",
        feroxThreads: "-t 5 --rate-limit 10",
      };
    case "aggressive":
      return {
        nmapTiming: "-T4",
        ffufRate: "-t 50",
        nucleiRateLimit: "-rl 150 -c 35",
        feroxThreads: "-t 50",
      };
    default:
      return {
        nmapTiming: "-T3",
        ffufRate: "-rate 40 -t 20",
        nucleiRateLimit: "-rl 50 -c 15",
        feroxThreads: "-t 20 --rate-limit 40",
      };
  }
}
