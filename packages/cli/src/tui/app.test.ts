import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest, ServerWsEvent } from "@riftor/contracts";
import { type RiftorServerHandle, startRiftorServer } from "@riftor/server";
import { type LiveSocket, runTui, TuiApp, type TuiOptions, type TuiTerminal } from "./app.ts";
import { agentRows, attentionItems } from "./select.ts";
import { type Scenario, seedScenario } from "./testScenario.ts";
import { render } from "./views.ts";

// Runs the TUI against a real control plane, with a terminal that records what it is sent.
const dir = mkdtempDisposableSync(join(tmpdir(), "riftor-tui-"));
let srv: RiftorServerHandle;
let scenario: Scenario;

beforeAll(async () => {
  srv = await startRiftorServer({ dataDir: join(dir.path, "server"), port: 0, host: "127.0.0.1" });
  scenario = seedScenario(srv);
});

afterAll(() => {
  srv.stop();
  dir.remove();
});

class FakeTerminal implements TuiTerminal {
  written = "";
  readonly rawModes: boolean[] = [];
  private readonly data = new Set<(chunk: string) => void>();
  private readonly resize = new Set<() => void>();

  constructor(
    public columns = 160,
    public rows = 44,
  ) {}

  write(data: string): void {
    this.written += data;
  }
  onData(listener: (chunk: string) => void): () => void {
    this.data.add(listener);
    return () => this.data.delete(listener);
  }
  onResize(listener: () => void): () => void {
    this.resize.add(listener);
    return () => this.resize.delete(listener);
  }
  setRawMode(on: boolean): void {
    this.rawModes.push(on);
  }
  type(...chunks: string[]): void {
    for (const chunk of chunks) for (const listener of this.data) listener(chunk);
  }
  resizeTo(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    for (const listener of this.resize) listener();
  }
  get listening(): number {
    return this.data.size + this.resize.size;
  }
}

class FakeSocket implements LiveSocket {
  onopen: LiveSocket["onopen"] = null;
  onmessage: LiveSocket["onmessage"] = null;
  onclose: LiveSocket["onclose"] = null;
  onerror: LiveSocket["onerror"] = null;
  closed = false;

  constructor(
    readonly url: string,
    readonly token: string,
  ) {}

  close(): void {
    this.closed = true;
  }
  open(): void {
    this.onopen?.({});
  }
  send(event: ServerWsEvent | string): void {
    this.onmessage?.({ data: typeof event === "string" ? event : JSON.stringify(event) });
  }
  drop(code = 1006): void {
    this.onclose?.({ code });
  }
}

/** Waits until `check` passes, or fails with what it last threw. */
async function eventually(check: () => void, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > end) throw error;
    }
    await Bun.sleep(20);
  }
}

/** An app on the scenario's engagement, unless `engagementId` says otherwise. */
function open(options: Partial<TuiOptions> & { token?: string; terminal?: FakeTerminal } = {}) {
  const terminal = options.terminal ?? new FakeTerminal();
  const conn = { baseUrl: srv.url, token: options.token ?? srv.config.authToken, timeoutMs: 10_000 };
  const app = new TuiApp({ engagementId: scenario.engagementId, ...options, conn, terminal });
  return { app, terminal };
}

/** What the app shows now. */
function shown(app: TuiApp, terminal: FakeTerminal): string {
  return render({ model: app.model, ui: app.ui, now: Date.now(), baseUrl: srv.url }, terminal.columns, terminal.rows).text();
}

/** Moves the agents list to `sessionId` and opens it in a pane. */
function pickAgent(app: TuiApp, terminal: FakeTerminal, sessionId: string): void {
  const to = agentRows(app.model).findIndex((row) => row.item.id === sessionId);
  expect(to).toBeGreaterThanOrEqual(0);
  const delta = to - app.ui.agentIndex;
  terminal.type(...Array<string>(Math.abs(delta)).fill(delta > 0 ? "j" : "k"), "\r");
}

/** Starts the app and waits until it is live, with the engagement loaded. */
async function live(app: TuiApp): Promise<void> {
  await app.start();
  await eventually(() => {
    expect(app.model.connection).toBe("live");
    expect(app.model.snapshot?.engagement.id).toBe(scenario.engagementId);
  });
}

function addApproval(input: Partial<ApprovalRequest> & Pick<ApprovalRequest, "kind" | "title">): ApprovalRequest {
  const approval = srv.stores.createApproval({
    engagementId: scenario.engagementId,
    sessionId: scenario.sessions.analyst,
    machineId: scenario.machines.local,
    message: "The agent asks.",
    details: {},
    ...input,
  });
  srv.wsHub.broadcast({ type: "approval.created", approval });
  return approval;
}

describe("riftor tui", () => {
  test("takes over the terminal, follows the engagement live, and gives the terminal back", async () => {
    // Without --engagement it opens the first one, the only one so far.
    const { app, terminal } = open({ engagementId: undefined });
    await live(app);
    expect(terminal.rawModes).toEqual([true]);
    expect(terminal.written.startsWith("\x1b[?1049h\x1b[?25l")).toBe(true);
    await eventually(() => expect(terminal.written).toContain("Acme storefront"));
    const text = shown(app, terminal);
    expect(text).toContain("Unlisted Bash Target");
    expect(text).toContain("Storefront planner");
    expect(app.model.principal?.role).toBe("admin");
    expect(app.model.activity.map((e) => e.summary).join("\n")).toContain("Lost connection to kali-lab-02");

    // Live events reach the screen as a change, not a full redraw.
    terminal.type("1");
    await eventually(() => expect(app.model.transcripts.get(scenario.sessions.injection)?.loading).toBe(false));
    await Bun.sleep(60);
    const before = terminal.written.length;
    srv.wsHub.broadcast({ type: "session.delta", sessionId: scenario.sessions.injection, kind: "text", delta: "Checking sort next" });
    await eventually(() => expect(shown(app, terminal)).toContain("Checking sort next ▌"));
    // Only the cells that changed are sent: the words, not the spaces between them.
    await eventually(() => expect(terminal.written.slice(before)).toContain("Checking"));
    expect(terminal.written.slice(before)).not.toContain("\x1b[2J");

    // A resize, and ctrl+l, draw everything again.
    const resized = terminal.written.length;
    terminal.resizeTo(120, 36);
    expect(terminal.written.slice(resized)).toContain("\x1b[2J");
    const redrawn = terminal.written.length;
    terminal.type("\x0c");
    await eventually(() => expect(terminal.written.slice(redrawn)).toContain("\x1b[2J"));

    terminal.type("q");
    await app.finished;
    expect(terminal.written.endsWith("\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l")).toBe(true);
    expect(terminal.rawModes).toEqual([true, false]);
    expect(terminal.listening).toBe(0);
    // Stopping twice is harmless.
    app.stop();
    expect(terminal.rawModes).toEqual([true, false]);
  });

  test("answers approvals from the overview: allow the host, deny, or pick an answer", async () => {
    const { app, terminal } = open();
    await live(app);
    // The scenario's approval is first: allow its host for the whole engagement.
    terminal.type("h");
    await eventually(() => expect(srv.stores.getApproval(scenario.approvalId)?.status).toBe("approved"));
    expect(srv.stores.getEngagement(scenario.engagementId)?.scope.inScope).toContain("static.acmecdn.test");
    await eventually(() => expect(app.ui.toast?.text).toBe("Allowed static.acmecdn.test for the engagement."));

    const question = addApproval({ kind: "agent_select", title: "Which environment?", options: ["staging", "production"] });
    await eventually(() => expect(app.model.approvals.some((a) => a.id === question.id)).toBe(true));
    terminal.type("a");
    expect(app.ui.overlay).toEqual({ kind: "options", approvalId: question.id, index: 0 });
    terminal.type("j", "\r");
    await eventually(() => expect(srv.stores.getApproval(question.id)).toMatchObject({ status: "approved", responseValue: "production" }));

    const input = addApproval({ kind: "agent_input", title: "Which account?" });
    await eventually(() => expect(app.model.approvals.some((a) => a.id === input.id)).toBe(true));
    terminal.type("a", "test", "\x7f", "\x7f", "\x15", "user-b", "\x1b\r", "\x1b[200~second\r\nline\x1b[201~", "\r");
    await eventually(() => expect(srv.stores.getApproval(input.id)).toMatchObject({ status: "approved", responseValue: "user-b\nsecond\nline" }));

    const gate = addApproval({ kind: "dangerous_command", title: "Delete the test data?" });
    await eventually(() => expect(app.model.approvals.some((a) => a.id === gate.id)).toBe(true));
    // There is nothing to allow for the host here.
    terminal.type("h");
    terminal.type("d");
    await eventually(() => expect(srv.stores.getApproval(gate.id)?.status).toBe("denied"));
    await eventually(() => expect(app.ui.toast?.text).toBe("Denied."));
    app.stop();
  }, 20_000);

  test("steers, cancels, stops and resumes sessions in the agents window", async () => {
    const { app, terminal } = open();
    await live(app);
    terminal.type("1");
    expect(app.ui.window).toBe(1);
    await eventually(() => expect(app.ui.panes).toHaveLength(4));
    // The live sessions fill the panes; the settled recon session doesn't.
    expect(app.ui.panes).not.toContain(scenario.sessions.recon);

    // Pick the injection tester in the list and show it.
    pickAgent(app, terminal, scenario.sessions.injection);
    expect(app.ui.pane).toBe(app.ui.panes.indexOf(scenario.sessions.injection));
    terminal.type("s");
    expect(app.ui.input).toMatchObject({ kind: "prompt", sessionId: scenario.sessions.injection, steer: true });
    terminal.type("Report #7 separately", "\r");
    expect(app.ui.input).toBeNull();
    // Nothing runs the agent in this test, so the control plane says so.
    await eventually(() => expect(app.ui.toast).toMatchObject({ tone: "bad", text: expect.stringContaining("is not running") }));

    terminal.type("c");
    await eventually(() => expect(app.ui.toast?.text).toBe("Cancelling the running turn…"));

    // Stopping asks first, and anything but y keeps the session.
    terminal.type("x");
    expect(app.ui.confirm).toEqual({ kind: "stop", sessionId: scenario.sessions.injection });
    terminal.type("n");
    expect(app.ui.confirm).toBeNull();
    terminal.type("x", "y");
    await eventually(() => expect(srv.stores.getSession(scenario.sessions.injection)?.status).toBe("stopped"));
    await eventually(() => expect(app.model.sessions.find((s) => s.id === scenario.sessions.injection)?.status).toBe("stopped"));
    terminal.type("s");
    expect(app.ui.toast?.text).toContain("is stopped. Resume it with R first.");
    terminal.type("c");
    expect(app.ui.toast?.text).toContain("has no running turn to cancel.");
    terminal.type("x");
    expect(app.ui.toast?.text).toContain("is already stopped.");

    // Its node isn't connected, so resuming fails, and says why.
    terminal.type("R");
    await eventually(() => expect(app.ui.toast?.tone).toBe("bad"));

    // Panes: zoom, tab through them, scroll.
    terminal.type("z");
    expect(app.ui.zoom).toBe(true);
    const zoomed = app.ui.pane;
    terminal.type("\t");
    expect(app.ui.pane).toBe((zoomed + 1) % 4);
    terminal.type("\x1b[Z");
    expect(app.ui.pane).toBe(zoomed);
    terminal.type("z", "\x1b[5~", "g", "G", "\x1b[6~");
    expect(app.ui.zoom).toBe(false);
    await eventually(() => expect(shown(app, terminal)).toContain("riftor_probe vulnClass=sqli"));

    // A session that isn't working gets a prompt, not a steer.
    pickAgent(app, terminal, scenario.sessions.analyst);
    expect(app.ui.panes[app.ui.pane]).toBe(scenario.sessions.analyst);
    expect(app.ui.panes).toHaveLength(4);
    terminal.type("s");
    expect(app.ui.input).toMatchObject({ sessionId: scenario.sessions.analyst, steer: false });
    terminal.type("\x1b");
    await eventually(() => expect(app.ui.input).toBeNull());

    // A settled session not in the four live panes replaces the focused pane.
    expect(app.ui.panes).not.toContain(scenario.sessions.recon);
    const beforeReplace = app.ui.pane;
    pickAgent(app, terminal, scenario.sessions.recon);
    expect(app.ui.pane).toBe(beforeReplace);
    expect(app.ui.panes[app.ui.pane]).toBe(scenario.sessions.recon);
    expect(app.ui.panes).toHaveLength(4);
    app.stop();
  }, 20_000);

  test("switches engagements, windows and overlays", async () => {
    const other = srv.stores.createEngagement({ name: "Beta API", scope: { target: "beta.test", inScope: ["beta.test"], outOfScope: [], mode: "strict" } });
    const { app, terminal } = open({ engagementId: scenario.engagementId });
    await live(app);
    terminal.type("?");
    expect(app.ui.overlay).toEqual({ kind: "help" });
    terminal.type("x");
    expect(app.ui.overlay).toBeNull();

    terminal.type("]", "]", "]");
    expect(app.ui.window).toBe(3);
    expect(shown(app, terminal)).toContain("surface isn't in the terminal yet");
    terminal.type("[", "[", "[", "[");
    expect(app.ui.window).toBe(6);
    // The dropped node has no terminal window yet: its item points to the web app.
    const node = attentionItems(app.model).findIndex((item) => item.kind === "node" && !item.sessionId);
    expect(node).toBeGreaterThan(0);
    terminal.type("0", ...Array<string>(node).fill("\x1b[B"), "\r");
    expect(app.ui.toast?.text).toContain(`${srv.url}/?eng=${scenario.engagementId}&tab=machines`);
    terminal.type("\t", "\r");
    expect(app.ui.window).toBe(1);
    terminal.type("0");

    terminal.type("e");
    const from = app.model.engagements.findIndex((e) => e.id === scenario.engagementId);
    expect(app.ui.overlay).toEqual({ kind: "engagements", index: from });
    const to = app.model.engagements.findIndex((e) => e.id === other.id);
    terminal.type(...Array<string>(Math.abs(to - from)).fill(to > from ? "j" : "k"), "\r");
    expect(app.model.engagementId).toBe(other.id);
    await eventually(() => expect(app.model.snapshot?.engagement.id).toBe(other.id));
    expect(shown(app, terminal)).toContain("No agents yet.");
    app.stop();
  });

  test("viewer tokens can look, but not change anything", async () => {
    const viewer = srv.stores.tokens.createAccessToken({ label: "Reviewer", role: "viewer" }).rawToken;
    const gate = addApproval({ kind: "dangerous_command", title: "Run the scanner?" });
    const { app, terminal } = open({ token: viewer });
    await live(app);
    expect(app.model.canWrite).toBe(false);
    const item = app.model.approvals.findIndex((a) => a.id === gate.id);
    expect(item).toBeGreaterThanOrEqual(0);
    terminal.type("d");
    expect(app.ui.toast?.text).toBe("Read-only: viewer tokens can't change anything.");
    terminal.type("1", "s");
    expect(app.ui.input).toBeNull();
    expect(app.ui.toast?.text).toBe("Read-only: viewer tokens can't change anything.");
    expect(srv.stores.getApproval(gate.id)?.status).toBe("pending");
    // However narrow the status line gets, it says so.
    expect(shown(app, terminal).split("\n")[0]).toContain("read-only");
    app.stop();
  });

  test("pasted text never answers an approval or stops a session", async () => {
    const gate = addApproval({ kind: "out_of_scope", title: "Paste guard", details: { host: "paste.test" } });
    const { app, terminal } = open();
    await live(app);
    // Keys that only move may arrive several at once, for example while one is held down.
    terminal.type("jj");
    expect(app.ui.needsIndex).toBe(2);
    const index = attentionItems(app.model).findIndex((item) => item.approvalId === gate.id);
    terminal.type(...Array<string>(Math.abs(index - 2)).fill(index > 2 ? "j" : "k"));
    expect(app.ui.needsIndex).toBe(index);
    // A terminal without bracketed paste sends pasted text like this.
    terminal.type("had\r");
    expect(app.ui.toast?.text).toBe("Ignored what looked like pasted text. To paste into a prompt, press s first.");
    await Bun.sleep(100);
    expect(srv.stores.getApproval(gate.id)?.status).toBe("pending");
    expect(srv.stores.getEngagement(scenario.engagementId)?.scope.inScope).not.toContain("paste.test");
    // In a prompt it is typed, and a line break in it doesn't send it.
    terminal.type("1", "s", "first line\rsecond line");
    expect(app.ui.input).toMatchObject({ kind: "prompt", text: "first line\nsecond line" });
    terminal.type("\x1b");
    await eventually(() => expect(app.ui.input).toBeNull());
    // Ctrl+C still quits.
    terminal.type("j\x03");
    await app.finished;
  });

  test("a slow bracketed paste never answers an approval", async () => {
    const gate = addApproval({ kind: "out_of_scope", title: "Slow paste guard", details: { host: "slow-paste.test" } });
    const { app, terminal } = open();
    await live(app);
    const index = attentionItems(app.model).findIndex((item) => item.approvalId === gate.id);
    terminal.type(...Array<string>(Math.abs(index - app.ui.needsIndex)).fill(index > app.ui.needsIndex ? "j" : "k"));
    expect(app.ui.needsIndex).toBe(index);
    // Paste chunks arrive further apart than the 40ms escape timer, in small pieces: the
    // remainder must stay paste, not become the a/h/d keys that answer the approval.
    terminal.type("\x1b[200~had");
    await Bun.sleep(150);
    for (const chunk of ["a", "h", "d"]) {
      terminal.type(chunk);
      await Bun.sleep(60);
    }
    expect(srv.stores.getApproval(gate.id)?.status).toBe("pending");
    expect(srv.stores.getEngagement(scenario.engagementId)?.scope.inScope).not.toContain("slow-paste.test");
    terminal.type("\x1b[201~");
    await Bun.sleep(100);
    expect(srv.stores.getApproval(gate.id)?.status).toBe("pending");
    app.stop();
  });

  test("stopping during startup never takes the terminal", async () => {
    const sockets: FakeSocket[] = [];
    const { app, terminal } = open({
      openSocket: (url, token) => {
        const socket = new FakeSocket(url, token);
        sockets.push(socket);
        return socket;
      },
    });
    // Ctrl-C while the startup requests are still in flight.
    const starting = app.start();
    app.stop();
    await starting;
    await app.finished;
    expect(terminal.written).toBe("");
    expect(terminal.rawModes).toEqual([]);
    expect(terminal.listening).toBe(0);
    expect(sockets).toHaveLength(0);
    // Stopping again, and starting again, are both harmless no-ops.
    app.stop();
    await app.start();
    expect(terminal.written).toBe("");
    expect(terminal.rawModes).toEqual([]);
  });

  test("a startup failure after stopping is not reported as an error", async () => {
    const { app, terminal } = open({ token: "not-a-token" });
    const starting = app.start();
    app.stop();
    await starting;
    expect(terminal.written).toBe("");
    expect(terminal.rawModes).toEqual([]);
  });

  test("reconnects, notices a silent connection, and stops when the token is revoked", async () => {
    const sockets: FakeSocket[] = [];
    let now = Date.now();
    const { app } = open({
      openSocket: (url, token) => {
        const socket = new FakeSocket(url, token);
        sockets.push(socket);
        return socket;
      },
      now: () => now,
    });
    await app.start();
    const first = sockets[0];
    if (!first) throw new Error("no socket");
    // The token goes in a header, never in the URL.
    expect(first.url).toBe(`${srv.url.replace("http", "ws")}/ws`);
    expect(first.token).toBe(srv.config.authToken);
    expect(app.model.connection).toBe("connecting");
    first.open();
    expect(app.model.connection).toBe("live");
    first.send("not json");
    first.send({ type: "session.delta", sessionId: scenario.sessions.planner, kind: "text", delta: "hi" });
    expect(app.model.live.get(scenario.sessions.planner)?.text).toBe("hi");

    // Two missed heartbeats: the connection is opened again.
    now += 45_000;
    await eventually(() => expect(sockets).toHaveLength(2), 3000);
    expect(first.closed).toBe(true);
    expect(app.model.connection).toBe("reconnecting");
    // Events from the old connection no longer count.
    first.send({ type: "session.delta", sessionId: scenario.sessions.planner, kind: "text", delta: " stale" });
    expect(app.model.live.get(scenario.sessions.planner)?.text).toBe("hi");

    sockets[1]?.open();
    expect(app.model.connection).toBe("live");
    sockets[1]?.drop();
    expect(app.model.connection).toBe("reconnecting");
    await eventually(() => expect(sockets).toHaveLength(3), 3000);
    // Refused before it opened: the API says the token is still good, so it tries again.
    sockets[2]?.drop();
    await eventually(() => expect(sockets).toHaveLength(4), 5000);
    sockets[3]?.drop(4001);
    expect(app.model.connection).toBe("signed-out");
    expect(app.ui.toast?.text).toContain("refused this token");
    await Bun.sleep(1200);
    expect(sockets).toHaveLength(4);
    app.stop();
  }, 20_000);

  test("a lone Escape is a key once nothing follows it", async () => {
    const { app, terminal } = open();
    await live(app);
    terminal.type("?");
    terminal.type("\x1b");
    expect(app.ui.overlay).toEqual({ kind: "help" });
    await eventually(() => expect(app.ui.overlay).toBeNull());
    // Keys with ctrl or alt that mean nothing are ignored.
    terminal.type("\x1bq", "\x02");
    expect(app.ui.window).toBe(0);
    terminal.type("\x03");
    await app.finished;
  });

  test("runTui fails before touching the terminal, and returns when the operator quits", async () => {
    const signals = process.listenerCount("SIGTERM");
    const terminal = new FakeTerminal();
    const conn = { baseUrl: srv.url, token: srv.config.authToken, timeoutMs: 10_000 };
    await expect(runTui({ conn, terminal, engagementId: "eng_missing" })).rejects.toThrow("Engagement eng_missing not found");
    expect(terminal.written).toBe("");
    await expect(runTui({ conn: { ...conn, token: "not-a-token" }, terminal })).rejects.toThrow();
    expect(terminal.written).toBe("");
    expect(process.listenerCount("SIGTERM")).toBe(signals);

    const running = runTui({ conn, terminal, engagementId: scenario.engagementId });
    await eventually(() => expect(terminal.written).toContain("Acme storefront"));
    expect(process.listenerCount("SIGTERM")).toBe(signals + 1);
    terminal.type("q");
    await running;
    expect(process.listenerCount("SIGTERM")).toBe(signals);
  });
});

describe("riftor tui command", () => {
  const CLI = join(import.meta.dir, "..", "index.ts");

  async function riftor(...args: string[]) {
    const child = Bun.spawn([process.execPath, CLI, ...args], {
      env: { ...process.env, RIFTOR_DATA_DIR: join(dir.path, "client"), RIFTOR_AUTH_TOKEN: srv.config.authToken, RIFTOR_HOST: "127.0.0.1", RIFTOR_PORT: String(srv.port) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    await child.stdin.end();
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    return { out, err, code };
  }

  test("needs an interactive terminal, and checks its arguments", async () => {
    expect(await riftor("tui")).toMatchObject({ code: 1, err: expect.stringContaining("riftor tui needs an interactive terminal") });
    expect(await riftor("tui", "extra")).toMatchObject({ code: 1, err: expect.stringContaining("Usage: riftor tui [--engagement <id>]") });
    expect(await riftor("tui", "--bogus")).toMatchObject({ code: 1, err: expect.stringContaining("--bogus") });
    expect((await riftor("help")).out).toContain("riftor tui [--engagement <id>]");
  });
});
