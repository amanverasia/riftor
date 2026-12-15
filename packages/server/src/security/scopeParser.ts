import { isCidr, isIp, normalizeHost } from "@riftor/contracts";

export interface ParsedScopeText {
  inScope: string[];
  outOfScope: string[];
}

/**
 * Extracts domains, wildcards, IPs, and CIDRs from pasted bug-bounty policy text, CSV, or Markdown.
 * Lines under an "out of scope" / "excluded" heading go to outOfScope; everything else goes to inScope.
 */
export function parseScopeText(raw: string): ParsedScopeText {
  const inSet = new Set<string>();
  const outSet = new Set<string>();
  let inOutSection = false;

  const tokenRe =
    /(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?/gi;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (/^(?:#+\s*)?(out[- ]of[- ]scope|exclu(?:ded|sions?)|non[- ]qualifying)/.test(lower)) {
      inOutSection = true;
      continue;
    }
    if (/^(?:#+\s*)?(in[- ]scope|eligible|assets|targets)/.test(lower)) {
      inOutSection = false;
      continue;
    }

    const lineOut = inOutSection || /\b(out[- ]of[- ]scope|excluded|ineligible)\b/i.test(trimmed);
    const matches: string[] = [];
    for (const word of trimmed.split(/[^a-z0-9.*/-]+/i)) {
      // Matching takes quadratic time, and nothing this long is a hostname.
      if (word.length <= 1_000) matches.push(...(word.match(tokenRe) ?? []));
    }
    for (const rawToken of matches) {
      let cleaned = rawToken.trim().toLowerCase();
      if (!isCidr(cleaned) && !isIp(cleaned)) {
        if (cleaned.startsWith("*.")) {
          cleaned = `*.${normalizeHost(cleaned.slice(2))}`;
        } else {
          cleaned = normalizeHost(cleaned);
        }
      }
      if (!cleaned) continue;
      if (lineOut) {
        outSet.add(cleaned);
      } else {
        inSet.add(cleaned);
      }
    }
  }

  for (const o of outSet) inSet.delete(o);
  return { inScope: [...inSet], outOfScope: [...outSet] };
}
