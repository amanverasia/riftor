import type {
  ActivityEvent,
  AgentSession,
  ApprovalRequest,
  AuthPrincipal,
  Engagement,
  EngagementSnapshot,
  Machine,
  ServerWsEvent,
  SessionMessage,
  SessionMessagePage,
  SessionStatus,
} from "@riftor/contracts";

/** The state of the live connection, as the status line shows it. */
export type ConnectionState = "connecting" | "live" | "reconnecting" | "signed-out";

/** What `GET /api/state` returns, and what a `snapshot` event carries. */
export interface WorkspaceState {
  engagements: Engagement[];
  machines: Machine[];
  sessions: AgentSession[];
  approvals: ApprovalRequest[];
}

export interface TranscriptState {
  /** Consecutive messages, oldest first. Only the newest are kept. */
  messages: SessionMessage[];
  loading: boolean;
  error?: string;
}

/** Output of a turn that hasn't finished yet. */
export interface LiveOutput {
  text: string;
  thinking: string;
}

/** Turns that are still running stream output; for the others it is cleared. */
const TURN_IN_PROGRESS: ReadonlySet<SessionStatus> = new Set(["starting", "working", "blocked"]);

/** Transcripts keep this many of their newest messages. The web app has the rest. */
export const MAX_TRANSCRIPT_MESSAGES = 400;
const MAX_ACTIVITY = 100;
const MAX_ORCHESTRATION_EVENTS = 80;

function upsert<T extends { id: string }>(items: T[], item: T, atFront = false): T[] {
  if (items.some((x) => x.id === item.id)) return items.map((x) => (x.id === item.id ? item : x));
  return atFront ? [item, ...items] : [...items, item];
}

/** Everything the TUI shows, kept current by the live connection. */
export class TuiModel {
  principal: AuthPrincipal | null = null;
  engagements: Engagement[] = [];
  machines: Machine[] = [];
  sessions: AgentSession[] = [];
  approvals: ApprovalRequest[] = [];
  engagementId: string | null = null;
  snapshot: EngagementSnapshot | null = null;
  /** The engagement's activity, newest first. */
  activity: ActivityEvent[] = [];
  readonly transcripts = new Map<string, TranscriptState>();
  readonly live = new Map<string, LiveOutput>();
  connection: ConnectionState = "connecting";

  get engagement(): Engagement | null {
    return (
      (this.snapshot?.engagement.id === this.engagementId ? this.snapshot.engagement : null) ??
      this.engagements.find((e) => e.id === this.engagementId) ??
      null
    );
  }

  /** Whether this sign-in may change anything. Unknown counts as no. */
  get canWrite(): boolean {
    return Boolean(this.principal && this.principal.role !== "viewer");
  }

  /**
   * Takes the lists from `GET /api/state` or a `snapshot` event. Returns whether the open
   * engagement changed because the old one is gone, so its data must be loaded.
   */
  setWorkspace(state: WorkspaceState): boolean {
    this.engagements = state.engagements;
    this.machines = state.machines;
    this.sessions = state.sessions;
    this.approvals = state.approvals;
    // Output of turns that ended, or of sessions that went away, while nobody was listening.
    const running = new Set(state.sessions.filter((s) => TURN_IN_PROGRESS.has(s.status)).map((s) => s.id));
    for (const sessionId of this.live.keys()) {
      if (!running.has(sessionId)) this.live.delete(sessionId);
    }
    if (this.engagementId && this.engagements.some((e) => e.id === this.engagementId)) return false;
    this.selectEngagement(this.engagements[0]?.id ?? null);
    return true;
  }

  /** Opens another engagement. Its snapshot and activity must be loaded next. */
  selectEngagement(engagementId: string | null): void {
    if (engagementId === this.engagementId) return;
    this.engagementId = engagementId;
    this.snapshot = null;
    this.activity = [];
    this.transcripts.clear();
  }

  setSnapshot(snapshot: EngagementSnapshot): void {
    if (snapshot.engagement.id === this.engagementId) this.snapshot = snapshot;
  }

  /** Takes the newest activity page (newest first), keeping live events that arrived meanwhile. */
  setActivity(engagementId: string, events: ActivityEvent[]): void {
    if (engagementId !== this.engagementId) return;
    const known = new Set(events.map((e) => e.id));
    const newer = this.activity.filter((e) => !known.has(e.id) && e.createdAt >= (events[0]?.createdAt ?? ""));
    this.activity = [...newer, ...events].slice(0, MAX_ACTIVITY);
  }

  transcriptLoading(sessionId: string): void {
    const held = this.transcripts.get(sessionId);
    this.transcripts.set(sessionId, { messages: held?.messages ?? [], loading: true });
  }

  /** Takes the newest page of a transcript, keeping live messages that arrived after it. */
  setTranscript(sessionId: string, page: SessionMessagePage): void {
    const held = this.transcripts.get(sessionId)?.messages ?? [];
    const last = page.messages.at(-1)?.seq ?? 0;
    const newer = held.filter((m) => m.seq > last);
    this.transcripts.set(sessionId, {
      messages: [...page.messages, ...newer].slice(-MAX_TRANSCRIPT_MESSAGES),
      loading: false,
    });
  }

  transcriptFailed(sessionId: string, error: string): void {
    const held = this.transcripts.get(sessionId);
    this.transcripts.set(sessionId, { messages: held?.messages ?? [], loading: false, error });
  }

  /** Applies a live event. Returns whether the open engagement must be loaded again. */
  apply(event: ServerWsEvent): boolean {
    switch (event.type) {
      case "heartbeat":
        return false;
      case "snapshot":
        return this.setWorkspace(event);
      case "engagement.updated":
        this.engagements = upsert(this.engagements, event.engagement, true);
        if (this.snapshot?.engagement.id === event.engagement.id) {
          this.snapshot = { ...this.snapshot, engagement: event.engagement };
        }
        return false;
      case "engagement.deleted": {
        this.engagements = this.engagements.filter((e) => e.id !== event.engagementId);
        this.sessions = this.sessions.filter((s) => s.engagementId !== event.engagementId);
        this.approvals = this.approvals.filter((a) => a.engagementId !== event.engagementId);
        if (this.engagementId !== event.engagementId) return false;
        this.selectEngagement(this.engagements[0]?.id ?? null);
        return true;
      }
      case "machine.updated":
        this.machines = upsert(this.machines, event.machine);
        return false;
      case "machine.deleted":
        this.machines = this.machines.filter((m) => m.id !== event.machineId);
        return false;
      case "session.updated":
        this.sessions = upsert(this.sessions, event.session, true);
        if (!TURN_IN_PROGRESS.has(event.session.status)) this.live.delete(event.session.id);
        return false;
      case "session.delta": {
        const live = this.live.get(event.sessionId) ?? { text: "", thinking: "" };
        live[event.kind] += event.delta;
        this.live.set(event.sessionId, live);
        return false;
      }
      case "session.message": {
        const { message } = event;
        // The finished message replaces its own stream.
        if (message.role === "assistant") this.live.delete(message.sessionId);
        // Also while the page loads: `setTranscript` keeps what is newer than the page.
        const held = this.transcripts.get(message.sessionId);
        if (held && (held.messages.at(-1)?.seq ?? 0) < message.seq) {
          held.messages = [...held.messages, message].slice(-MAX_TRANSCRIPT_MESSAGES);
        }
        return false;
      }
      case "approval.created":
      case "approval.resolved":
        this.approvals = upsert(this.approvals, event.approval, true);
        return false;
      case "activity.created":
        if (event.event.engagementId === this.engagementId && !this.activity.some((e) => e.id === event.event.id)) {
          this.activity = [event.event, ...this.activity].slice(0, MAX_ACTIVITY);
        }
        return false;
      default:
        this.applyToSnapshot(event);
        return false;
    }
  }

  private applyToSnapshot(event: ServerWsEvent): void {
    const snap = this.snapshot;
    if (!snap) return;
    const id = snap.engagement.id;
    switch (event.type) {
      case "finding.upserted":
        if (event.finding.engagementId === id) this.snapshot = { ...snap, findings: upsert(snap.findings, event.finding) };
        break;
      case "finding.deleted":
        if (event.engagementId === id) {
          this.snapshot = { ...snap, findings: snap.findings.filter((f) => f.id !== event.findingId) };
        }
        break;
      case "asset.upserted":
        if (event.asset.engagementId === id) this.snapshot = { ...snap, assets: upsert(snap.assets, event.asset) };
        break;
      case "exploration.upserted":
        if (event.node.engagementId === id) {
          this.snapshot = { ...snap, exploration: upsert(snap.exploration, event.node) };
        }
        break;
      case "methodology.updated":
        if (event.item.engagementId === id) {
          this.snapshot = { ...snap, methodology: upsert(snap.methodology, event.item) };
        }
        break;
      case "evidence.created":
        if (event.evidence.engagementId === id) {
          this.snapshot = { ...snap, evidence: upsert(snap.evidence, event.evidence) };
        }
        break;
      case "orchestration.event":
        if (event.event.engagementId === id && !snap.orchestrationEvents.some((e) => e.id === event.event.id)) {
          this.snapshot = {
            ...snap,
            orchestrationEvents: [...snap.orchestrationEvents, event.event].slice(-MAX_ORCHESTRATION_EVENTS),
          };
        }
        break;
      default:
        break;
    }
  }
}
