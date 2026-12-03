import type { ServerWsEvent } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";

export class WsHub {
  private readonly clients = new Set<ServerWebSocket<unknown>>();

  add(ws: ServerWebSocket<unknown>): void {
    this.clients.add(ws);
  }

  remove(ws: ServerWebSocket<unknown>): void {
    this.clients.delete(ws);
  }

  broadcast(event: ServerWsEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.clients) {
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
