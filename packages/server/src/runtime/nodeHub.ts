import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type {
  AvailableModel,
  BrowserFramePayload,
  BrowserRuntimeStatus,
  ControlToNodeFrame,
  Machine,
  MachineCapabilities,
  NodeExtensionStatus,
  NodeSessionStartSpec,
  NodeToControlFrame,
  ProviderKind,
} from "@riftor/contracts";
import { type Loose, omitUndefined } from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import type { ServerWsData, WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import type { RiftorStores } from "../db/stores.ts";
import { isStorageError } from "../db/util.ts";
import { ExpectedError } from "../expectedError.ts";
import { logUnexpectedError } from "../unexpectedErrors.ts";
import type { AgentSettings, RpcUiRequestFrame } from "./piRpcClient.ts";

export interface NodeHubOptions {
  /**
   * How long a node may stay silent (no heartbeat or other frame) before it is
   * treated as dead. Defaults to 60s, i.e. three missed 20s heartbeats.
   */
  heartbeatTimeoutMs?: number;
}

/** Result of comparing a reconnected node's live sessions with stored sessions. */
export interface NodeSessionReconciliation {
  machineId: string;
  reattachedSessionIds: string[];
  lostSessionIds: string[];
}

export interface NodeSessionEventHandlers {
  onFrame: (sessionId: string, frame: Record<string, unknown>) => void;
  onUiRequest: (sessionId: string, req: RpcUiRequestFrame) => void;
  onStderr: (sessionId: string, chunk: string) => void;
  onExit: (sessionId: string, code: number | null, message: string | undefined) => void;
  onNodeDisconnected?: (machineId: string) => void;
  onNodeReconnected?: (machineId: string) => void;
  /** Fired after `node.hello` active-session reconciliation (runtime-level glue). */
  onSessionsReconciled?: (result: NodeSessionReconciliation) => void;
  /** Fired when the node reports the pushed extension bundle hash status. */
  onExtensionStatus?: (machineId: string, status: NodeExtensionStatus) => void;
  /** Fired for other non-fatal node warnings (e.g. dropped frame queue overflow). */
  onWarning?: (machineId: string, warning: { code: string; message: string; sessionId?: string }) => void;
}

export interface NodeBrowserEventHandlers {
  onFrame: (machineId: string, frame: BrowserFramePayload) => void;
  onStatus: (machineId: string, status: Omit<BrowserRuntimeStatus, "machineId">) => void;
  onNodeDisconnected?: (machineId: string) => void;
}

type UiResponseFrame = Extract<ControlToNodeFrame, { type: "ctrl.session.ui_response" }>;

/** How many numbered frames may arrive before the node is told, if no heartbeat comes first. */
const CONFIRM_EVERY = 50;

interface PendingRpc {
  machineId: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ParsedHello {
  machineId?: string | undefined;
  name?: string | undefined;
  capabilities: MachineCapabilities;
  activeSessionIds?: string[] | undefined;
  workingSessionIds?: string[] | undefined;
  runId?: string | undefined;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function parseHelloPayload(payload: unknown): ParsedHello | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (p.machineId != null && (typeof p.machineId !== "string" || !p.machineId.trim())) return null;
  if (p.name != null && typeof p.name !== "string") return null;
  if (!p.capabilities || typeof p.capabilities !== "object" || Array.isArray(p.capabilities)) return null;
  if (p.activeSessionIds != null && !isStringArray(p.activeSessionIds)) return null;
  if (p.workingSessionIds != null && !isStringArray(p.workingSessionIds)) return null;
  if (p.runId != null && (typeof p.runId !== "string" || !p.runId || p.runId.length > 100)) return null;
  return {
    machineId: (p.machineId as string | undefined) || undefined,
    name: p.name as string | undefined,
    capabilities: p.capabilities as MachineCapabilities,
    activeSessionIds: p.activeSessionIds ?? undefined,
    workingSessionIds: p.workingSessionIds ?? undefined,
    runId: p.runId ?? undefined,
  };
}

/** Takes only what it knows, because a node can send anything. Older ones send nothing. */
function readSettings(data: unknown): AgentSettings {
  const { model, thinkingLevel } = (data ?? {}) as Record<string, unknown>;
  return {
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof thinkingLevel === "string" ? { thinkingLevel } : {}),
  };
}

export class NodeHub {
  private static readonly TERMINAL_SESSION_STATUSES: ReadonlySet<string> = new Set([
    "stopped",
    "settled",
    "archived",
  ]);

  private readonly sockets = new Map<string, ServerWebSocket<ServerWsData>>();
  private readonly tokenToMachine = new Map<string, string>();
  /**
   * Every open node socket by join-token id, from upgrade — including ones
   * that have not sent `node.hello` yet, so revocation can close them too.
   */
  private readonly socketsByToken = new Map<string, Set<ServerWebSocket<ServerWsData>>>();
  private readonly expiryTimers = new Map<ServerWebSocket<ServerWsData>, ReturnType<typeof setTimeout>>();
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly heartbeatTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly extensionIssues = new Map<string, NodeExtensionStatus>();
  /** Answers to agents that their node hasn't confirmed yet, by request. */
  private readonly unconfirmedAnswers = new Map<string, { machineId: string; answer: UiResponseFrame }>();
  private readonly heartbeatTimeoutMs: number;
  private sessionHandlers?: NodeSessionEventHandlers;
  private browserHandlers?: NodeBrowserEventHandlers;

  constructor(
    private readonly stores: RiftorStores,
    private readonly wsHub: WsHub,
    private readonly config: RiftorConfig,
    options: NodeHubOptions = {},
  ) {
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 60_000;
  }

  setSessionEventHandlers(handlers: NodeSessionEventHandlers): void {
    this.sessionHandlers = handlers;
  }

  setBrowserEventHandlers(handlers: NodeBrowserEventHandlers): void {
    this.browserHandlers = handlers;
  }

  isConnected(machineId: string): boolean {
    return this.sockets.has(machineId);
  }

  get connectedCount(): number {
    return this.sockets.size;
  }

  /**
   * A node socket has opened. Index it by token right away — before hello —
   * so `disconnectByTokenId` can close it, recheck the token (a revoke can
   * land between upgrade and open), and arm the expiry close.
   */
  handleOpen(ws: ServerWebSocket<ServerWsData>): void {
    if (ws.data.kind !== "node") return;
    this.registerSocket(ws);
    const state = this.stores.tokens.checkNodeToken(ws.data.tokenId);
    if (state !== "ok") {
      this.cutOffSocket(ws, state === "expired" ? "Node token expired" : "Node token revoked");
      return;
    }
    this.armExpiry(ws);
  }

  private registerSocket(ws: ServerWebSocket<ServerWsData>): void {
    if (ws.data.kind !== "node") return;
    let set = this.socketsByToken.get(ws.data.tokenId);
    if (!set) {
      set = new Set();
      this.socketsByToken.set(ws.data.tokenId, set);
    }
    set.add(ws);
  }

  private unregisterSocket(ws: ServerWebSocket<ServerWsData>): void {
    const timer = this.expiryTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(ws);
    }
    if (ws.data.kind !== "node") return;
    const set = this.socketsByToken.get(ws.data.tokenId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) this.socketsByToken.delete(ws.data.tokenId);
    }
  }

  /** Closes the socket when its join token expires, however far out that is. */
  private armExpiry(ws: ServerWebSocket<ServerWsData>): void {
    if (ws.data.kind !== "node" || ws.data.expiresAt === undefined) return;
    const existing = this.expiryTimers.get(ws);
    if (existing) clearTimeout(existing);
    const delay = ws.data.expiresAt - Date.now();
    if (delay <= 0) {
      this.cutOffSocket(ws, "Node token expired");
      return;
    }
    // setTimeout overflows past ~24.8 days; wake up then and re-arm.
    const timer = setTimeout(() => {
      this.expiryTimers.delete(ws);
      this.armExpiry(ws);
    }, Math.min(delay, 2_147_483_647));
    timer.unref?.();
    this.expiryTimers.set(ws, timer);
  }

  /**
   * Ends one node socket for a token reason (revoked/expired). A joined
   * node's connection is torn down at once — machine offline, RPCs rejected —
   * instead of waiting for the close event; a pre-hello socket is just closed.
   */
  private cutOffSocket(ws: ServerWebSocket<ServerWsData>, reason: string): void {
    this.unregisterSocket(ws);
    const machineId = ws.data.kind === "node" ? ws.data.machineId : undefined;
    if (machineId && this.sockets.get(machineId) === ws) {
      this.dropNodeConnection(machineId, ws, true, 4003, reason);
      return;
    }
    try {
      ws.close(4003, reason);
    } catch {
      // ignore if already closing
    }
  }

  /** Latest extension-bundle verification problem for a machine, if any. */
  getExtensionStatus(machineId: string): NodeExtensionStatus | undefined {
    return this.extensionIssues.get(machineId);
  }

  private armHeartbeatWatchdog(machineId: string): void {
    this.clearHeartbeatWatchdog(machineId);
    const timer = setTimeout(() => {
      this.heartbeatTimers.delete(machineId);
      this.handleHeartbeatTimeout(machineId);
    }, this.heartbeatTimeoutMs);
    this.heartbeatTimers.set(machineId, timer);
  }

  private clearHeartbeatWatchdog(machineId: string): void {
    const timer = this.heartbeatTimers.get(machineId);
    if (timer) {
      clearTimeout(timer);
      this.heartbeatTimers.delete(machineId);
    }
  }

  private handleHeartbeatTimeout(machineId: string): void {
    const ws = this.sockets.get(machineId);
    if (!ws) return;
    this.dropNodeConnection(machineId, ws, true, 4002, "Heartbeat timeout");
  }

  /**
   * Tears down one node connection: rejects in-flight RPCs, marks the machine
   * offline and notifies session/browser handlers (which apply the 60s
   * disconnect grace policy). Shared by socket close and heartbeat timeout.
   */
  private dropNodeConnection(
    machineId: string,
    ws: ServerWebSocket<ServerWsData>,
    closeSocket: boolean,
    closeCode: number,
    closeReason: string,
  ): void {
    this.sockets.delete(machineId);
    this.clearHeartbeatWatchdog(machineId);

    for (const [reqId, pending] of this.pendingRpc) {
      if (pending.machineId === machineId) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(reqId);
        pending.reject(new ExpectedError(`Remote node "${this.nameOf(machineId)}" disconnected`, 503));
      }
    }

    try {
      const m = this.stores.getMachine(machineId);
      if (m) {
        const updated = this.stores.updateMachineProbe(machineId, "offline", m.capabilities);
        if (updated) this.wsHub.broadcast({ type: "machine.updated", machine: updated });
      }
      this.sessionHandlers?.onNodeDisconnected?.(machineId);
      this.browserHandlers?.onNodeDisconnected?.(machineId);
    } catch {
      // ignore if DB closed during shutdown
    }

    if (closeSocket) {
      try {
        ws.close(closeCode, closeReason);
      } catch {
        // ignore if already closing
      }
    }
  }

  /** What people call the machine, or its id if the database is already closed. */
  private nameOf(machineId: string): string {
    try {
      return this.stores.getMachine(machineId)?.name ?? machineId;
    } catch {
      return machineId;
    }
  }

  private offline(machineId: string): ExpectedError {
    return new ExpectedError(`Remote node "${this.nameOf(machineId)}" is offline`, 503);
  }

  private sendFrame(machineId: string, frame: ControlToNodeFrame): void {
    const ws = this.sockets.get(machineId);
    if (!ws) throw this.offline(machineId);
    const result = ws.send(JSON.stringify(frame));
    // Bun's ServerWebSocket.send() returns 0 instead of throwing when already closed.
    if (result === 0) {
      throw this.offline(machineId);
    }
  }

  private requestToNode<T>(
    machineId: string,
    buildFrame: (requestId: string) => Loose<ControlToNodeFrame>,
    timeoutMs = 15_000,
  ): Promise<T> {
    const ws = this.sockets.get(machineId);
    if (!ws) return Promise.reject(this.offline(machineId));

    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(requestId);
        reject(new ExpectedError(`Node RPC timeout after ${timeoutMs}ms (${machineId})`, 502));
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
    if (!frame || typeof frame !== "object" || typeof (frame as { type?: unknown }).type !== "string") return;

    try {
      this.handleFrame(ws, ws.data, frame);
    } catch (error) {
      // A node can send anything, and without this, a single odd frame would end Riftor.
      logUnexpectedError(`${frame.type} from a node`, error);
      if (!isStorageError(error)) return;
      // The node connects again after a while, and repeats what it hasn't got confirmed.
      const { machineId } = ws.data;
      if (machineId && this.sockets.get(machineId) === ws) this.dropNodeConnection(machineId, ws, false, 1011, "");
      ws.close(1011, "Riftor can't save anything at the moment");
    }
  }

  private handleFrame(
    ws: ServerWebSocket<ServerWsData>,
    data: Extract<ServerWsData, { kind: "node" }>,
    frame: NodeToControlFrame,
  ): void {
    if (frame.type === "node.hello") {
      // The token was verified at upgrade, which may have been a while ago:
      // a revoke or expiry since then must stop this hello from joining.
      const tokenState = this.stores.tokens.checkNodeToken(data.tokenId);
      if (tokenState !== "ok") {
        console.warn(`[riftor] Rejected node.hello: token ${data.tokenId} is ${tokenState}`);
        this.cutOffSocket(ws, tokenState === "expired" ? "Node token expired" : "Node token revoked");
        return;
      }
      this.registerSocket(ws);
      const hello = parseHelloPayload((frame as { payload?: unknown }).payload);
      if (!hello) {
        console.warn(`[riftor] Rejected malformed node.hello from token ${data.tokenId}`);
        this.rejectHello(ws, "Malformed node.hello");
        return;
      }
      const requestedId = hello.machineId;
      // The DB binding is authoritative: data.machineId is only a snapshot
      // from socket upgrade time.
      const boundId = this.stores.tokens.getNodeTokenMachineId(data.tokenId);
      let existingId: string | undefined;
      if (boundId) {
        if (requestedId && requestedId !== boundId) {
          console.warn(
            `[riftor] Rejected node.hello: token ${data.tokenId} is bound to ${boundId} but requested ${requestedId}`,
          );
          this.rejectHello(ws, "Node token is bound to a different machine");
          return;
        }
        if (this.stores.getMachine(boundId)?.kind === "remote_daemon") existingId = boundId;
      } else if (requestedId) {
        const m = this.stores.getMachine(requestedId);
        if (m && m.kind === "remote_daemon") {
          if (this.stores.tokens.isMachineBoundToOtherNodeToken(m.id, data.tokenId)) {
            console.warn(
              `[riftor] Rejected node.hello: machine ${requestedId} is bound to a different node token than ${data.tokenId}`,
            );
            this.rejectHello(ws, "Machine is bound to a different node token");
            return;
          }
          existingId = m.id;
        }
      }

      const name = hello.name?.trim() || data.label || "remote-node";
      let machine = this.stores.upsertRemoteNodeMachine({
        id: existingId,
        name,
        capabilities: hello.capabilities,
      });
      this.stores.tokens.linkNodeTokenMachine(data.tokenId, machine.id);

      const oldWs = this.sockets.get(machine.id);
      const prevMachineId = data.machineId;
      if (prevMachineId && prevMachineId !== machine.id && this.sockets.get(prevMachineId) === ws) {
        this.sockets.delete(prevMachineId);
        this.clearHeartbeatWatchdog(prevMachineId);
      }
      data.machineId = machine.id;
      const { runId } = hello;
      data.run = runId ? { id: runId, received: this.stores.getReceivedFrame(machine.id, runId) } : undefined;
      this.sockets.set(machine.id, ws);
      this.tokenToMachine.set(data.tokenId, machine.id);
      this.armHeartbeatWatchdog(machine.id);
      this.armExpiry(ws);
      // Only now, or closing it would count as a disconnect and mark the machine offline.
      if (oldWs && oldWs !== ws) {
        try {
          oldWs.close(4001, "Superseded by reconnect");
        } catch {
          // ignore
        }
      }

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

      // Without a pushed bundle the daemon cannot report a hash mismatch, so a
      // stale mismatch warning must not outlive the bundle it referred to.
      if (!extensionBundleSource) this.extensionIssues.delete(machine.id);
      if (extensionBundleSource && this.extensionIssues.has(machine.id)) {
        machine = this.stores.updateMachineProbe(machine.id, "degraded", machine.capabilities) ?? machine;
      }

      const welcome: ControlToNodeFrame = {
        type: "ctrl.welcome",
        machineId: machine.id,
        machineName: machine.name,
        ...(extensionBundleSource && extensionHash ? { extensionBundleSource, extensionHash } : {}),
        ...(data.run ? { received: data.run.received } : {}),
      };
      ws.send(JSON.stringify(welcome), true);
      this.wsHub.broadcast({ type: "machine.updated", machine });
      this.sessionHandlers?.onNodeReconnected?.(machine.id);
      if (hello.activeSessionIds) {
        this.reconcileSessions(machine.id, hello.activeSessionIds, hello.workingSessionIds);
        this.repeatAnswers(ws, machine.id, hello.activeSessionIds);
      }
      return;
    }

    const machineId = data.machineId;
    if (!machineId) return;
    // Frames from a superseded or heartbeat-expired socket must not keep the
    // machine alive or mutate its sessions.
    if (this.sockets.get(machineId) !== ws) return;
    // The expiry timer should have closed this already; don't act on frames
    // from a token past its deadline if it somehow hasn't.
    if (data.expiresAt !== undefined && data.expiresAt <= Date.now()) {
      this.cutOffSocket(ws, "Node token expired");
      return;
    }
    this.armHeartbeatWatchdog(machineId);

    const { run } = data;
    if (!run || frame.seq === undefined) {
      this.processFrame(ws, machineId, frame);
      return;
    }
    // Sent again after a reconnect, because the node couldn't know that it had arrived.
    if (!(frame.seq > run.received)) return;
    try {
      this.processFrame(ws, machineId, frame);
    } catch (error) {
      if (isStorageError(error)) throw error;
      logUnexpectedError(`${frame.type} from a node`, error);
    }
    run.received = frame.seq;
    this.stores.saveReceivedFrame(machineId, run.id, run.received);
    if (run.received % CONFIRM_EVERY === 0) this.confirmReceived(ws);
  }

  private processFrame(ws: ServerWebSocket<ServerWsData>, machineId: string, frame: NodeToControlFrame): void {
    if (frame.type === "node.heartbeat") {
      this.confirmReceived(ws);
      if (frame.capabilities) {
        const status = this.extensionIssues.has(machineId) ? "degraded" : "online";
        const updated = this.stores.updateMachineProbe(machineId, status, frame.capabilities);
        if (updated) this.wsHub.broadcast({ type: "machine.updated", machine: updated });
      }
      if (Array.isArray(frame.activeSessionIds)) this.stopUnwantedSessions(machineId, frame.activeSessionIds);
      return;
    }

    if (frame.type === "node.extension.status") {
      this.handleExtensionStatus(machineId, frame.status);
      return;
    }

    if (frame.type === "node.warning") {
      console.warn(`[riftor] Node ${machineId} warning (${frame.warning.code}): ${frame.warning.message}`);
      this.sessionHandlers?.onWarning?.(machineId, frame.warning);
      return;
    }

    if (frame.type === "node.session.started") {
      const pending = this.pendingRpc.get(frame.requestId);
      if (!pending) return;
      if (pending.machineId !== machineId) {
        console.warn(`[riftor] Dropped RPC result from ${machineId} for a request sent to ${pending.machineId}`);
        return;
      }
      clearTimeout(pending.timer);
      this.pendingRpc.delete(frame.requestId);
      if (frame.ok) {
        pending.resolve({ model: frame.model, thinkingLevel: frame.thinkingLevel });
      } else {
        pending.reject(new ExpectedError(frame.error || "Remote session failed to start", 502));
      }
      return;
    }

    if (frame.type === "node.rpc.result") {
      if (this.unconfirmedAnswers.get(frame.requestId)?.machineId === machineId) {
        this.unconfirmedAnswers.delete(frame.requestId);
        return;
      }
      const pending = this.pendingRpc.get(frame.requestId);
      if (!pending) return;
      if (pending.machineId !== machineId) {
        console.warn(`[riftor] Dropped RPC result from ${machineId} for a request sent to ${pending.machineId}`);
        return;
      }
      clearTimeout(pending.timer);
      this.pendingRpc.delete(frame.requestId);
      if (frame.ok) {
        pending.resolve(frame.data);
      } else {
        pending.reject(new ExpectedError(frame.error || "Remote node RPC error", 502));
      }
      return;
    }

    if (frame.type === "node.session.frame") {
      if (!this.ownsSession(machineId, frame.sessionId, "frame")) return;
      this.sessionHandlers?.onFrame(frame.sessionId, frame.frame);
      return;
    }

    if (frame.type === "node.session.ui_request") {
      if (!this.ownsSession(machineId, frame.sessionId, "ui_request")) return;
      this.sessionHandlers?.onUiRequest(frame.sessionId, frame.request as unknown as RpcUiRequestFrame);
      return;
    }

    if (frame.type === "node.session.stderr") {
      if (!this.ownsSession(machineId, frame.sessionId, "stderr")) return;
      this.sessionHandlers?.onStderr(frame.sessionId, frame.chunk);
      return;
    }

    if (frame.type === "node.session.exit") {
      if (!this.ownsSession(machineId, frame.sessionId, "exit")) return;
      this.sessionHandlers?.onExit(frame.sessionId, frame.code, frame.message);
      return;
    }

    if (frame.type === "node.browser.frame") {
      this.browserHandlers?.onFrame(machineId, frame.frame);
      return;
    }

    if (frame.type === "node.browser.status") {
      this.browserHandlers?.onStatus(machineId, frame.status);
    }
  }

  /** Tells a node that numbers its frames what has arrived. It keeps the rest to send it again. */
  private confirmReceived(ws: ServerWebSocket<ServerWsData>): void {
    if (ws.data.kind !== "node" || !ws.data.run) return;
    ws.send(JSON.stringify({ type: "ctrl.received", seq: ws.data.run.received } satisfies ControlToNodeFrame));
  }

  /** Sends answers again that may have got lost with the last connection. Agents ignore those they know. */
  private repeatAnswers(ws: ServerWebSocket<ServerWsData>, machineId: string, activeSessionIds: string[]): void {
    for (const [requestId, { machineId: recipient, answer }] of this.unconfirmedAnswers) {
      if (recipient !== machineId) continue;
      if (activeSessionIds.includes(answer.sessionId)) ws.send(JSON.stringify(answer));
      else this.unconfirmedAnswers.delete(requestId);
    }
  }

  /** True only when the stored session lives on the machine bound to the sending socket. */
  private ownsSession(machineId: string, sessionId: unknown, kind: string): boolean {
    if (typeof sessionId === "string" && this.stores.getSession(sessionId)?.machineId === machineId) return true;
    console.warn(`[riftor] Dropped node.session.${kind} from ${machineId} for session it does not own`);
    return false;
  }

  private rejectHello(ws: ServerWebSocket<ServerWsData>, reason: string): void {
    try {
      ws.close(4003, reason);
    } catch {
      // ignore
    }
  }

  handleClose(ws: ServerWebSocket<ServerWsData>): void {
    if (ws.data.kind !== "node") return;
    this.unregisterSocket(ws);
    const machineId = ws.data.machineId;
    if (!machineId) return;
    if (this.sockets.get(machineId) !== ws) return;
    this.dropNodeConnection(machineId, ws, false, 1000, "Node disconnected");
  }

  private handleExtensionStatus(machineId: string, status: NodeExtensionStatus): void {
    const machine = this.stores.getMachine(machineId);
    if (!machine) return;

    if (status.ok) {
      this.extensionIssues.delete(machineId);
      if (machine.status === "degraded") {
        const updated = this.stores.updateMachineProbe(machineId, "online", machine.capabilities);
        if (updated) this.wsHub.broadcast({ type: "machine.updated", machine: updated });
      }
    } else {
      this.extensionIssues.set(machineId, status);
      if (machine.status !== "offline") {
        const updated = this.stores.updateMachineProbe(machineId, "degraded", machine.capabilities);
        if (updated) this.wsHub.broadcast({ type: "machine.updated", machine: updated });
      }
      console.warn(
        `[riftor] Node ${machine.name} extension bundle was not accepted: ${status.detail ?? "hash mismatch"}`,
      );
    }
    this.sessionHandlers?.onExtensionStatus?.(machineId, status);
  }

  /**
   * Reconciles the sessions the control plane believes are live on a machine
   * with the sessions the reconnected node actually still has:
   * - alive on the node: clear stale offline markers and broadcast as online;
   * - gone from the node: surface them as lost instead of leaving them stale.
   * Runtime-level reattachment/teardown is delegated to `onSessionsReconciled`.
   */
  reconcileSessions(
    machineId: string,
    activeSessionIds: string[],
    workingSessionIds: string[] = [],
  ): NodeSessionReconciliation {
    this.stopUnwantedSessions(machineId, activeSessionIds);
    const alive = new Set(activeSessionIds);
    const machineName = this.nameOf(machineId);
    const reattachedSessionIds: string[] = [];
    const lostSessionIds: string[] = [];

    const sessions = this.stores
      .listSessions()
      .filter(
        (s) => s.machineId === machineId && !NodeHub.TERMINAL_SESSION_STATUSES.has(s.status),
      );

    for (const session of sessions) {
      if (alive.has(session.id)) {
        reattachedSessionIds.push(session.id);
        const clearOfflineCategory = session.errorCategory === "machine_offline";
        const status = clearOfflineCategory && session.status === "blocked" ? "idle" : session.status;
        // A long outage hides that the agent is still in the middle of its turn.
        const isWorking = status === "idle" && workingSessionIds.includes(session.id);
        if (!session.connectionWarning && !clearOfflineCategory && !isWorking) continue;
        const updated = this.stores.updateSessionState(session.id, {
          connectionWarning: null,
          ...(clearOfflineCategory ? { errorCategory: null, statusDetail: null } : {}),
          status: isWorking ? "working" : status,
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
        continue;
      }

      lostSessionIds.push(session.id);
      // Already surfaced as an error: keep its original detail rather than
      // overwriting it with a generic "lost" message.
      if (session.status === "error") continue;

      const updated = this.stores.updateSessionState(session.id, {
        status: "error",
        statusDetail: `Session lost after node reconnect: it is no longer running on ${machineName}. Resume to continue.`,
        errorCategory: "machine_offline",
        connectionWarning: null,
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    }

    const result: NodeSessionReconciliation = {
      machineId,
      reattachedSessionIds,
      lostSessionIds,
    };
    this.sessionHandlers?.onSessionsReconciled?.(result);
    return result;
  }

  /** Ends agents that shouldn't run anymore, such as one that was stopped while its node was offline. */
  private stopUnwantedSessions(machineId: string, activeSessionIds: readonly string[]): void {
    for (const sessionId of activeSessionIds) {
      const session = this.stores.getSession(String(sessionId));
      if (session?.machineId !== machineId || NodeHub.TERMINAL_SESSION_STATUSES.has(session.status)) {
        this.stopRemoteSession(machineId, String(sessionId));
      }
    }
  }

  async startRemoteSession(
    machineId: string,
    spec: Loose<NodeSessionStartSpec>,
  ): Promise<AgentSettings> {
    return await this.requestToNode<AgentSettings>(
      machineId,
      (requestId) => ({ type: "ctrl.session.start", requestId, spec: omitUndefined<NodeSessionStartSpec>(spec) }),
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

  async setRemoteModel(machineId: string, sessionId: string, provider: string, modelId: string): Promise<AgentSettings> {
    return readSettings(await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.set_model", requestId, sessionId, provider, modelId }),
      12_000,
    ));
  }

  async setRemoteThinking(machineId: string, sessionId: string, level: string): Promise<AgentSettings> {
    return readSettings(await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.set_thinking", requestId, sessionId, level }),
      12_000,
    ));
  }

  async abortRemoteSession(machineId: string, sessionId: string): Promise<void> {
    await this.requestToNode(
      machineId,
      (requestId) => ({ type: "ctrl.session.abort", requestId, sessionId }),
      10_000,
    );
  }

  async getRemoteSessionStats(
    machineId: string,
    sessionId: string,
    timeoutMs = 3_000,
  ): Promise<unknown> {
    return await this.requestToNode<unknown>(
      machineId,
      (requestId) => ({ type: "ctrl.session.stats", requestId, sessionId }),
      timeoutMs,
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
    const requestId = randomUUID();
    const answer: UiResponseFrame = { type: "ctrl.session.ui_response", requestId, sessionId, rpcRequestId, ...decision };
    this.sendFrame(machineId, answer);
    const { data } = this.sockets.get(machineId)!;
    if (data.kind === "node" && data.run) this.unconfirmedAnswers.set(requestId, { machineId, answer });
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

  async sendBrowserRpc<T = unknown>(
    machineId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 25_000,
  ): Promise<T> {
    return await this.requestToNode<T>(
      machineId,
      (requestId) => ({ type: "ctrl.browser.rpc", requestId, method, params }),
      timeoutMs,
    );
  }

  async probeRemoteNode(machineId: string): Promise<Loose<{ online: boolean; machine?: Machine; error?: string }>> {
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
    // Indexed from upgrade, so this also closes sockets that connected with
    // the token but have not sent hello yet.
    const indexed = [...(this.socketsByToken.get(tokenId) ?? [])];
    for (const ws of indexed) this.cutOffSocket(ws, "Node token revoked");
    // Fallback for a joined socket that somehow was never indexed.
    const machineId = this.tokenToMachine.get(tokenId);
    if (!machineId) return;
    const ws = this.sockets.get(machineId);
    if (ws && ws.data.kind === "node" && ws.data.tokenId === tokenId && !indexed.includes(ws)) {
      this.cutOffSocket(ws, "Node token revoked");
    }
  }

  /** Cuts off the node of a machine that is being removed. With its token, it would join again by itself. */
  removeNode(machineId: string): void {
    this.stores.tokens.revokeMachineTokens(machineId);
    const joined = this.sockets.get(machineId);
    if (joined) this.cutOffSocket(joined, "The machine was removed");
    // Pre-hello sockets bound to this machine hold now-revoked tokens; the
    // hello recheck would refuse them, but close them now rather than later.
    for (const set of [...this.socketsByToken.values()]) {
      for (const ws of [...set]) {
        if (ws.data.kind === "node" && ws.data.machineId === machineId) {
          this.cutOffSocket(ws, "The machine was removed");
        }
      }
    }
  }

  disconnectAll(): void {
    for (const [reqId, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      this.pendingRpc.delete(reqId);
      pending.reject(new ExpectedError("Control plane shutting down", 503));
    }
    for (const machineId of [...this.heartbeatTimers.keys()]) {
      this.clearHeartbeatWatchdog(machineId);
    }
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    const all = new Set<ServerWebSocket<ServerWsData>>(this.sockets.values());
    for (const set of this.socketsByToken.values()) {
      for (const ws of set) all.add(ws);
    }
    this.socketsByToken.clear();
    for (const ws of all) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
  }
}
