import { describe, expect, test } from "bun:test";
import type { ActivityEvent } from "@riftor/contracts";
import { activityGroupTypes, activityMatches, formatActivityDay, linkForActivity } from "./activityTimeline.ts";
import { applyNavParams, extractTokenFromUrl, parseNavParams } from "./urlState.ts";

describe("navigation URL state", () => {
  test("round-trips navigation state and drops defaults", () => {
    const search = applyNavParams("", {
      engagementId: "eng_1",
      tab: "findings",
      sessionId: "ses_9",
      findingId: "fnd_2",
      findingReview: "needs_review",
      findingSeverity: "high",
      findingQuery: "xss",
      assetFilter: "all",
      opsFilter: "all",
      onlyRemaining: false,
    });
    expect(search).toBe("?eng=eng_1&tab=findings&session=ses_9&finding=fnd_2&review=needs_review&severity=high&fq=xss");
    expect(parseNavParams(search)).toEqual({
      engagementId: "eng_1",
      tab: "findings",
      sessionId: "ses_9",
      findingId: "fnd_2",
      findingReview: "needs_review",
      findingSeverity: "high",
      findingQuery: "xss",
    });
    expect(applyNavParams("", { tab: "dashboard" })).toBe("");
  });

  test("preserves unrelated query params and replaces owned ones", () => {
    const next = applyNavParams("?utm=x&tab=ops&eng=old", { engagementId: "eng_new", tab: "activity", activityQuery: "nmap" });
    const p = new URLSearchParams(next);
    expect(p.get("utm")).toBe("x");
    expect(p.get("eng")).toBe("eng_new");
    expect(p.get("tab")).toBe("activity");
    expect(p.get("aq")).toBe("nmap");
    expect(p.getAll("tab")).toHaveLength(1);
  });

  test("ignores invalid tabs and filters from the URL", () => {
    expect(parseNavParams("?tab=../../admin&assets=everything&ops=all&remaining=yes")).toEqual({ opsFilter: "all" });
    expect(parseNavParams("?assets=untested&remaining=1")).toEqual({ assetFilter: "untested", onlyRemaining: true });
  });

  test("strips only the token from hash and query", () => {
    expect(extractTokenFromUrl("?eng=eng_1&tab=ops", "#token=abc")).toEqual({
      token: "abc",
      search: "?eng=eng_1&tab=ops",
      hash: "",
    });
    expect(extractTokenFromUrl("?token=qq&eng=eng_1", "")).toEqual({ token: "qq", search: "?eng=eng_1", hash: "" });
    expect(extractTokenFromUrl("?token=qq", "#token=hh&x=1")).toEqual({ token: "hh", search: "", hash: "#x=1" });
    expect(extractTokenFromUrl("?eng=e", "")).toEqual({ token: null, search: "?eng=e", hash: "" });
  });
});

describe("activity timeline helpers", () => {
  const ev: ActivityEvent = {
    id: "act_1",
    engagementId: "eng_1",
    type: "finding.reviewed",
    actor: "alice",
    actorKind: "operator",
    targetId: "fnd_1",
    targetKind: "finding",
    summary: "Finding #1 marked approved.",
    detail: { rationale: "Confirmed with PoC" },
    createdAt: "2026-01-02T10:00:00.000Z",
  };

  test("matches live events against the same filters the server applies", () => {
    expect(activityMatches(ev, {})).toBe(true);
    expect(activityMatches(ev, { types: activityGroupTypes("findings") })).toBe(true);
    expect(activityMatches(ev, { types: activityGroupTypes("approvals") })).toBe(false);
    expect(activityMatches(ev, { query: "POC" })).toBe(true);
    expect(activityMatches(ev, { query: "ALICE" })).toBe(true);
    expect(activityMatches(ev, { query: "nmap" })).toBe(false);
    expect(activityMatches(ev, { sessionId: "ses_x" })).toBe(false);
  });

  test("deep-links each target kind to the right place", () => {
    expect(linkForActivity(ev)).toEqual({ kind: "nav", label: "Open finding", intent: { tab: "findings", findingId: "fnd_1" } });
    expect(linkForActivity({ ...ev, targetKind: "session", targetId: "ses_1" })).toMatchObject({
      intent: { tab: "ops", sessionId: "ses_1" },
    });
    expect(linkForActivity({ ...ev, targetKind: "approval", targetId: "apr_1" })).toEqual({
      kind: "approval",
      label: "Open approval",
      approvalId: "apr_1",
    });
    expect(linkForActivity({ ...ev, targetKind: "evidence" })).toBeNull();
    const { targetId: _, ...withoutTarget } = ev;
    expect(linkForActivity(withoutTarget)).toBeNull();
  });

  test("labels days relative to now", () => {
    const now = new Date(2026, 0, 2, 15, 0);
    expect(formatActivityDay(new Date(2026, 0, 2, 1, 0).toISOString(), now)).toBe("Today");
    expect(formatActivityDay(new Date(2026, 0, 1, 23, 0).toISOString(), now)).toBe("Yesterday");
  });
});
