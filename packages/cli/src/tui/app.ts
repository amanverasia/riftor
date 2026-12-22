import {
  type ActivityPage,
  type AgentSession,
  type ApprovalRequest,
  type AuthPrincipal,
  type EngagementSnapshot,
  type ServerWsEvent,
  type SessionMessagePage,
  WS_HEARTBEAT_INTERVAL_MS,
} from "@riftor/contracts";
import { type ApiConnection, type ApiRequestOptions, apiRequest } from "../client.ts";
import { type Key, KeyParser } from "./keys.ts";
import { TuiModel, type WorkspaceState } from "./model.ts";
import { renderDiff, type Screen } from "./screen.ts";
import { agentRows, approvalKeys, attentionItems, LIVE_STATUSES, sessionApproval, type Tone } from "./select.ts";
import { oneLine } from "./text.ts";
import { transcriptLineCount } from "./transcript.ts";
import { initialUi, type UiState, WINDOWS, webUrl } from "./ui.ts";
import { paneCapacity, paneRects, render, transcriptSize } from "./views.ts";

/** What the TUI needs from a terminal. The real one is `processTerminal()`. */
export interface TuiTerminal {
  readonly columns: number;
  readonly rows: number;
  write(data: string): void;
  onData(listener: (chunk: string) => void): () => void;
  onResize(listener: () => void): () => void;
  setRawMode?(on: boolean): void;
}

/** The part of a WebSocket the TUI uses. */
export interface LiveSocket {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface TuiOptions {
  conn: ApiConnection;
  terminal: TuiTerminal;
  /** The engagement to open first. Defaults to the first one the token can see. */
  engagementId?: string | undefined;
  /** Opens the live connection. The default sends the token in a header, never in the URL. */
  openSocket?: (url: string, token: string) => LiveSocket;
  now?: () => number;
}

/** Two missed heartbeats, plus slack for a slow link, mean the connection died unnoticed. */
const SILENCE_LIMIT_MS = 2 * WS_HEARTBEAT_INTERVAL_MS + 10_000;
const TOAST_MS = 5000;
/** Throttles drawing while agents stream output. */
const FRAME_MS = 33;
/** How long an Escape waits for the rest of a key sequence. */
const ESCAPE_MS = 40;
/**
 * How long an open bracketed paste waits for its next chunk. Far longer than an escape
 * sequence: chunks of a large paste over a slow link can arrive well over 40ms apart, and
 * flushing early would leave the remainder to be parsed as key presses. If even this runs
 * out, the parser discards the remainder up to the paste-end marker instead.
 */
const PASTE_MS = 5000;
const READ_ONLY = "Read-only: viewer tokens can't change anything.";
/** Keys that only move around. Held down, several can arrive in one read. */
const MOVES = new Set(["up", "down", "j", "k", "pageup", "pagedown", "home", "end", "g", "G", "tab", "backtab", "[", "]"]);

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h";
const LEAVE_SCREEN = "\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l";

function errorText(error: unknown): string {
  return oneLine(error instanceof Error ? error.message : String(error));
}

function defaultSocket(url: string, token: string): LiveSocket {
  return new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } }) as unknown as LiveSocket;
}

/** The live dashboard behind `riftor tui`. */
export class TuiApp {
  readonly model = new TuiModel();
  readonly ui: UiState = initialUi();
  private readonly parser = new KeyParser();
  private readonly now: () => number;
  private readonly openSocket: (url: string, token: string) => LiveSocket;
  private screen: Screen | null = null;
  private socket: LiveSocket | null = null;
  private connectedOnce = false;
  private retries = 0;
  private heardAt: number | null = null;
  private stopped = false;
  private active = false;
  private frameTimer: ReturnType<typeof setTimeout> | undefined;
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: Array<() => void> = [];
  private readonly ended = Promise.withResolvers<void>();

  constructor(private readonly opts: TuiOptions) {
    this.now = opts.now ?? Date.now;
    this.openSocket = opts.openSocket ?? defaultSocket;
  }

  /** Resolves when the operator quits. */
  get finished(): Promise<void> {
    return this.ended.promise;
  }

  /**
   * Signs in and loads the workspace, then takes over the terminal. Fails before touching the
   * terminal if the control plane can't be reached or refuses the token.
   */
  async start(): Promise<void> {
    if (this.stopped) return;
    let principal: AuthPrincipal;
    let state: WorkspaceState;
    try {
      [{ principal }, state] = await Promise.all([
        this.api<{ principal: AuthPrincipal }>("GET", "/api/auth/me"),
        this.api<WorkspaceState>("GET", "/api/state"),
      ]);
    } catch (error) {
      // Stopped while signing in: the operator already quit, so there is nothing to report.
      if (this.stopped) return;
      throw error;
    }
    // Stopped while the startup requests were in flight (Ctrl-C, SIGTERM): startup must not
    // go on to take the terminal, register listeners, or start timers nobody will clear.
    if (this.stopped) return;
    this.model.principal = principal;
    const wanted = this.opts.engagementId;
    if (wanted) {
      if (!state.engagements.some((e) => e.id === wanted)) {
        throw new Error(`Engagement ${wanted} not found, or this token can't see it. List them with \`riftor engagements list\`.`);
      }
      this.model.selectEngagement(wanted);
    }
    this.model.setWorkspace(state);

    const { terminal } = this.opts;
    terminal.setRawMode?.(true);
    terminal.write(ENTER_SCREEN);
    this.active = true;
    this.unsubscribe.push(
      terminal.onData((chunk) => this.input(chunk)),
      terminal.onResize(() => {
        this.screen = null;
        this.fillPanes();
        this.draw();
      }),
    );
    this.tickTimer = setInterval(() => this.tick(), 1000);
    this.fillPanes();
    this.draw();
    if (this.stopped) {
      // Stopped re-entrantly while taking the terminal: give it straight back.
      this.stop();
      return;
    }
    void this.loadEngagement();
    this.connect();
  }

  /**
   * Gives the terminal back. Safe to call more than once, including before `start()` has
   * finished: cleanup runs every time, so anything created after an early stop is still
   * cleared and the terminal is restored whenever it was taken.
   */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.frameTimer);
    clearTimeout(this.escapeTimer);
    clearTimeout(this.retryTimer);
    clearInterval(this.tickTimer);
    this.frameTimer = undefined;
    this.escapeTimer = undefined;
    this.retryTimer = undefined;
    this.tickTimer = undefined;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    if (this.active) {
      this.active = false;
      this.opts.terminal.write(LEAVE_SCREEN);
      this.opts.terminal.setRawMode?.(false);
    }
    this.ended.resolve();
  }

  /** Handles what the terminal sent, which can be several keys or a part of one. */
  input(chunk: string): void {
    if (this.stopped) return;
    clearTimeout(this.escapeTimer);
    const keys = this.parser.feed(chunk);
    if (keys.length > 1 && !keys.some((key) => key.name === "paste")) this.pressMany(keys);
    else for (const key of keys) this.press(key);
    if (this.parser.waiting) {
      // An open paste gets far longer than an escape sequence (see PASTE_MS): flushing it
      // on the escape timer would leave the rest of a slow paste to act as key presses.
      const wait = this.parser.pasting ? PASTE_MS : ESCAPE_MS;
      this.escapeTimer = setTimeout(() => {
        for (const key of this.parser.flush()) this.press(key);
      }, wait);
    }
  }

  /**
   * Several keys in one read, outside a bracketed paste: a terminal without bracketed paste
   * sends pasted text like this. It must not answer an approval or stop a session, so it only
   * goes into a prompt, where a line break doesn't send it. Elsewhere only keys that move go
   * through.
   */
  private pressMany(keys: Key[]): void {
    if (keys.some((key) => key.ctrl && key.name === "c")) {
      this.stop();
    } else if (this.ui.input && !this.ui.overlay && !this.ui.confirm) {
      for (const key of keys) {
        if (!this.ui.input) break;
        this.press(key.name === "enter" ? { name: "paste", text: "\n" } : key);
      }
    } else if (keys.every((key) => MOVES.has(key.name) && !key.ctrl && !key.alt)) {
      for (const key of keys) this.press(key);
    } else {
      this.toast("Ignored what looked like pasted text. To paste into a prompt, press s first.", "warn");
    }
  }

  /** Handles one key, and draws the result. */
  press(key: Key): void {
    if (this.stopped) return;
    try {
      this.handle(key);
    } catch (error) {
      this.toast(errorText(error), "bad");
    }
    this.invalidate();
  }

  // ── Drawing ───────────────────────────────────────────────────────────────

  private context() {
    return { model: this.model, ui: this.ui, now: this.now(), baseUrl: this.opts.conn.baseUrl };
  }

  /** Draws what changed since the last frame. */
  draw(): void {
    if (this.stopped || !this.active) return;
    clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
    const { columns, rows } = this.opts.terminal;
    const next = render(this.context(), columns, rows);
    const out = renderDiff(this.screen, next);
    if (out) this.opts.terminal.write(out);
    this.screen = next;
  }

  /** Draws soon, at most once per frame however many events arrive. */
  private invalidate(): void {
    if (this.frameTimer || this.stopped) return;
    this.frameTimer = setTimeout(() => this.draw(), FRAME_MS);
  }

  private tick(): void {
    // After sleep or a network change, a dead connection can look open for minutes.
    if (this.heardAt !== null && this.now() - this.heardAt > SILENCE_LIMIT_MS) this.reconnectNow();
    this.invalidate();
  }

  private toast(text: string, tone: Tone): void {
    this.ui.toast = { text, tone, until: this.now() + TOAST_MS };
    this.invalidate();
  }

  // ── Talking to the control plane ──────────────────────────────────────────

  private api<T>(method: string, path: string, body?: unknown, options?: ApiRequestOptions): Promise<T> {
    return apiRequest<T>(this.opts.conn, method, path, body, options);
  }

  private async loadEngagement(): Promise<void> {
    const id = this.model.engagementId;
    if (!id) return;
    const path = `/api/engagements/${encodeURIComponent(id)}`;
    try {
      const [snapshot, activity] = await Promise.all([
        this.api<EngagementSnapshot>("GET", `${path}/snapshot`),
        this.api<ActivityPage>("GET", `${path}/activity?limit=50`),
      ]);
      if (this.model.engagementId !== id) return;
      this.model.setSnapshot(snapshot);
      this.model.setActivity(id, activity.events);
      this.fillPanes();
      this.loadVisibleTranscripts();
    } catch (error) {
      if (this.model.engagementId === id) this.toast(`Could not load the engagement: ${errorText(error)}`, "bad");
    }
    this.invalidate();
  }

  private async loadTranscript(sessionId: string): Promise<void> {
    this.model.transcriptLoading(sessionId);
    try {
      const page = await this.api<SessionMessagePage>("GET", `/api/sessions/${encodeURIComponent(sessionId)}/messages`);
      this.model.setTranscript(sessionId, page);
    } catch (error) {
      this.model.transcriptFailed(sessionId, errorText(error));
    }
    this.invalidate();
  }

  /** Loads the transcripts of the sessions on screen that haven't been loaded yet. */
  private loadVisibleTranscripts(): void {
    if (this.ui.window !== 1) return;
    for (const sessionId of this.visiblePanes()) {
      if (!this.model.transcripts.has(sessionId)) void this.loadTranscript(sessionId);
    }
  }

  private connect(): void {
    if (this.stopped) return;
    this.model.connection = this.connectedOnce ? "reconnecting" : "connecting";
    const url = `${this.opts.conn.baseUrl.replace(/^http/, "ws")}/ws`;
    let socket: LiveSocket;
    try {
      socket = this.openSocket(url, this.opts.conn.token);
    } catch (error) {
      this.toast(`Could not open the live connection: ${errorText(error)}`, "bad");
      this.retryLater();
      return;
    }
    this.socket = socket;
    // A connection that neither opens nor fails counts as silent too.
    this.heardAt = this.now();
    let opened = false;
    socket.onopen = () => {
      if (socket !== this.socket) return;
      opened = true;
      const reconnected = this.connectedOnce;
      this.connectedOnce = true;
      this.retries = 0;
      this.heardAt = this.now();
      this.model.connection = "live";
      if (reconnected) this.resync();
      this.invalidate();
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.socket) return;
      this.heardAt = this.now();
      let event: ServerWsEvent;
      try {
        event = JSON.parse(String(data)) as ServerWsEvent;
      } catch {
        return;
      }
      this.onEvent(event);
    };
    socket.onerror = () => {};
    socket.onclose = ({ code }) => {
      if (socket !== this.socket || this.stopped) return;
      this.socket = null;
      this.heardAt = null;
      // The control plane closes expired and revoked tokens with 4001.
      if (code === 4001) {
        this.signedOut();
        return;
      }
      if (opened) {
        this.retryLater();
        return;
      }
      // A refused upgrade doesn't say why. Only a 401 from the API means the token is bad.
      void this.tokenRejected().then((rejected) => {
        if (this.stopped || this.socket) return;
        if (rejected) this.signedOut();
        else this.retryLater();
      });
    };
  }

  private async tokenRejected(): Promise<boolean> {
    try {
      const res = await fetch(`${this.opts.conn.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${this.opts.conn.token}` },
        signal: AbortSignal.timeout(5000),
      });
      return res.status === 401;
    } catch {
      return false;
    }
  }

  private signedOut(): void {
    this.model.connection = "signed-out";
    this.toast("The control plane refused this token: it was revoked or expired. Quit with q.", "bad");
  }

  private retryLater(): void {
    this.retries += 1;
    this.model.connection = "reconnecting";
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), Math.min(15_000, 1000 * 2 ** Math.min(this.retries - 1, 4)));
    this.invalidate();
  }

  private reconnectNow(): void {
    const socket = this.socket;
    this.socket = null;
    this.heardAt = null;
    socket?.close();
    clearTimeout(this.retryTimer);
    this.connect();
  }

  /**
   * After a reconnect: the snapshot event brings the lists, this brings the rest. Transcripts
   * on screen load again; the others are dropped and load when they are shown.
   */
  private resync(): void {
    void this.loadEngagement();
    const visible = new Set(this.ui.window === 1 ? this.visiblePanes() : []);
    for (const sessionId of [...this.model.transcripts.keys()]) {
      if (visible.has(sessionId)) void this.loadTranscript(sessionId);
      else this.model.transcripts.delete(sessionId);
    }
  }

  private onEvent(event: ServerWsEvent): void {
    if (this.model.apply(event)) void this.loadEngagement();
    if (event.type === "snapshot" || event.type === "session.updated" || event.type === "engagement.deleted") {
      this.fillPanes();
      this.loadVisibleTranscripts();
    }
    this.clampSelection();
    this.invalidate();
  }

  // ── Panes and selection ───────────────────────────────────────────────────

  private visiblePanes(): string[] {
    if (this.ui.zoom) return this.ui.panes.slice(this.ui.pane, this.ui.pane + 1);
    const { columns, rows } = this.opts.terminal;
    return this.ui.panes.slice(0, paneCapacity(columns, rows, false));
  }

  /** Drops sessions that went away from the panes, and fills empty panes with live ones. */
  private fillPanes(): void {
    const sessions = agentRows(this.model).map((row) => row.item);
    const known = new Set(sessions.map((s) => s.id));
    const { columns, rows } = this.opts.terminal;
    const capacity = Math.max(1, paneCapacity(columns, rows, false));
    const panes = this.ui.panes.filter((id) => known.has(id)).slice(0, capacity);
    const candidates = [
      ...sessions.filter((s) => LIVE_STATUSES.has(s.status)),
      ...sessions.filter((s) => !LIVE_STATUSES.has(s.status)),
    ];
    for (const session of candidates) {
      if (panes.length >= capacity) break;
      if (!panes.includes(session.id)) panes.push(session.id);
    }
    this.ui.panes = panes;
    this.ui.pane = Math.max(0, Math.min(this.ui.pane, panes.length - 1));
    if (panes.length === 0) this.ui.zoom = false;
  }

  private clampSelection(): void {
    this.ui.needsIndex = Math.max(0, Math.min(this.ui.needsIndex, attentionItems(this.model).length - 1));
    this.ui.agentIndex = Math.max(0, Math.min(this.ui.agentIndex, agentRows(this.model).length - 1));
  }

  private focusedSession(): AgentSession | undefined {
    const id = this.ui.panes[this.ui.pane];
    return id ? this.model.sessions.find((s) => s.id === id) : undefined;
  }

  /**
   * Shows a session in the agents window: in its pane if it has one, else in a free pane, else
   * in the focused one. `fillPanes` keeps no more panes than fit.
   */
  private showSession(sessionId: string): void {
    this.switchWindow(1);
    const { columns, rows } = this.opts.terminal;
    const panes = this.ui.panes;
    const at = panes.indexOf(sessionId);
    if (at >= 0) {
      this.ui.pane = at;
    } else if (panes.length < Math.max(1, paneCapacity(columns, rows, false))) {
      panes.push(sessionId);
      this.ui.pane = panes.length - 1;
    } else {
      this.ui.pane = Math.min(this.ui.pane, panes.length - 1);
      panes[this.ui.pane] = sessionId;
    }
    const row = agentRows(this.model).findIndex((r) => r.item.id === sessionId);
    if (row >= 0) this.ui.agentIndex = row;
    this.loadVisibleTranscripts();
  }

  private switchWindow(index: number): void {
    const count = WINDOWS.length;
    this.ui.window = ((index % count) + count) % count;
    this.loadVisibleTranscripts();
  }

  // ── Keys ──────────────────────────────────────────────────────────────────

  private handle(key: Key): void {
    if (key.ctrl && key.name === "c") {
      this.stop();
    } else if (this.ui.overlay) {
      this.overlayKey(key);
    } else if (this.ui.confirm) {
      this.confirmKey(key);
    } else if (this.ui.input) {
      this.inputKey(key);
    } else if (key.ctrl && key.name === "l") {
      // Redraws everything, for when something else wrote to the terminal.
      this.screen = null;
    } else if (!key.ctrl && !key.alt) {
      this.ui.toast = null;
      this.commandKey(key);
    }
  }

  /** Keys that work in every window. */
  private commandKey(key: Key): void {
    const name = key.name;
    if (name === "q") {
      this.stop();
    } else if (name === "?") {
      this.ui.overlay = { kind: "help" };
    } else if (name === "e") {
      if (this.model.engagements.length === 0) return;
      const index = Math.max(0, this.model.engagements.findIndex((e) => e.id === this.model.engagementId));
      this.ui.overlay = { kind: "engagements", index };
    } else if (name === "[" || name === "]") {
      this.switchWindow(this.ui.window + (name === "[" ? -1 : 1));
    } else if (/^[0-9]$/.test(name) && Number(name) < WINDOWS.length) {
      this.switchWindow(Number(name));
    } else if (this.ui.window === 0) {
      this.overviewKey(key);
    } else if (this.ui.window === 1) {
      this.agentsKey(key);
    }
  }

  private move(delta: number): void {
    if (this.ui.window === 0 && this.ui.overviewFocus === "needs") {
      this.ui.needsIndex += delta;
    } else {
      this.ui.agentIndex += delta;
    }
    this.clampSelection();
  }

  /** The arrow keys and j/k, in the window's list. Returns whether `key` was one of them. */
  private moveKey(key: Key): boolean {
    if (key.name === "up" || key.name === "k") this.move(-1);
    else if (key.name === "down" || key.name === "j") this.move(1);
    else return false;
    return true;
  }

  private overviewKey(key: Key): void {
    if (this.moveKey(key)) return;
    if (key.name === "tab" || key.name === "backtab") {
      this.ui.overviewFocus = this.ui.overviewFocus === "needs" ? "agents" : "needs";
      return;
    }
    if (this.ui.overviewFocus === "agents") {
      const row = agentRows(this.model)[this.ui.agentIndex];
      if (key.name === "enter" && row) this.showSession(row.item.id);
      return;
    }
    const item = attentionItems(this.model)[this.ui.needsIndex];
    if (!item) return;
    const approval = item.approvalId ? this.model.approvals.find((a) => a.id === item.approvalId) : undefined;
    if (approval && (key.name === "a" || key.name === "h" || key.name === "d")) {
      this.answer(approval, key.name);
    } else if (key.name === "enter" && item.sessionId) {
      this.showSession(item.sessionId);
    } else if (key.name === "enter") {
      const tab = item.findingId ? "findings" : item.machineId ? "machines" : "dashboard";
      const extra: Record<string, string> = item.findingId ? { finding: item.findingId } : {};
      this.toast(`Not in the terminal yet. Open ${webUrl(this.opts.conn.baseUrl, this.model.engagementId, tab, extra)}`, "info");
    }
  }

  /** How many panes the grid shows, zoomed or not: `tab` moves through these. */
  private gridPanes(): number {
    const { columns, rows } = this.opts.terminal;
    return Math.min(this.ui.panes.length, paneCapacity(columns, rows, false));
  }

  private agentsKey(key: Key): void {
    if (this.moveKey(key)) return;
    const session = this.focusedSession();
    switch (key.name) {
      case "tab":
      case "backtab": {
        const count = this.gridPanes();
        if (count > 0) this.ui.pane = (this.ui.pane + (key.name === "tab" ? 1 : count - 1)) % count;
        this.loadVisibleTranscripts();
        return;
      }
      case "enter": {
        const row = agentRows(this.model)[this.ui.agentIndex];
        if (row) this.showSession(row.item.id);
        return;
      }
      case "z":
        if (this.ui.panes.length > 0) this.ui.zoom = !this.ui.zoom;
        this.loadVisibleTranscripts();
        return;
      case "pageup":
      case "pagedown":
      case "home":
      case "end":
      case "g":
      case "G":
        if (session) this.scroll(session, key.name);
        return;
      default:
        if (session) this.sessionKey(session, key);
    }
  }

  /** Keys that act on the focused pane's session. */
  private sessionKey(session: AgentSession, key: Key): void {
    const name = key.name;
    if (name === "a" || name === "h" || name === "d") {
      const approval = sessionApproval(this.model, session.id);
      if (approval) this.answer(approval, name);
      return;
    }
    if (!["s", "c", "x", "R"].includes(name)) return;
    if (!this.model.canWrite) {
      this.toast(READ_ONLY, "warn");
      return;
    }
    const title = `"${oneLine(session.title)}"`;
    const ended = session.status === "stopped" || session.status === "settled" || session.status === "archived";
    const path = `/api/sessions/${encodeURIComponent(session.id)}`;
    if (name === "s") {
      if (ended) this.toast(`${title} is ${session.status}. Resume it with R first.`, "warn");
      else this.ui.input = { kind: "prompt", sessionId: session.id, steer: session.status === "working", text: "" };
    } else if (name === "c") {
      // Like the web app: only a turn that is working can be cancelled.
      if (session.status !== "working") this.toast(`${title} has no running turn to cancel.`, "warn");
      else this.send(`${path}/abort`, {}, "Cancelling the running turn…");
    } else if (name === "x") {
      if (ended) this.toast(`${title} is already ${session.status}.`, "warn");
      else this.ui.confirm = { kind: "stop", sessionId: session.id };
    } else if (!ended && session.status !== "error") {
      this.toast(`${title} is ${session.status}, so there is nothing to resume.`, "warn");
    } else {
      this.send(`${path}/resume`, {}, "Resuming…");
    }
  }

  private scroll(session: AgentSession, name: string): void {
    const { columns, rows } = this.opts.terminal;
    const index = this.ui.zoom ? 0 : this.visiblePanes().indexOf(session.id);
    const rect = paneRects(columns, rows, this.ui)[Math.max(0, index)];
    if (!rect) return;
    const { w, h } = transcriptSize(rect);
    const messages = this.model.transcripts.get(session.id)?.messages ?? [];
    const max = Math.max(0, transcriptLineCount(messages, this.model.live.get(session.id), w) - h);
    const current = this.ui.scroll.get(session.id) ?? 0;
    const page = Math.max(1, h - 2);
    const next =
      name === "pageup" ? current + page : name === "pagedown" ? current - page : name === "home" || name === "g" ? max : 0;
    this.ui.scroll.set(session.id, Math.max(0, Math.min(max, next)));
  }

  /** Answers an approval with `a` (allow once), `h` (allow the host) or `d` (deny). */
  private answer(approval: ApprovalRequest, key: "a" | "h" | "d"): void {
    if (!this.model.canWrite) {
      this.toast(READ_ONLY, "warn");
      return;
    }
    if (!approvalKeys(this.model, approval).some((k) => k.key === key)) return;
    if (key === "a" && approval.kind === "agent_input") {
      this.ui.input = { kind: "answer", approvalId: approval.id, text: "" };
      return;
    }
    if (key === "a" && approval.kind === "agent_select") {
      if (approval.options?.length) this.ui.overlay = { kind: "options", approvalId: approval.id, index: 0 };
      return;
    }
    const host = typeof approval.details.host === "string" ? oneLine(approval.details.host) : "";
    const body = key === "d" ? { approved: false } : key === "h" ? { approved: true, allowHostForEngagement: true } : { approved: true };
    const done = key === "d" ? "Denied." : key === "h" ? `Allowed ${host} for the engagement.` : "Allowed once.";
    this.resolve(approval.id, body, done);
  }

  private resolve(approvalId: string, body: Record<string, unknown>, done: string): void {
    void this.api<{ approval: ApprovalRequest }>("POST", `/api/approvals/${encodeURIComponent(approvalId)}/resolve`, body)
      .then(({ approval }) => {
        this.model.apply({ type: "approval.resolved", approval });
        this.clampSelection();
        this.toast(done, "ok");
      })
      .catch((error) => this.toast(`Could not answer the approval: ${errorText(error)}`, "bad"));
  }

  /** Sends a request that changes a session, and reports how it went. */
  private send(path: string, body: Record<string, unknown>, done: string): void {
    this.toast(done, "info");
    void this.api<{ session?: AgentSession }>("POST", path, body, { timeoutMs: null })
      .then((res) => {
        if (res.session) this.model.apply({ type: "session.updated", session: res.session });
        this.invalidate();
      })
      .catch((error) => this.toast(errorText(error), "bad"));
  }

  private confirmKey(key: Key): void {
    const confirm = this.ui.confirm;
    this.ui.confirm = null;
    if (!confirm || key.name !== "y") return;
    this.send(`/api/sessions/${encodeURIComponent(confirm.sessionId)}/stop`, {}, "Stopping…");
  }

  private inputKey(key: Key): void {
    const input = this.ui.input;
    if (!input) return;
    if (key.name === "escape") {
      this.ui.input = null;
      return;
    }
    if (key.name === "enter" && key.alt) {
      input.text += "\n";
      return;
    }
    if (key.name === "enter") {
      const text = input.text.trim();
      if (!text) return;
      this.ui.input = null;
      if (input.kind === "answer") {
        this.resolve(input.approvalId, { approved: true, value: text }, "Answered.");
      } else {
        const path = `/api/sessions/${encodeURIComponent(input.sessionId)}/prompt`;
        this.send(path, { message: text, steer: input.steer }, input.steer ? "Steering…" : "Sending…");
      }
      return;
    }
    if (key.name === "backspace") {
      input.text = [...input.text].slice(0, -1).join("");
      return;
    }
    if (key.ctrl && key.name === "u") {
      input.text = "";
      return;
    }
    if (key.name === "paste" && key.text) {
      input.text += key.text.replace(/\r\n?/g, "\n");
      return;
    }
    if (key.text && !key.ctrl && !key.alt) input.text += key.text;
  }

  private overlayKey(key: Key): void {
    const overlay = this.ui.overlay;
    if (!overlay) return;
    if (overlay.kind === "help") {
      this.ui.overlay = null;
      return;
    }
    const count = overlay.kind === "engagements" ? this.model.engagements.length : (this.model.approvals.find((a) => a.id === overlay.approvalId)?.options?.length ?? 0);
    switch (key.name) {
      case "escape":
      case "q":
        this.ui.overlay = null;
        return;
      case "up":
      case "k":
        overlay.index = Math.max(0, overlay.index - 1);
        return;
      case "down":
      case "j":
        overlay.index = Math.min(Math.max(0, count - 1), overlay.index + 1);
        return;
      case "enter":
        break;
      default:
        return;
    }
    this.ui.overlay = null;
    if (overlay.kind === "engagements") {
      const engagement = this.model.engagements[overlay.index];
      if (!engagement || engagement.id === this.model.engagementId) return;
      this.model.selectEngagement(engagement.id);
      this.ui.panes = [];
      this.ui.pane = 0;
      this.ui.zoom = false;
      this.ui.needsIndex = 0;
      this.ui.agentIndex = 0;
      this.ui.scroll.clear();
      this.fillPanes();
      void this.loadEngagement();
      return;
    }
    const approval = this.model.approvals.find((a) => a.id === overlay.approvalId);
    const option = approval?.options?.[overlay.index];
    if (approval && option !== undefined) this.resolve(approval.id, { approved: true, value: option }, `Answered: ${oneLine(option)}`);
  }
}

/** `process.stdin` and `process.stdout` as a `TuiTerminal`. */
export function processTerminal(): TuiTerminal {
  const { stdin, stdout } = process;
  return {
    get columns() {
      return stdout.columns || 80;
    },
    get rows() {
      return stdout.rows || 24;
    },
    write: (data) => {
      stdout.write(data);
    },
    onData(listener) {
      // Strings, with a character split across two reads put back together.
      stdin.setEncoding("utf8");
      const handler = (chunk: Buffer | string) => listener(String(chunk));
      stdin.on("data", handler);
      stdin.resume();
      return () => {
        stdin.off("data", handler);
        stdin.pause();
      };
    },
    onResize(listener) {
      stdout.on("resize", listener);
      return () => stdout.off("resize", listener);
    },
    setRawMode: (on) => {
      stdin.setRawMode?.(on);
    },
  };
}

/** Runs the TUI until the operator quits. */
export async function runTui(options: TuiOptions): Promise<void> {
  const app = new TuiApp(options);
  // Gives the terminal back however the process ends.
  const restore = () => app.stop();
  const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
  for (const signal of signals) process.once(signal, restore);
  process.once("exit", restore);
  try {
    await app.start();
    await app.finished;
  } finally {
    app.stop();
    for (const signal of signals) process.off(signal, restore);
    process.off("exit", restore);
  }
}
