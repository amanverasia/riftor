import { expect, test } from "bun:test";
import type { ActivityEvent } from "@riftor/contracts";
import { activityGroupTypes, activityMatches, activityTypeLabel, linkForActivity } from "./activityTimeline.ts";

test("finding deletions appear in the findings activity filter without a dead link", () => {
  const event: ActivityEvent = {
    id: "act_fixture",
    engagementId: "eng_fixture",
    type: "finding.deleted",
    actor: "Fixture operator",
    actorKind: "operator",
    targetId: "fnd_fixture",
    targetKind: "finding",
    summary: "Finding #1 deleted.",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  expect(activityTypeLabel(event.type)).toBe("Finding deleted");
  expect(activityMatches(event, { types: activityGroupTypes("findings") })).toBe(true);
  expect(linkForActivity(event)).toBeNull();
});
