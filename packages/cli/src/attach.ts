import {
  type ApprovalRequest,
  type ServerWsEvent,
  type SessionMessage,
  visibleText,
} from "@riftor/contracts";

/** The slice of the WebSocket API attach needs, so tests can fake the socket. */
export interface AttachSocket {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(): void;
}

export interface AttachStreamDeps {
  sessionId: string;
  connect: () => AttachSocket;
  fetchTranscript: () => Promise<SessionMessage[]>;
  /** Write streamed delta text without a trailing newline. */
  write: (text: string) => void;
  /** Write one whole line. */
  log: (line: string) => void;
  /** Schedule a reconnect attempt; returns a cancel function. Defaults to setTimeout. */
  schedule?: (fn: () => void, delayMs: number) => () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSessionMessage(value: unknown): value is SessionMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.role === "string" &&
    typeof value.kind === "string" &&
    typeof value.content === "string"
  );
}

function isApproval(value: unknown): value is ApprovalRequest {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.title === "string" &&
    typeof value.message === "string"
  );
}

/**
 * Parse one live frame, tolerating malformed JSON and shape changes from a
 * version-skewed control plane. Returns null for anything attach does not
 * act on, mirroring the TUI's guarded parse.
 */
export function parseAttachEvent(data: unknown): ServerWsEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(data));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null;
  switch (parsed.type) {
    case "snapshot": {
      if (!Array.isArray(parsed.approvals)) return null;
      return {
        type: "snapshot",
        engagements: [],
        machines: [],
        sessions: [],
        approvals: parsed.approvals.filter(isApproval),
      };
    }
    case "session.delta":
      return typeof parsed.sessionId === "string" && typeof parsed.delta === "string"
        ? (parsed as ServerWsEvent)
        : null;
    case "session.message":
      return isSessionMessage(parsed.message) ? (parsed as ServerWsEvent) : null;
    case "approval.created":
    case "approval.resolved":
      return isApproval(parsed.approval) ? (parsed as ServerWsEvent) : null;
    default:
      return null;
  }
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Live output for `riftor attach`.
 *
 * The socket opens first and events buffer while the transcript is fetched,
 * so nothing emitted in the fetch/connect gap is lost. Buffered events then
 * replay de-duplicated against the transcript (by message id) and against
 * each other (by approval id, with the snapshot's pending approvals surfaced
 * for the session). A dropped connection is reported and reconnected with
 * the same buffer-and-resync, except close code 4001 (token expired or
 * revoked), which reconnecting cannot fix.
 */
export class AttachStream {
  private readonly deps: AttachStreamDeps;
  private socket: AttachSocket | null = null;
  /** Events held while a transcript fetch is in flight; null once live. */
  private buffer: ServerWsEvent[] | null = null;
  private readonly shownMessageIds = new Set<string>();
  private readonly shownApprovalIds = new Set<string>();
  private readonly resolvedApprovalIds = new Set<string>();
  private stopped = false;
  private reconnectDelayMs = RECONNECT_BASE_MS;
  private cancelReconnect: (() => void) | null = null;
  /** Bumped per connection attempt so a stale socket cannot act. */
  private generation = 0;

  constructor(deps: AttachStreamDeps) {
    this.deps = deps;
  }

  /** Connect, print the transcript, replay what arrived meanwhile, go live. */
  async start(): Promise<void> {
    await this.connectAndSync(false);
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.cancelReconnect?.();
    this.cancelReconnect = null;
    this.socket?.close();
    this.socket = null;
  }

  private async connectAndSync(isReconnect: boolean): Promise<void> {
    const generation = ++this.generation;
    this.buffer = [];
    const socket = this.deps.connect();
    this.socket = socket;
    let errorReported = false;
    socket.onmessage = (ev) => {
      if (generation !== this.generation || this.stopped) return;
      const event = parseAttachEvent(ev.data);
      if (!event) return;
      if (this.buffer) this.buffer.push(event);
      else this.apply(event);
    };
    socket.onerror = () => {
      if (generation !== this.generation || this.stopped || errorReported) return;
      errorReported = true;
      this.deps.log("\n[connection error]");
    };
    socket.onclose = (ev) => {
      if (generation !== this.generation || this.stopped) return;
      this.socket = null;
      this.onDisconnect(ev.code);
    };
    let transcript: SessionMessage[];
    try {
      transcript = await this.deps.fetchTranscript();
    } catch (error) {
      if (generation === this.generation) {
        this.generation++;
        this.cancelReconnect?.();
        this.cancelReconnect = null;
        socket.close();
        if (this.socket === socket) this.socket = null;
      }
      // A failed resync retries with backoff; a failed first attach is fatal.
      if (isReconnect && !this.stopped) {
        this.onDisconnect(undefined);
        return;
      }
      throw error;
    }
    if (generation !== this.generation || this.stopped) return;
    for (const message of transcript) this.showMessage(message);
    const buffered = this.buffer ?? [];
    this.buffer = null;
    // An approval raised and resolved inside the gap needs no operator.
    for (const event of buffered) {
      if (event.type === "approval.resolved") this.resolvedApprovalIds.add(event.approval.id);
    }
    for (const event of buffered) this.apply(event);
    this.reconnectDelayMs = RECONNECT_BASE_MS;
  }

  private onDisconnect(code: number | undefined): void {
    if (code === 4001) {
      this.deps.log("\n[disconnected: access token expired or revoked — not reconnecting]");
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.deps.log(
      `\n[disconnected${code !== undefined ? ` (code ${code})` : ""} — reconnecting in ${Math.round(delay / 1000)}s]`,
    );
    const schedule =
      this.deps.schedule ??
      ((fn: () => void, delayMs: number) => {
        const timer = setTimeout(fn, delayMs);
        return () => clearTimeout(timer);
      });
    this.cancelReconnect = schedule(() => {
      this.cancelReconnect = null;
      if (this.stopped) return;
      void this.connectAndSync(true).catch(() => {
        if (!this.stopped && !this.socket && !this.cancelReconnect) {
          this.onDisconnect(undefined);
        }
      });
    }, delay);
  }

  private showMessage(message: SessionMessage): void {
    if (this.shownMessageIds.has(message.id)) return;
    this.shownMessageIds.add(message.id);
    this.deps.log(`[${message.role}/${message.kind}] ${message.content}`);
  }

  private showApproval(approval: ApprovalRequest): void {
    if (approval.sessionId !== this.deps.sessionId) return;
    if (approval.status !== undefined && approval.status !== "pending") return;
    if (this.shownApprovalIds.has(approval.id)) return;
    if (this.resolvedApprovalIds.has(approval.id)) return;
    this.shownApprovalIds.add(approval.id);
    this.deps.log(`\n[APPROVAL NEEDED ${approval.id}] ${approval.title}: ${approval.message}`);
  }

  private apply(event: ServerWsEvent): void {
    switch (event.type) {
      case "snapshot":
        for (const approval of event.approvals) this.showApproval(approval);
        break;
      case "session.delta":
        if (event.sessionId === this.deps.sessionId) {
          this.deps.write(visibleText(event.delta));
        }
        break;
      case "session.message":
        if (event.message.sessionId === this.deps.sessionId) {
          // Live messages keep the leading newline that separates them from
          // streamed delta text; transcript replay does not add one.
          if (!this.shownMessageIds.has(event.message.id)) this.deps.log("");
          this.showMessage(event.message);
        }
        break;
      case "approval.created":
        this.showApproval(event.approval);
        break;
      case "approval.resolved":
        this.resolvedApprovalIds.add(event.approval.id);
        break;
      default:
        break;
    }
  }
}
