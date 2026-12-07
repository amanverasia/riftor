import { describe, expect, test } from "bun:test";
import type { MachineReadiness } from "@riftor/contracts";
import {
  buildEngagementPayload,
  canLaunchSession,
  EMPTY_SCOPE_DRAFT,
  effectiveInScope,
  mergeParsedScope,
  pickDefaultProvider,
  splitRules,
  validateScopeDraft,
} from "./setupWizard.ts";

function readiness(overrides: Partial<MachineReadiness> = {}): MachineReadiness {
  return {
    machineId: "mch_local",
    machineName: "local",
    kind: "local",
    status: "ready",
    online: true,
    checkedAt: "2026-01-01T00:00:00.000Z",
    providers: [
      { provider: "omp", installed: true, auth: "ok", modelCount: 3 },
      { provider: "pi", installed: false, auth: "not_checked" },
    ],
    tools: { ok: ["nmap"], broken: [] },
    issues: [],
    ...overrides,
  };
}

describe("setup wizard scope helpers", () => {
  test("splitRules trims, splits on newlines and commas, and de-duplicates case-insensitively", () => {
    expect(splitRules(" a.example.com\nA.example.com, b.example.com\n\n")).toEqual(["a.example.com", "b.example.com"]);
  });

  test("mergeParsedScope adds only new rules and fills an empty target", () => {
    const draft = { ...EMPTY_SCOPE_DRAFT, inScopeText: "api.example.com" };
    const res = mergeParsedScope(draft, {
      inScope: ["API.example.com", "*.example.com"],
      outOfScope: ["billing.example.com"],
    });
    expect(res.addedIn).toBe(1);
    expect(res.addedOut).toBe(1);
    expect(res.draft.target).toBe("api.example.com");
    expect(res.draft.inScopeText).toBe("api.example.com\n*.example.com");
    expect(res.draft.outOfScopeText).toBe("billing.example.com");
  });

  test("effectiveInScope always includes the primary target once", () => {
    expect(effectiveInScope({ ...EMPTY_SCOPE_DRAFT, target: "*.example.com" })).toEqual(["*.example.com"]);
    expect(
      effectiveInScope({ ...EMPTY_SCOPE_DRAFT, target: "*.example.com", inScopeText: "*.EXAMPLE.com\n10.0.0.0/24" }),
    ).toEqual(["*.EXAMPLE.com", "10.0.0.0/24"]);
  });

  test("validateScopeDraft requires name and target and rejects in/out overlap", () => {
    expect(validateScopeDraft(EMPTY_SCOPE_DRAFT)).toContain("name");
    expect(validateScopeDraft({ ...EMPTY_SCOPE_DRAFT, name: "Acme" })).toContain("target");
    expect(
      validateScopeDraft({ ...EMPTY_SCOPE_DRAFT, name: "Acme", target: "a.example.com", outOfScopeText: "A.example.com" }),
    ).toContain("both in scope and out of scope");
    expect(validateScopeDraft({ ...EMPTY_SCOPE_DRAFT, name: "Acme", target: "a.example.com" })).toBeNull();
  });

  test("buildEngagementPayload carries mode, noise profile, and cleaned rules", () => {
    const payload = buildEngagementPayload({
      name: " Acme ",
      target: "*.example.com",
      mode: "flexible",
      noiseProfile: "quiet",
      inScopeText: "",
      outOfScopeText: "billing.example.com, billing.example.com",
    });
    expect(payload).toEqual({
      name: "Acme",
      noiseProfile: "quiet",
      scope: { target: "*.example.com", inScope: ["*.example.com"], outOfScope: ["billing.example.com"], mode: "flexible" },
    });
  });
});

describe("setup wizard launch gating", () => {
  test("prefers a signed-in provider, then any installed one", () => {
    expect(pickDefaultProvider(null)).toBeNull();
    expect(pickDefaultProvider(readiness())).toBe("omp");
    expect(
      pickDefaultProvider(
        readiness({
          providers: [
            { provider: "omp", installed: true, auth: "missing", modelCount: 0 },
            { provider: "pi", installed: true, auth: "ok", modelCount: 2 },
          ],
        }),
      ),
    ).toBe("pi");
    expect(
      pickDefaultProvider(readiness({ providers: [{ provider: "omp", installed: true, auth: "unknown" }] })),
    ).toBe("omp");
    expect(
      pickDefaultProvider(
        readiness({
          providers: [
            { provider: "omp", installed: true, auth: "expired" },
            { provider: "pi", installed: true, auth: "unknown" },
          ],
        }),
      ),
    ).toBe("pi");
  });

  test("blocks launch on blocked machines, missing installs, missing credentials, and blocking expiry", () => {
    expect(canLaunchSession(null, "omp").ok).toBe(false);
    const blocked = canLaunchSession(
      readiness({
        status: "blocked",
        issues: [{ code: "node_offline", severity: "blocker", title: "Node kali is offline", remediation: ["x"] }],
      }),
      "omp",
    );
    expect(blocked).toEqual({ ok: false, reason: "Node kali is offline" });
    expect(canLaunchSession(readiness(), "pi").ok).toBe(false);
    expect(
      canLaunchSession(
        readiness({ status: "degraded", providers: [{ provider: "omp", installed: true, auth: "missing" }] }),
        "omp",
      ).ok,
    ).toBe(false);
    expect(
      canLaunchSession(
        readiness({
          status: "degraded",
          providers: [{ provider: "omp", installed: true, auth: "expired" }],
          issues: [
            {
              code: "provider_auth_expired",
              severity: "blocker",
              provider: "omp",
              title: "omp credentials have expired",
              remediation: ["re-login"],
            },
          ],
        }),
        "omp",
      ),
    ).toEqual({ ok: false, reason: "omp credentials have expired." });
    expect(
      canLaunchSession(
        readiness({
          status: "degraded",
          providers: [{ provider: "omp", installed: true, auth: "expired", modelCount: 2 }],
          issues: [
            {
              code: "provider_auth_expired",
              severity: "warning",
              provider: "omp",
              title: "omp credentials may have expired",
              remediation: ["re-login"],
            },
          ],
        }),
        "omp",
      ),
    ).toEqual({ ok: true });
    expect(canLaunchSession(readiness({ status: "degraded" }), "omp")).toEqual({ ok: true });
  });
});
