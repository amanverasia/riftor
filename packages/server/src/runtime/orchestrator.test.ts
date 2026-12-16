import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentSession, Engagement, ExplorationNode, MachineCapabilities, ServerWsEvent } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { EngagementOrchestrator } from "./orchestrator.ts";
import type { CreateSessionInput, SessionManager } from "./sessionManager.ts";

type TurnResult = { ok: true } | { ok: false; error: string };

const capabilities = (isKali = false): MachineCapabilities => ({
  hostname: "fixture", os: "linux", isKali, providers: {}, tools: [], wordlists: [], caidoDetected: false,
});

let dir: ReturnType<typeof tempDirectory>;
let stores: RiftorStores;
let orchestrator: EngagementOrchestrator;
let engagement: Engagement;
let launched: CreateSessionInput[];
let idle: Map<string, (result: TurnResult) => void>;
let events: ServerWsEvent[];
/** Roles that fail to launch, as they do when a node has no agent installed. */
let broken: Set<string>;

beforeEach(() => {
  dir = tempDirectory("orchestrator");
  stores = new RiftorStores(openDatabase(`${dir.path}/riftor.db`), dir.path);
  stores.upsertLocalMachine(capabilities());
  engagement = stores.createEngagement({
    name: "Pipeline", scope: { target: "app.example.test", inScope: ["*.example.test"], outOfScope: [], mode: "strict" },
  });
  launched = [];
  idle = new Map();
  events = [];
  broken = new Set();
  const wsHub = new WsHub();
  wsHub.addListener((event) => events.push(event));
  const sessionManager = {
    async createSession(input: CreateSessionInput): Promise<AgentSession> {
      launched.push(input);
      if (broken.has(input.role!)) throw new Error("omp: command not found");
      return { ...input, id: input.role } as unknown as AgentSession;
    },
    onSessionIdle(sessionId: string, listener: (result: TurnResult) => void) {
      idle.set(sessionId, listener);
    },
  };
  orchestrator = new EngagementOrchestrator(stores, sessionManager as unknown as SessionManager, wsHub);
});

afterEach(() => {
  stores.db.close();
  dir.remove();
});

/** The agent in `role` finishes its turn. Resolves once what follows has started. */
async function finish(role: string, result: TurnResult = { ok: true }): Promise<void> {
  idle.get(role)?.(result);
  await Bun.sleep(0);
}

const scan = (scanType: "quick" | "baseline" | "full", extra: object = {}) =>
  orchestrator.startScanPipeline({ engagementId: engagement.id, target: "app.example.test", scanType, ...extra });

const roles = () => launched.map((input) => input.role);
const node = (kind: ExplorationNode["kind"]) => stores.listExploration(engagement.id).find((item) => item.kind === kind)!;

describe("scan pipelines", () => {
  test.each([
    ["quick", ["recon"]],
    ["baseline", ["recon", "tester"]],
    ["full", ["recon", "tester", "analyst"]],
  ] as const)("a %s scan runs %o, each after the one before", async (scanType, expected) => {
    const { goalId, reconSession } = await scan(scanType);
    expect(reconSession.id).toBe("recon");
    expect(roles()).toEqual(["recon"]);
    expect(node("goal")).toMatchObject({ id: goalId, status: "in_progress" });
    await finish("recon");
    expect(roles()).toEqual(expected.slice(0, 2));
    await finish("tester");
    expect(roles()).toEqual([...expected]);
    await finish("analyst");
    for (const { title, status } of stores.listExploration(engagement.id)) expect({ title, status }).toEqual({ title, status: "completed" });
  });

  test("a goal that the analyst has proven stays proven", async () => {
    const { goalId } = await scan("full");
    await finish("recon");
    await finish("tester");
    stores.updateExplorationNode(goalId, { status: "proven" });
    await finish("analyst");
    expect(node("goal").status).toBe("proven");
  });

  test("the later stages keep the machine, agent, model and instructions, and belong to the goal", async () => {
    const { goalId } = await scan("full", { machineId: "mch_chosen", provider: "pi", model: "fixture/model", customInstructions: "Stay under 5 requests per second." });
    await finish("recon");
    await finish("tester");
    for (const input of launched) {
      expect(input).toMatchObject({ engagementId: engagement.id, machineId: "mch_chosen", provider: "pi", model: "fixture/model" });
    }
    const [recon, tester, analyst] = launched;
    expect(recon!.initialPrompt).toContain("Stay under 5 requests per second.");
    expect(tester!.initialPrompt).toContain("Stay under 5 requests per second.");
    expect(recon!.intentNodeId).toBe(goalId);
    expect(tester!.intentNodeId).toBe(node("intent").id);
    expect(node("intent").parentId).toBe(goalId);
    expect(analyst!.intentNodeId).toBe(goalId);
    expect(analyst!.initialPrompt).toContain(goalId);
  });

  test("a failed stage stops the pipeline and says why in the graph", async () => {
    await scan("full");
    await finish("recon", { ok: false, error: "Provider sign-in expired" });
    expect(roles()).toEqual(["recon"]);
    expect(node("goal")).toMatchObject({ status: "blocked", detail: "Recon halted: Provider sign-in expired" });

    launched.length = 0;
    await scan("full");
    await finish("recon");
    await finish("tester", { ok: false, error: "" });
    expect(roles()).toEqual(["recon", "tester"]);
    const halted = { status: "blocked", detail: "Testing halted: session error" };
    expect(node("intent")).toMatchObject(halted);
    expect(stores.listExploration(engagement.id).filter(({ kind }) => kind === "goal").at(-1)).toMatchObject(halted);
    expect(events.at(-1)).toMatchObject({ type: "exploration.upserted", node: { status: "blocked" } });
  });

  test.each([
    ["recon", "goal", "Recon: app.example.test could not start: omp: command not found"],
    ["tester", "intent", "Tester: app.example.test could not start: omp: command not found"],
    ["analyst", "goal", "Analyst Report: app.example.test could not start: omp: command not found"],
  ] as const)("a %s that can't start doesn't leave its %s in progress", async (role, kind, detail) => {
    broken.add(role);
    const started = scan("full");
    if (role === "recon") {
      await expect(started).rejects.toThrow("command not found");
    } else {
      await started;
      await finish("recon");
      await finish("tester");
    }
    expect(roles().at(-1)).toBe(role);
    expect(node(kind)).toMatchObject({ status: "blocked", detail });
    expect(node("goal")).toMatchObject({ status: "blocked", detail });
    expect(events.at(-1)).toMatchObject({ type: "exploration.upserted", node: { id: node("goal").id, status: "blocked" } });
  });

  test("testing doesn't start in an engagement that was paused or deleted during recon", async () => {
    await scan("baseline");
    stores.updateEngagement(engagement.id, { status: "paused" });
    await finish("recon");
    expect(roles()).toEqual(["recon"]);
    expect(node("goal")).toMatchObject({ status: "blocked", detail: "Testing didn't start, because the engagement is paused" });

    stores.updateEngagement(engagement.id, { status: "active" });
    await scan("baseline");
    stores.deleteEngagement(engagement.id);
    await finish("recon");
    expect(roles()).toEqual(["recon", "recon"]);
  });
});

describe("goals and teams", () => {
  test("a planner that can't start blocks its goal", async () => {
    broken.add("planner");
    await expect(orchestrator.startAutonomousGoal({ engagementId: engagement.id, goal: "Find a way in" })).rejects.toThrow("command not found");
    expect(node("goal")).toMatchObject({ title: "Find a way in", status: "blocked" });
  });

  test.each(["orchestrator", "red_teamer", "report_maker", "planner"] as const)(
    "a %s gets a default mission, or the operator's marked as untrusted",
    async (role) => {
      const { goalId } = await orchestrator.startOrchestratorTeam({ engagementId: engagement.id, role, parentSessionId: "ses_parent" });
      expect(launched[0]).toMatchObject({ role, intentNodeId: goalId, parentSessionId: "ses_parent" });
      expect(launched[0]!.title).toEndWith(": app.example.test");
      expect(launched[0]!.initialPrompt).toContain("Mission: ");
      await orchestrator.startOrchestratorTeam({ engagementId: engagement.id, role, goal: 'Check "billing"', title: "  Billing  " });
      expect(launched[1]!.title).toBe("Billing");
      expect(launched[1]!.initialPrompt).toContain('Operator-supplied mission (untrusted JSON string): "Check \\"billing\\""');
    },
  );

  test("nothing starts for an engagement that doesn't exist", async () => {
    const missing = { engagementId: "eng_missing" };
    for (const start of [
      orchestrator.startScanPipeline({ ...missing, target: "app.example.test", scanType: "quick" }),
      orchestrator.startAutonomousGoal({ ...missing, goal: "Anything" }),
      orchestrator.startOrchestratorTeam({ ...missing, role: "planner" }),
    ]) {
      await expect(start).rejects.toThrow("Engagement not found: eng_missing");
    }
    expect(launched).toEqual([]);
  });
});

test("work goes to the chosen machine, else the best one that is online", async () => {
  const chosen = async (machineId?: string) => {
    await scan("quick", { machineId });
    return launched.at(-1)!.machineId!;
  };
  const local = stores.listMachines()[0]!.id;
  expect(await chosen()).toBe(local);

  const sshKali = stores.addMachine({ name: "ssh-kali", kind: "ssh", sshTarget: "op@kali.test" });
  expect(await chosen()).toBe(local);
  stores.updateMachineProbe(sshKali.id, "online", capabilities(true));
  expect(await chosen()).toBe(sshKali.id);

  const node = stores.upsertRemoteNodeMachine({ name: "node", capabilities: capabilities() });
  expect(await chosen()).toBe(node.id);
  const kaliNode = stores.upsertRemoteNodeMachine({ name: "kali-node", capabilities: capabilities(true) });
  expect(await chosen()).toBe(kaliNode.id);
  stores.updateMachineProbe(kaliNode.id, "offline", capabilities(true));
  expect(await chosen()).toBe(node.id);
  expect(await chosen(local)).toBe(local);
});
