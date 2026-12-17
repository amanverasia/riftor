import { describe, expect, test } from "bun:test";
import type { TuiModel } from "./model.ts";
import { type Screen, styleOf } from "./screen.ts";
import {
  ADMIN,
  at,
  makeActivity,
  makeApproval,
  makeEngagement,
  makeFinding,
  makeMachine,
  makeMessage,
  makeNode,
  makeSession,
  modelWith,
  T0,
  VIEWER,
} from "./testFixtures.ts";
import { initialUi, type UiState } from "./ui.ts";
import { listWindow, MIN_HEIGHT, MIN_WIDTH, paneCapacity, paneGrid, paneRects, render, sidebarWidth, transcriptSize } from "./views.ts";

const BASE = "http://127.0.0.1:7777";
const NOW = T0 + 60_000;

function draw(model: TuiModel, ui: Partial<UiState> = {}, cols = 150, rows = 40, now = NOW): Screen {
  return render({ model, ui: { ...initialUi(), ...ui }, now, baseUrl: BASE }, cols, rows);
}

/**
 * The style of the first cell that shows `text`, on the first line with it, or the last line
 * for what an overlay draws over the window. The fixtures have no wide characters.
 */
function styleAt(screen: Screen, text: string, last = false) {
  const lines = screen.lines();
  const matches = lines.flatMap((line, i) => (line.includes(text) ? [i] : []));
  const y = (last ? matches.at(-1) : matches[0]) ?? -1;
  if (y < 0) throw new Error(`"${text}" is not on screen:\n${screen.text()}`);
  return styleOf(screen.styles[y * screen.width + (lines[y] ?? "").indexOf(text)] ?? -1);
}

/** A busy engagement: a planner with two subagents, an approval, a dropped node, findings. */
function busy(principal = ADMIN): TuiModel {
  return modelWith({
    principal,
    engagements: [makeEngagement({ budgetUsd: 20 }), makeEngagement({ id: "eng_2", name: "Beta", slug: "beta", scope: { target: "beta.test", inScope: [], outOfScope: [], mode: "strict" } })],
    machines: [makeMachine(), makeMachine({ id: "mch_2", name: "kali-lab-02", status: "offline", updatedAt: at(30) })],
    sessions: [
      makeSession({ id: "lead", title: "Storefront planner", role: "planner", costUsd: 6.84, createdAt: at(1) }),
      makeSession({ id: "auth", title: "Auth tests", parentSessionId: "lead", status: "blocked", costUsd: 3, createdAt: at(2) }),
      makeSession({ id: "inj", title: "Search injection", parentSessionId: "lead", costUsd: 2.5, createdAt: at(3) }),
      makeSession({ id: "edge", title: "Edge sweep", role: "recon", machineId: "mch_2", connectionWarning: "machine_offline", costUsd: 0.9, createdAt: at(4) }),
      makeSession({ id: "old", title: "Archived recon", status: "archived" }),
    ],
    approvals: [makeApproval({ sessionId: "auth" })],
    snapshot: {
      engagement: makeEngagement({ budgetUsd: 20 }),
      findings: [makeFinding({ createdBySessionId: "inj" }), makeFinding({ id: "fnd_2", number: 2, title: "IDOR on orders", reviewState: "approved" })],
      exploration: [
        makeNode({ id: "goal", title: "Find injection flaws" }),
        makeNode({ id: "i1", kind: "intent", title: "Test search", parentId: "goal", assignedSessionId: "inj" }),
        makeNode({ id: "i2", kind: "intent", title: "Check sessions", status: "blocked", parentId: "goal" }),
        makeNode({ id: "i3", kind: "intent", title: "Map the API", status: "open", parentId: "goal" }),
        makeNode({ id: "f1", kind: "fact", title: "3 APIs", parentId: "i1" }),
      ],
      methodology: [{ id: "m1", engagementId: "eng_1", category: "Injection", name: "SQL injection", checked: true, updatedAt: at(0) }],
    },
  });
}

describe("render", () => {
  test("asks for a bigger terminal below the minimum", () => {
    const text = draw(busy(), {}, MIN_WIDTH - 1, MIN_HEIGHT).text();
    expect(text).toContain(`Make the terminal at least ${MIN_WIDTH}×${MIN_HEIGHT}`);
  });

  test("without an engagement, says where to create one", () => {
    const model = modelWith({ engagements: [], snapshot: null });
    expect(draw(model).text()).toContain("Create one in the web app, or with `riftor engagements create`.");
    model.connection = "connecting";
    expect(draw(model).text()).toContain("Loading…");
    expect(draw(model).text()).toContain("◌ connecting");
  });

  test("says when the engagement is still loading", () => {
    expect(draw(modelWith({ snapshot: null })).text()).toContain("Loading Acme storefront…");
  });
});

describe("overview", () => {
  test("shows what needs a person, the agents, the goal, the fleet and the activity", () => {
    const model = busy();
    model.setActivity("eng_1", [makeActivity({ summary: "Started recon session \"Edge sweep\" on kali-lab-02." })]);
    const screen = draw(model, {}, 170, 44);
    const text = screen.text();
    const status = screen.lines()[0] ?? "";
    for (const part of ["Acme storefront", "strict *.acme-shop.test", "● kali-lab-01", "○ kali-lab-02 30s", "$14.24/$20.00 71%", "1 approval", "Operator (Master):admin", "● live"]) {
      expect(status).toContain(part);
    }
    expect(text).toContain("needs you  4");
    expect(text).toContain("◆ gate     Unlisted Bash Target");
    expect(text).toContain("▲ node     kali-lab-02 is offline · 1 active session affected");
    expect(text).toContain("★ review   #1 SQL injection in search · critical");
    // The approval: its command, and every key with what it does.
    expect(text).toContain("Unlisted host: static.acmecdn.test");
    expect(text).toContain("curl -s https://static.acmecdn.test/");
    expect(text).not.toContain("Allow anyway?");
    expect(text).toContain(" a  allow once    h  allow static.acmecdn.test for the engagement    d  deny");
    expect(text).toContain("agents  4 · 1 archived");
    expect(text).toContain("├─ Auth tests");
    expect(text).toContain("node offline");
    expect(text).toContain("goal Find injection flaws");
    expect(text).toContain("Search injection");
    expect(text).toContain("fact 3 APIs");
    expect(text).toContain("· Map the API");
    expect(text).toContain("blocked");
    expect(text).toContain("○ kali-lab-02    node  offline 30s");
    expect(text).toContain("checks");
    expect(text).toContain("1/1");
    expect(text).toContain("✓ stored evidence chain verified");
    expect(text).toContain('Started recon session "Edge sweep" on');
    expect(text).toContain(" 0:overview* ");
    expect(text).toContain(" 2:findings↗ ");
    // The selected row is highlighted, and the approval is drawn in the warning colour.
    expect(styleAt(screen, "Unlisted Bash Target").inverse).toBe(true);
    expect(styleAt(screen, "┌─ approval").fg).toBe("yellow");
  });

  test("on a narrow terminal the sections stack, and lists say what they hide", () => {
    const model = busy();
    model.apply({ type: "finding.upserted", finding: makeFinding({ id: "fnd_3", number: 3, title: "Third" }) });
    model.apply({ type: "finding.upserted", finding: makeFinding({ id: "fnd_4", number: 4, title: "Fourth" }) });
    const screen = draw(model, {}, 100, 30);
    const text = screen.text();
    expect(text).toMatch(/needs you {2}6 · ↓\d more/);
    expect(text).toContain("agents  4 · 1 archived");
    // The status line gives up the clock and sign-in label before the spend.
    expect(screen.lines()[0]).toContain("$14.24/$20.00");
    expect(screen.lines()[0]).not.toContain("Operator (Master)");
    // The help hint stays on the key line.
    expect(screen.lines()[28]).toContain(" ?  help");
  });

  test("the agent list can be selected instead, and the needs list says when all is clear", () => {
    const model = modelWith({ sessions: [makeSession()] });
    const screen = draw(model, { overviewFocus: "agents" }, 120, 30);
    const text = screen.text();
    expect(text).toContain("All clear: no approvals, blocked sessions, dropped nodes or");
    expect(text).toContain("The stored evidence chain is verified.");
    expect(styleAt(screen, "Search injection").inverse).toBe(true);
    expect(text).toContain(" tab  needs list");
    expect(text).toContain("No goal yet. A scan or a planner sets one.");
  });

  test("a broken evidence chain and an item that isn't an approval", () => {
    const model = modelWith({ snapshot: { evidenceChain: { valid: false, brokenAtId: "evd_9" } } });
    const text = draw(model, {}, 150, 30).text();
    expect(text).toContain("✕ chain    Stored evidence failed its SHA-256 chain");
    expect(text).toContain("from evd_9");
    expect(text).toContain("✕ integrity alert");
    expect(text).toContain(" enter  open");
  });

  test("a long approval keeps its title and keys, and says how much of it is cut", () => {
    const model = busy();
    const message = Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join("\n");
    model.apply({ type: "approval.resolved", approval: makeApproval({ sessionId: "auth", status: "approved" }) });
    model.apply({ type: "approval.created", approval: makeApproval({ id: "apr_long", sessionId: "auth", kind: "dangerous_command", title: "Run the cleanup?", message }) });
    const text = draw(model, {}, 100, 30).text();
    expect(text).toContain("Run the cleanup?");
    expect(text).toContain("step 1");
    expect(text).toMatch(/… \d+ more lines/);
    expect(text).not.toContain("step 30");
    expect(text).toContain(" a  allow once    d  deny");
  });

  test("viewers see that an operator decides, and no keys that change anything", () => {
    const screen = draw(busy(VIEWER), {}, 170, 44);
    const text = screen.text();
    expect(text).toContain("Read-only: an operator or admin decides this.");
    expect(text).not.toContain("allow once");
    expect(screen.lines()[0]).toContain("Reviewer:viewer");
    expect(styleAt(screen, "Reviewer:viewer").fg).toBe("yellow");
    // Narrow, the label goes but the warning stays.
    expect(draw(busy(VIEWER), {}, 100, 30).lines()[0]).toContain("read-only");
  });
});

describe("agents window", () => {
  function withTranscripts(model: TuiModel): TuiModel {
    model.setTranscript("lead", { messages: [makeMessage({ sessionId: "lead", kind: "tool_call", content: "", toolName: "riftor_delegate", toolInput: { role: "tester", title: "Search injection" } })] });
    model.setTranscript("auth", { messages: [makeMessage({ sessionId: "auth", content: "Fetching the session script." })] });
    model.setTranscript("inj", { messages: [makeMessage({ sessionId: "inj", role: "user", content: "Test search for injection." })] });
    model.apply({ type: "session.delta", sessionId: "inj", kind: "text", delta: "Confirmed in q" });
    return model;
  }
  const panes = { window: 1, panes: ["lead", "auth", "inj", "edge"] };

  test("shows four sessions side by side, with the session list", () => {
    const screen = draw(withTranscripts(busy()), panes, 170, 44);
    const text = screen.text();
    expect(text).toContain("sessions  4 · 1 archived");
    expect(text).toMatch(/1▸▶ Storefront planner/);
    expect(text).toContain("1 Storefront planner  omp planner @kali-lab-01 · $6.84  working");
    expect(text).toContain("› riftor_delegate role=tester \"Search injection\"");
    expect(text).toContain("Fetching the session script.");
    expect(text).toContain("» Test search for injection.");
    expect(text).toContain("Confirmed in q ▌");
    // The blocked session shows its approval, with every key.
    expect(text).toContain("Unlisted Bash Target");
    expect(text).toMatch(/ a {2}allow once +h {2}allow .+ +d {2}deny/);
    // The session on the dropped node says that nothing is lost.
    expect(text).toContain("kali-lab-02 disconnected 30s ago");
    expect(text).toContain("The agent keeps running on the node");
    expect(text).toContain(" 1:agents* ");
    expect(text).toContain(" s  steer ");
    expect(styleAt(screen, "1 Storefront planner  omp").inverse).toBe(true);
    expect(text).toContain("focused");
    expect(text).toContain("think default · $6.84");
  });

  test("narrow panes keep the status and every approval key", () => {
    const screen = draw(withTranscripts(busy()), { ...panes, pane: 1 }, 100, 30);
    const text = screen.text();
    expect(text).toContain("blocked");
    expect(text).toContain(" a  allow once    h  allow host    d  deny");
    expect(text).not.toContain("allow static.acmecdn.test for");
    expect(text).toContain("curl -s https://static.acmecdn.test/");
  });

  test("zoom shows one session across the screen", () => {
    const screen = draw(withTranscripts(busy()), { ...panes, pane: 2, zoom: true }, 150, 40);
    const text = screen.text();
    expect(text).not.toContain("sessions  4");
    expect(text).toContain("3 Search injection  omp tester @kali-lab-01 · $2.50  working");
    expect(text).not.toContain("Storefront planner  omp");
  });

  test("viewers get no keys that change a session", () => {
    const text = draw(withTranscripts(busy(VIEWER)), panes, 170, 44).text();
    expect(text).not.toContain(" s  steer ");
    expect(text).toContain(" z  zoom ");
  });

  test("transcripts that load, fail, are empty or scrolled up", () => {
    const model = busy();
    model.transcriptLoading("lead");
    model.transcriptFailed("auth", "HTTP 500");
    model.setTranscript("inj", { messages: [] });
    model.setTranscript("edge", { messages: Array.from({ length: 30 }, (_, i) => makeMessage({ sessionId: "edge", seq: i + 1, content: `line ${i + 1}` })) });
    const scroll = new Map([["edge", 5]]);
    const text = draw(model, { ...panes, scroll }, 170, 44).text();
    expect(text).toContain("loading…");
    expect(text).toContain("Could not load the transcript: HTTP 500");
    expect(text).toContain("No messages yet.");
    expect(text).toContain("↓ 5 lines below · end follows");
    expect(text).toContain("line 25");
    expect(text).not.toContain("line 30");
  });

  test("an empty pane says how to fill it", () => {
    const text = draw(busy(), { window: 1, panes: ["lead", "gone"], pane: 1 }, 170, 44).text();
    expect(text).toContain("empty pane");
    expect(text).toContain("Pick a session in the list with ↑↓ and press enter to show it");
  });
});

describe("other windows, overlays and the key line", () => {
  test("windows that aren't built yet link to the web app", () => {
    const text = draw(busy(), { window: 2 }).text();
    expect(text).toContain("findings isn't in the terminal yet");
    expect(text).toContain(`${BASE}/?eng=eng_1&tab=findings`);
    expect(text).toContain("2 findings · 1 need review · 2 critical · 0 high");
    expect(draw(busy(), { window: 4 }).text()).toContain("1 of 2 machines online");
    expect(draw(busy(), { window: 6 }).text()).toContain("2 findings would go into a report · redacted by default");
  });

  test("help, engagements and answer options", () => {
    expect(draw(busy(), { overlay: { kind: "help" } }).text()).toContain("steer the agent, or send a prompt");
    expect(draw(busy(VIEWER), { overlay: { kind: "help" } }).text()).toContain("Read-only: viewer tokens can't change anything.");
    const engagements = draw(busy(), { overlay: { kind: "engagements", index: 1 } });
    expect(engagements.text()).toContain("Acme storefront   *.acme-shop.test");
    expect(styleAt(engagements, " Beta ").inverse).toBe(true);
    const model = busy();
    model.apply({ type: "approval.created", approval: makeApproval({ id: "apr_q", kind: "agent_select", options: ["Use staging", "Use production"] }) });
    const options = draw(model, { overlay: { kind: "options", approvalId: "apr_q", index: 1 } });
    expect(options.text()).toContain("choose an answer");
    expect(styleAt(options, " 2. Use production ", true).inverse).toBe(true);
  });

  test("the key line asks, takes input and shows notices", () => {
    const model = busy();
    const confirm = draw(model, { confirm: { kind: "stop", sessionId: "inj" } }).text();
    expect(confirm).toContain('Stop "Search injection" and the commands it runs? y to stop · any other key keeps it');
    const steer = draw(model, { input: { kind: "prompt", sessionId: "inj", steer: true, text: "Report it\nseparately" } }).text();
    expect(steer).toContain("steer Search injection › Report it ↵ separately▌");
    expect(steer).toContain("enter send · esc cancel");
    const long = draw(model, { input: { kind: "answer", approvalId: "apr_1", text: `${"x".repeat(300)}END` } }, 100, 30).text();
    expect(long).toContain("answer › …");
    expect(long).toContain("xEND▌");
    const toast = { text: "Allowed once.", tone: "ok" as const, until: NOW + 1000 };
    expect(draw(model, { toast }).text()).toContain("Allowed once.");
    expect(draw(model, { toast }, 150, 40, NOW + 2000).text()).not.toContain("Allowed once.");
  });
});

describe("layout", () => {
  test("listWindow keeps the selection in view and says what is hidden", () => {
    expect(listWindow(10, 4, 0)).toEqual({ start: 0, shown: 4, note: "↓6 more" });
    expect(listWindow(10, 4, 9)).toEqual({ start: 6, shown: 4, note: "↑6 more" });
    expect(listWindow(10, 4, 5)).toEqual({ start: 2, shown: 4, note: "↑2 ↓4 more" });
    expect(listWindow(3, 4, 1)).toEqual({ start: 0, shown: 3, note: "" });
    expect(listWindow(0, 4, 0)).toEqual({ start: 0, shown: 0, note: "" });
  });

  test("panes fit the terminal", () => {
    expect(paneGrid(130, 30, false)).toEqual({ cols: 2, rows: 2 });
    expect(paneGrid(100, 20, false)).toEqual({ cols: 1, rows: 1 });
    expect(paneGrid(200, 60, true)).toEqual({ cols: 1, rows: 1 });
    expect(sidebarWidth(99, false)).toBe(0);
    expect(sidebarWidth(170, false)).toBe(34);
    expect(sidebarWidth(170, true)).toBe(0);
    expect(paneCapacity(170, 44, false)).toBe(4);
    expect(paneCapacity(100, 30, false)).toBe(2);
    expect(paneCapacity(80, 20, false)).toBe(1);
    const rects = paneRects(170, 44, { zoom: false, panes: ["a", "b", "c"] });
    expect(rects).toEqual([
      { x: 35, y: 1, w: 67, h: 20 },
      { x: 103, y: 1, w: 67, h: 20 },
      { x: 35, y: 21, w: 67, h: 21 },
      { x: 103, y: 21, w: 67, h: 21 },
    ]);
    expect(paneRects(170, 44, { zoom: true, panes: ["a", "b"] })).toEqual([{ x: 0, y: 1, w: 170, h: 41 }]);
    expect(paneRects(170, 44, { zoom: false, panes: ["a"] })).toEqual([{ x: 35, y: 1, w: 135, h: 41 }]);
    expect(transcriptSize({ x: 0, y: 0, w: 60, h: 20 })).toEqual({ w: 52, h: 19 });
  });
});
