import type {
  MachineReadiness,
  NoiseProfile,
  ScopeMode,
  SessionProviderBinary,
} from "@riftor/contracts";

export type WizardStep = "scope" | "runtime" | "review";
export const WIZARD_STEPS: readonly WizardStep[] = ["scope", "runtime", "review"];

export interface ScopeDraft {
  name: string;
  target: string;
  mode: ScopeMode;
  noiseProfile: NoiseProfile;
  /** One rule per line. */
  inScopeText: string;
  /** One rule per line. */
  outOfScopeText: string;
}

export const EMPTY_SCOPE_DRAFT: ScopeDraft = {
  name: "",
  target: "",
  mode: "strict",
  noiseProfile: "balanced",
  inScopeText: "",
  outOfScopeText: "",
};

export function splitRules(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\r\n,]+/)) {
    const rule = raw.trim();
    if (!rule || seen.has(rule.toLowerCase())) continue;
    seen.add(rule.toLowerCase());
    out.push(rule);
  }
  return out;
}

/** Merge rules parsed from pasted program text into the draft, de-duplicating case-insensitively. */
export function mergeParsedScope(
  draft: ScopeDraft,
  parsed: { inScope: string[]; outOfScope: string[] },
): { draft: ScopeDraft; addedIn: number; addedOut: number } {
  const curIn = splitRules(draft.inScopeText);
  const curOut = splitRules(draft.outOfScopeText);
  const nextIn = splitRules([...curIn, ...parsed.inScope].join("\n"));
  const nextOut = splitRules([...curOut, ...parsed.outOfScope].join("\n"));
  const target = draft.target.trim() || nextIn[0] || "";
  return {
    draft: { ...draft, target, inScopeText: nextIn.join("\n"), outOfScopeText: nextOut.join("\n") },
    addedIn: nextIn.length - curIn.length,
    addedOut: nextOut.length - curOut.length,
  };
}

/** The in-scope list sent to the server: explicit rules, or the primary target alone. */
export function effectiveInScope(draft: ScopeDraft): string[] {
  const rules = splitRules(draft.inScopeText);
  const target = draft.target.trim();
  if (target && !rules.some((r) => r.toLowerCase() === target.toLowerCase())) rules.unshift(target);
  return rules;
}

/** Returns a plain-language problem with the scope step, or null when it can continue. */
export function validateScopeDraft(draft: ScopeDraft): string | null {
  if (!draft.name.trim()) return "Give the engagement a name.";
  if (!draft.target.trim()) return "Enter the primary in-scope target.";
  const inScope = effectiveInScope(draft).map((r) => r.toLowerCase());
  const overlap = splitRules(draft.outOfScopeText).find((r) => inScope.includes(r.toLowerCase()));
  if (overlap) return `"${overlap}" is listed as both in scope and out of scope.`;
  return null;
}

export function buildEngagementPayload(draft: ScopeDraft) {
  return {
    name: draft.name.trim(),
    noiseProfile: draft.noiseProfile,
    scope: {
      target: draft.target.trim(),
      inScope: effectiveInScope(draft),
      outOfScope: splitRules(draft.outOfScopeText),
      mode: draft.mode,
    },
  };
}

/** Prefer a signed-in provider; otherwise a usable/unverified one; otherwise any installed one. */
export function pickDefaultProvider(readiness: MachineReadiness | null): SessionProviderBinary | null {
  if (!readiness) return null;
  const signedIn = readiness.providers.find((p) => p.installed && p.auth === "ok");
  if (signedIn) return signedIn.provider;
  const usable = readiness.providers.find((p) => p.installed && p.auth !== "missing" && p.auth !== "expired");
  if (usable) return usable.provider;
  return readiness.providers.find((p) => p.installed)?.provider ?? null;
}

export interface LaunchCheck {
  ok: boolean;
  reason?: string;
}

/** Whether "Create & start session" may run on this machine/provider. */
export function canLaunchSession(
  readiness: MachineReadiness | null,
  provider: SessionProviderBinary | null,
): LaunchCheck {
  if (!readiness) return { ok: false, reason: "Run the readiness check first." };
  if (readiness.status === "blocked") {
    const first = readiness.issues.find((i) => i.severity === "blocker");
    return { ok: false, reason: first ? first.title : "This machine is not ready." };
  }
  if (!provider) return { ok: false, reason: "Choose an agent runtime." };
  const p = readiness.providers.find((x) => x.provider === provider);
  if (!p?.installed) return { ok: false, reason: `${provider} is not installed on this machine.` };
  if (p.auth === "missing") return { ok: false, reason: `${provider} has no working model credentials.` };
  if (
    p.auth === "expired" &&
    readiness.issues.some((i) => i.code === "provider_auth_expired" && i.provider === provider && i.severity === "blocker")
  ) {
    return { ok: false, reason: `${provider} credentials have expired.` };
  }
  return { ok: true };
}

export const READINESS_TEXT: Record<MachineReadiness["status"], string> = {
  ready: "Ready",
  degraded: "Ready with warnings",
  blocked: "Blocked",
};

export const AUTH_TEXT: Record<MachineReadiness["providers"][number]["auth"], string> = {
  ok: "Signed in",
  expired: "Credentials expired",
  missing: "No credentials",
  unknown: "Could not verify",
  not_checked: "Not checked",
};
