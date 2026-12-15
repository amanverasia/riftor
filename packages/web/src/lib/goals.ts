import type { ExplorationNode } from "@riftor/contracts";

const isActive = (node: ExplorationNode) => node.status === "in_progress" || node.status === "open";

/** What the plan is about right now. Expects the nodes in the order in which they were created. */
export function currentPlan(nodes: readonly ExplorationNode[]): {
  /** The newest goal that is being worked on, or else the newest of all. */
  goal: ExplorationNode | undefined;
  active: boolean;
  /** The newest steps first. */
  intents: ExplorationNode[];
} {
  const goals = nodes.filter((node) => node.kind === "goal");
  const goal = goals.filter(isActive).at(-1) ?? goals.at(-1);
  return {
    goal,
    active: goal !== undefined && isActive(goal),
    intents: nodes.filter((node) => node.kind === "intent").slice(-4).reverse(),
  };
}
