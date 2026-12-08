import type { AuthPrincipal, ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";

export type ServerWsData =
  | { kind: "ui"; principal: AuthPrincipal }
  | { kind: "node"; tokenId: string; label: string; machineId?: string };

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

export class WsHub {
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

  private engagementFor(event: ServerWsEvent): { engagementId?: string; sessionScoped: boolean } {
    const direct = eventEngagementId(event);
    if (direct) return { engagementId: direct, sessionScoped: false };
    const sessionId = eventSessionId(event);
    if (!sessionId) return { sessionScoped: false };
    let engagementId = this.sessionEngagementCache.get(sessionId);
    if (!engagementId && this.resolveSessionEngagement) {
      engagementId = this.resolveSessionEngagement(sessionId);
      if (engagementId) this.sessionEngagementCache.set(sessionId, engagementId);
    }
    return { engagementId, sessionScoped: true };
  }

  add(ws: ServerWebSocket<WsClientData>): void {
    this.clients.add(ws);
  }

  remove(ws: ServerWebSocket<WsClientData>): void {
    this.clients.delete(ws);
  }

  broadcast(event: ServerWsEvent): void {
    const payload = JSON.stringify(event);
    let viewerRuntimePayload: string | undefined;
    if (event.type === "browser.runtime.updated") {
      const { executablePath: _ignored, ...rest } = event.status;
      viewerRuntimePayload = JSON.stringify({
        type: "browser.runtime.updated",
        status: { ...rest, canInstall: false },
      });
    }
    const { engagementId: targetEng, sessionScoped } = this.engagementFor(event);
    for (const ws of this.clients) {
      const principal = ws.data?.kind === "ui" ? ws.data.principal : undefined;
      const scopedEng = principal?.engagementId;
      if (scopedEng && targetEng && scopedEng !== targetEng) {
        continue;
      }
      // A session event we can't attribute must not leak to engagement-scoped clients.
      if (scopedEng && sessionScoped && !targetEng) {
        continue;
      }
      const frameText =
        viewerRuntimePayload && principal?.role === "viewer" ? viewerRuntimePayload : payload;
      try {
        ws.send(frameText);
      } catch {
        this.clients.delete(ws);
      }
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
