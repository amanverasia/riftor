import type { AuthPrincipal, ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";

export interface WsClientData {
  principal: AuthPrincipal;
}

function eventEngagementId(event: ServerWsEvent): string | undefined {
  switch (event.type) {
    case "engagement.updated":
      return event.engagement.id;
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
    default:
      return undefined;
  }
}

export class WsHub {
  private readonly clients = new Set<ServerWebSocket<WsClientData>>();

  add(ws: ServerWebSocket<WsClientData>): void {
    this.clients.add(ws);
  }

  remove(ws: ServerWebSocket<WsClientData>): void {
    this.clients.delete(ws);
  }

  broadcast(event: ServerWsEvent): void {
    const payload = JSON.stringify(event);
    const targetEng = eventEngagementId(event);
    for (const ws of this.clients) {
      const scopedEng = ws.data?.principal?.engagementId;
      if (scopedEng && targetEng && scopedEng !== targetEng) {
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        this.clients.delete(ws);
      }
    }
  }

  get clientCount(): number {
    return this.clients.size;
  }
}
