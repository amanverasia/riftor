import type { AuthPrincipal, ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import { redactWsEventForViewer } from "../security/viewerRedaction.ts";

export type ServerWsData =
  | { kind: "ui"; principal: AuthPrincipal; tokenKind: "master" | "access"; tokenId?: string | undefined; expiresAt?: number | undefined }
  | {
      kind: "node";
      tokenId: string;
      label: string;
      machineId?: string | undefined;
      /** Join-token deadline (epoch ms); the socket is closed when it passes. */
      expiresAt?: number | undefined;
      /** Only for nodes that number their frames: this run of the daemon, and its last frame that arrived. */
      run?: { id: string; received: number } | undefined;
    };

export type WsClientData = ServerWsData;

function eventEngagementId(event: ServerWsEvent): string | undefined {
  switch (event.type) {
    case "engagement.updated":
      return event.engagement.id;
    case "engagement.deleted":
      return event.engagementId;
    case "finding.upserted":
      return event.finding.engagementId;
    case "finding.deleted":
      return event.engagementId;
    case "asset.upserted":
      return event.asset.engagementId;
    case "exploration.upserted":
      return event.node.engagementId;
    case "methodology.updated":
      return event.item.engagementId;
    case "evidence.created":
      return event.evidence.engagementId;
    case "note.created":
      return event.note.engagementId;
    case "note.deleted":
      return event.engagementId;
    case "session.updated":
      return event.session.engagementId;
    case "approval.created":
    case "approval.resolved":
      return event.approval.engagementId;
    case "orchestration.event":
    case "activity.created":
      return event.event.engagementId;
    case "browser.context.updated":
      return event.context.engagementId;
    case "browser.context.closed":
      return event.engagementId;
    default:
      return undefined;
  }
}

/** Events that belong to one session and must be scoped via that session's engagement. */
function eventSessionId(event: ServerWsEvent): string | undefined {
  if (event.type === "session.message") return event.message.sessionId;
  if (event.type === "session.delta") return event.sessionId;
  return undefined;
}

export type WsBroadcastListener = (event: ServerWsEvent) => void;

/** Compressing a token-sized frame costs more than it saves. */
const COMPRESS_FROM_CHARS = 1024;

export class WsHub {
  private static readonly MAX_SESSION_CACHE = 2_000;
  private readonly clients = new Set<ServerWebSocket<WsClientData>>();
  private readonly listeners = new Set<WsBroadcastListener>();
  private readonly sessionEngagementCache = new Map<string, string>();
  private resolveSessionEngagement: ((sessionId: string) => string | undefined) | null = null;

  /** Lets session-scoped events (messages, deltas) respect engagement-scoped tokens. */
  setSessionEngagementResolver(resolver: (sessionId: string) => string | undefined): void {
    this.resolveSessionEngagement = resolver;
  }

  /** Observe every broadcast (e.g. to derive the activity timeline). Listener errors are swallowed. */
  addListener(listener: WsBroadcastListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setCachedSessionEngagement(sessionId: string, engagementId: string): void {
    if (this.sessionEngagementCache.has(sessionId)) {
      this.sessionEngagementCache.delete(sessionId);
    } else if (this.sessionEngagementCache.size >= WsHub.MAX_SESSION_CACHE) {
      const oldest = this.sessionEngagementCache.keys().next().value;
      if (oldest !== undefined) this.sessionEngagementCache.delete(oldest);
    }
    this.sessionEngagementCache.set(sessionId, engagementId);
  }

  private engagementFor(event: ServerWsEvent): { engagementId?: string | undefined; sessionScoped: boolean } {
    const direct = eventEngagementId(event);
    if (direct) return { engagementId: direct, sessionScoped: false };
    const sessionId = eventSessionId(event);
    if (!sessionId) return { sessionScoped: false };
    let engagementId = this.sessionEngagementCache.get(sessionId);
    if (engagementId) {
      // Refresh LRU ordering.
      this.sessionEngagementCache.delete(sessionId);
      this.sessionEngagementCache.set(sessionId, engagementId);
    } else if (this.resolveSessionEngagement) {
      engagementId = this.resolveSessionEngagement(sessionId);
      if (engagementId) this.setCachedSessionEngagement(sessionId, engagementId);
    }
    return { engagementId, sessionScoped: true };
  }

  add(ws: ServerWebSocket<WsClientData>): void {
    this.clients.add(ws);
  }

  remove(ws: ServerWebSocket<WsClientData>): void {
    this.clients.delete(ws);
  }

  private closeClient(ws: ServerWebSocket<WsClientData>, reason: string): void {
    this.clients.delete(ws);
    try {
      ws.close(4001, reason);
    } catch {
      // The transport may already be closed.
    }
  }

  closeByTokenId(tokenId: string): void {
    for (const ws of this.clients) {
      if (ws.data.kind === "ui" && ws.data.tokenKind === "access" && ws.data.tokenId === tokenId) {
        this.closeClient(ws, "Access token revoked");
      }
    }
  }

  private closeIfExpired(ws: ServerWebSocket<WsClientData>, now: number): boolean {
    const expiresAt = ws.data.kind === "ui" ? ws.data.expiresAt : undefined;
    if (expiresAt === undefined || expiresAt > now) return false;
    this.closeClient(ws, "Access token expired");
    return true;
  }

  /** Close expired sign-ins, then let every other client know its connection still works. */
  heartbeat(now = Date.now()): void {
    const frame = JSON.stringify({ type: "heartbeat" } satisfies ServerWsEvent);
    for (const ws of this.clients) {
      if (!this.closeIfExpired(ws, now)) this.send(ws, frame);
    }
  }

  private send(ws: ServerWebSocket<WsClientData>, frame: string): void {
    try {
      ws.send(frame, frame.length >= COMPRESS_FROM_CHARS);
    } catch {
      this.clients.delete(ws);
    }
  }

  broadcast(event: ServerWsEvent): void {
    if (event.type === "engagement.deleted") {
      for (const [sid, engId] of this.sessionEngagementCache) {
        if (engId === event.engagementId) {
          this.sessionEngagementCache.delete(sid);
        }
      }
    }
    const payload = JSON.stringify(event);
    // Viewer sockets get a redacted copy (evidence, transcripts, findings, …);
    // computed lazily once and shared by every viewer client on this broadcast.
    // Internal listeners below still observe the original event.
    let viewerPayload: string | undefined;
    const viewerFrame = (): string => {
      viewerPayload ??= JSON.stringify(redactWsEventForViewer(event));
      return viewerPayload;
    };
    const { engagementId: targetEng, sessionScoped } = this.engagementFor(event);
    const nowMs = Date.now();
    for (const ws of this.clients) {
      if (this.closeIfExpired(ws, nowMs)) continue;
      const principal = ws.data?.kind === "ui" ? ws.data.principal : undefined;
      const scopedEng = principal?.engagementId;
      if (scopedEng && targetEng && scopedEng !== targetEng) {
        continue;
      }
      // A session event we can't attribute must not leak to engagement-scoped clients.
      if (scopedEng && sessionScoped && !targetEng) {
        continue;
      }
      this.send(ws, principal?.role === "viewer" ? viewerFrame() : payload);
    }
    if (event.type !== "activity.created") this.notify(event);
  }

  private notify(event: ServerWsEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // listeners are best-effort
      }
    }
  }

  get clientCount(): number {
    return this.clients.size;
  }
}
