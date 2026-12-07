import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type {
  AvailableModel,
  ControlToNodeFrame,
  Machine,
  MachineCapabilities,
  NodeSessionStartSpec,
  NodeToControlFrame,
  ProviderKind,
} from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import type { LiveBrowserView } from "../browser/liveView.ts";
import type { ServerWsData, WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import type { RiftorStores } from "../db/stores.ts";
import type { RpcUiRequestFrame } from "./piRpcClient.ts";

export interface NodeSessionEventHandlers {
  onFrame: (sessionId: string, frame: Record<string, unknown>) => void;
  onUiRequest: (sessionId: string, req: RpcUiRequestFrame) => void;
  onStderr: (sessionId: string, chunk: string) => void;
  onExit: (sessionId: string, code: number | null) => void;
  onNodeDisconnected?: (machineId: string) => void;
  onNodeReconnected?: (machineId: string) => void;
}

interface PendingRpc {
  machineId: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NodeHub {
  private readonly sockets = new Map<string, ServerWebSocket<ServerWsData>>();
  private readonly tokenToMachine = new Map<string, string>();
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private sessionHandlers?: NodeSessionEventHandlers;
  private liveView?: LiveBrowserView;

  constructor(
    private readonly stores: RiftorStores,
    private readonly wsHub: WsHub,
    private readonly config: RiftorConfig,
  ) {}

  setSessionEventHandlers(handlers: NodeSessionEventHandlers): void {
    this.sessionHandlers = handlers;
  }

  setLiveView(view: LiveBrowserView): void {
    this.liveView = view;
  }

  /** Ask a worker to open a live browser view and start streaming frames. */
  startLiveBrowser(
    machineId: string,
    opts: { streamId: string; url: string; engine?: "camoufox" | "chromium"; width?: number; height?: number },
  ): Promise<unknown> {
    return this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.browser.start", requestId, ...opts }),
      30_000,
    );
  }

  stopLiveBrowser(machineId: string, streamId: string): Promise<unknown> {
    return this.requestToNode(machineId, (requestId) => ({ type: "ctrl.browser.stop", requestId, streamId }), 15_000);
  }

  isConnected(machineId: string): boolean {
    return this.sockets.has(machineId);
  }

  private sendFrame(machineId: string, frame: ControlToNodeFrame): void {
    const ws = this.sockets.get(machineId);
    if (!ws) throw new Error(`Remote node "${machineId}" is offline`);
    ws.send(JSON.stringify(frame));
  }

  private requestToNode<T>(
    machineId: string,
    buildFrame: (requestId: string) => ControlToNodeFrame,
    timeoutMs = 15_000,
  ): Promise<T> {
    const ws = this.sockets.get(machineId);
    if (!ws) return Promise.reject(new Error(`Remote node "${machineId}" is offline`));

    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(requestId);
        reject(new Error(`Node RPC timeout after ${timeoutMs}ms (${machineId})`));
      }, timeoutMs);

      this.pendingRpc.set(requestId, {
        machineId,
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });

      try {
        ws.send(JSON.stringify(buildFrame(requestId)));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  handleMessage(ws: ServerWebSocket<ServerWsData>, rawText: string): void {
    if (ws.data.kind !== "node") return;

    let frame: NodeToControlFrame;
    try {
      frame = JSON.parse(rawText) as NodeToControlFrame;
    } catch {
      return;
    }

    if (frame.type === "node.hello") {
      const requestedId = frame.payload.machineId;
      let existingId: string | undefined;
      if (requestedId) {
        const m = this.stores.getMachine(requestedId);
        if (m && m.kind === "remote_daemon") existingId = m.id;
      }
      if (!existingId) {
        const prev = this.tokenToMachine.get(ws.data.tokenId);
        if (prev && this.stores.getMachine(prev)?.kind === "remote_daemon") {
          existingId = prev;
        }
      }

      const name = frame.payload.name?.trim() || ws.data.label || "remote-node";
      const machine = this.stores.upsertRemoteNodeMachine({
        id: existingId,
        name,
        capabilities: frame.payload.capabilities,
      });
      this.stores.linkNodeTokenMachine(ws.data.tokenId, machine.id);

      const oldWs = this.sockets.get(machine.id);
      if (oldWs && oldWs !== ws) {
        try {
          oldWs.close(4001, "Superseded by reconnect");
        } catch {
          // ignore
        }
      }

      ws.data.machineId = machine.id;
      this.sockets.set(machine.id, ws);
      this.tokenToMachine.set(ws.data.tokenId, machine.id);

      let extensionBundleSource: string | undefined;
      let extensionHash: string | undefined;
      if (existsSync(this.config.extensionBundlePath)) {
        try {
          extensionBundleSource = readFileSync(this.config.extensionBundlePath, "utf8");
          extensionHash = createHash("sha256").update(extensionBundleSource, "utf8").digest("hex");
        } catch {
          // optional if extension build hasn't run yet
        }
      }

      const welcome: ControlToNodeFrame = {
        type: "ctrl.welcome",
        machineId: machine.id,
        machineName: machine.name,
        ...(extensionBundleSource ? { extensionBundleSource, extensionHash } : {}),
      };
      ws.send(JSON.stringify(welcome));
      this.wsHub.broadcast({ type: "machine.updated", machine });
      this.sessionHandlers?.onNodeReconnected?.(machine.id);
      return;
    }

    const machineId = ws.data.machineId;
    if (!machineId) return;

    if (frame.type === "node.heartbeat") {
      if (frame.capabilities) {
        const updated = this.stores.updateMachineProbe(machineId, "online", frame.capabilities);
        if (updated) this.wsHub.broadcast({ type: "machine.updated", machine: updated });
      }
      return;
    }

    if (frame.type === "node.browser.frame") {
      const machineId = ws.data.machineId;
      if (machineId) {
        this.liveView?.setFrame(machineId, {
          streamId: frame.streamId,
          ts: frame.ts,
          mime: frame.mime,
          data: frame.data,
        });
      }
      return;
    }

    if (frame.type === "node.browser.status") {
      const machineId = ws.data.machineId;
      if (machineId) {
        this.liveView?.setStatus(machineId, {
          streamId: frame.streamId,
          running: frame.running,
          url: frame.url,
          error: frame.error,
        });
        this.wsHub.broadcast({
          type: "browser.stream",
          machineId,
          streamId: frame.streamId,
          running: frame.running,
          url: frame.url,
          error: frame.error,
        });
      }
      return;
    }

    if (frame.type === "node.session.started") {
      const pending = this.pendingRpc.get(frame.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(frame.requestId);
      if (frame.ok) {
        pending.resolve({ model: frame.model, thinkingLevel: frame.thinkingLevel });
      } else {
        pending.reject(new Error(frame.error || "Remote session failed to start"));
      }
      return;
    }

    if (frame.type === "node.rpc.result") {
      const pending = this.pendingRpc.get(frame.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(frame.requestId);
      if (frame.ok) {
        pending.resolve(frame.data);
      } else {
        pending.reject(new Error(frame.error || "Remote node RPC error"));
      }
      return;
    }

    if (frame.type === "node.session.frame") {
      this.sessionHandlers?.onFrame(frame.sessionId, frame.frame);
      return;
    }

    if (frame.type === "node.session.ui_request") {
      this.sessionHandlers?.onUiRequest(frame.sessionId, frame.request as unknown as RpcUiRequestFrame);
      return;
    }

    if (frame.type === "node.session.stderr") {
      this.sessionHandlers?.onStderr(frame.sessionId, frame.chunk);
      return;
    }

    if (frame.type === "node.session.exit") {
      this.sessionHandlers?.onExit(frame.sessionId, frame.code);
    }
  }

  handleClose(ws: ServerWebSocket<ServerWsData>): void {
    if (ws.data.kind !== "node") return;
    const machineId = ws.data.machineId;
    if (!machineId) return;
    if (this.sockets.get(machineId) !== ws) return;

    this.sockets.delete(machineId);
    for (const [reqId, pending] of this.pendingRpc) {
      if (pending.machineId === machineId) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(reqId);
        pending.reject(new Error(`Remote node "${machineId}" disconnected`));
      }
    }

    try {
      const m = this.stores.getMachine(machineId);
      if (m) {
        const updated = this.stores.updateMachineProbe(machineId, "offline", m.capabilities);
        if (updated) this.wsHub.broadcast({ type: "machine.updated", machine: updated });
      }
      this.sessionHandlers?.onNodeDisconnected?.(machineId);
    } catch {
      // ignore if DB closed during shutdown
    }
  }

  async startRemoteSession(
    machineId: string,
    spec: NodeSessionStartSpec,
  ): Promise<{ model?: string; thinkingLevel?: string }> {
    return await this.requestToNode<{ model?: string; thinkingLevel?: string }>(
      machineId,
      (requestId) => ({ type: "ctrl.session.start", requestId, spec }),
      20_000,
    );
  }

  async promptRemoteSession(machineId: string, sessionId: string, message: string, steer: boolean): Promise<void> {
    await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.prompt", requestId, sessionId, message, steer }),
      12_000,
    );
  }

  async setRemoteModel(machineId: string, sessionId: string, provider: string, modelId: string): Promise<void> {
    await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.set_model", requestId, sessionId, provider, modelId }),
      12_000,
    );
  }

  async setRemoteThinking(machineId: string, sessionId: string, level: string): Promise<void> {
    await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.set_thinking", requestId, sessionId, level }),
      12_000,
    );
  }

  async abortRemoteSession(machineId: string, sessionId: string): Promise<void> {
    await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.abort", requestId, sessionId }),
      10_000,
    );
  }

  stopRemoteSession(machineId: string, sessionId: string): void {
    const ws = this.sockets.get(machineId);
    if (!ws) return;
    try {
      ws.send(JSON.stringify({ type: "ctrl.session.stop", requestId: randomUUID(), sessionId }));
    } catch {
      // ignore if closing
    }
  }

  sendRemoteUiResponse(
    machineId: string,
    sessionId: string,
    rpcRequestId: string,
    decision: { confirmed?: boolean; value?: string; cancelled?: boolean },
  ): void {
    this.sendFrame(machineId, {
      type: "ctrl.session.ui_response",
      sessionId,
      rpcRequestId,
      ...decision,
    });
  }

  async listRemoteModels(
    machineId: string,
    provider: ProviderKind,
    binary?: string,
  ): Promise<AvailableModel[]> {
    const res = await this.requestToNode<{ models?: AvailableModel[] }>(
      machineId,
      (requestId) => ({ type: "ctrl.models.list", requestId, provider, binary }),
      14_000,
    );
    return Array.isArray(res?.models) ? res.models : [];
  }

  async probeRemoteNode(machineId: string): Promise<{ online: boolean; machine?: Machine; error?: string }> {
    if (!this.sockets.has(machineId)) {
      return { online: false, machine: this.stores.getMachine(machineId) ?? undefined, error: "Node daemon is offline" };
    }
    try {
      const res = await this.requestToNode<{ capabilities?: MachineCapabilities }>(
        machineId,
        (requestId) => ({ type: "ctrl.probe", requestId }),
        12_000,
      );
      if (res?.capabilities) {
        const updated = this.stores.updateMachineProbe(machineId, "online", res.capabilities)!;
        this.wsHub.broadcast({ type: "machine.updated", machine: updated });
        return { online: true, machine: updated };
      }
      return { online: true, machine: this.stores.getMachine(machineId) ?? undefined };
    } catch (err) {
      return {
        online: false,
        machine: this.stores.getMachine(machineId) ?? undefined,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  disconnectByTokenId(tokenId: string): void {
    const machineId = this.tokenToMachine.get(tokenId);
    if (!machineId) return;
    const ws = this.sockets.get(machineId);
    if (ws && ws.data.kind === "node" && ws.data.tokenId === tokenId) {
      try {
        ws.close(4003, "Node token revoked");
      } catch {
        // ignore
      }
    }
  }

  disconnectAll(): void {
    for (const [reqId, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      this.pendingRpc.delete(reqId);
      pending.reject(new Error("Control plane shutting down"));
    }
    for (const ws of this.sockets.values()) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
  }
}
