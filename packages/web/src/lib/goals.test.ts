import { expect, test } from "bun:test";
import type { ExplorationNode, ExplorationNodeKind, ExplorationNodeStatus } from "@riftor/contracts";
import { currentPlan } from "./goals.ts";

function node(kind: ExplorationNodeKind, title: string, status: ExplorationNodeStatus): ExplorationNode {
  return {
    id: title, engagementId: "eng", kind, title, detail: "", status, anchorAssetIds: [], createdAt: "", updatedAt: "",
  };
}

test("shows the newest goal that is being worked on", () => {
  const failed = node("goal", "first scan", "blocked");
  const running = node("goal", "second scan", "in_progress");
  const latest = node("goal", "third scan", "proven");
  expect(currentPlan([failed, running, latest])).toMatchObject({ goal: running, active: true });
  expect(currentPlan([node("goal", "planned", "open"), failed])).toMatchObject({ goal: { title: "planned" }, active: true });
});

test("falls back to the newest goal once none is active", () => {
  const goals = [node("goal", "first", "blocked"), node("goal", "second", "proven")];
  expect(currentPlan(goals)).toMatchObject({ goal: { title: "second" }, active: false });
  expect(currentPlan([node("fact", "a fact", "open")])).toEqual({ goal: undefined, active: false, intents: [] });
});

test("lists the four newest steps, newest first", () => {
  const steps = ["1", "2", "3", "4", "5"].map((title) => node("intent", title, "open"));
  expect(currentPlan(steps).intents.map(({ title }) => title)).toEqual(["5", "4", "3", "2"]);
});
