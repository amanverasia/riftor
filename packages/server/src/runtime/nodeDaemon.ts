import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import type {
  AvailableModel,
  ControlToNodeFrame,
  MachineCapabilities,
  NodeSessionStartSpec,
  NodeToControlFrame,
} from "@riftor/contracts";
import { trimEndMatching, omitUndefined, type NodeExtensionStatus } from "@riftor/contracts";
import { BrowserManager, type BrowserManagerOptions } from "../browser/browserManager.ts";
import { PiRpcClient } from "./piRpcClient.ts";
import { buildAgentBaseEnv } from "./sessionEnv.ts";
import { probeLocalMachine } from "./sshTransport.ts";
import { RIFTOR_VERSION } from "../version.ts";

export interface NodeDaemonOptions {
  controlPlaneUrl: string;
  token: string;
  name?: string | undefined;
  workdir?: string | undefined;
  machineId?: string | undefined;
  heartbeatMs?: number;
  /** Cap on frames buffered for replay while the control plane socket is down. */
  maxQueuedFrames?: number;
  browserManagerOptions?: Partial<BrowserManagerOptions>;
  /** Called when the connection is lost, can't be restored yet, or is back. */
  onNotice?: (message: string) => void;
  /** Called when the node stopped because trying again can't help. Not called by `stop()`. */
  onStopped?: (reason: string) => void;
}

export interface NodeDaemonHandle {
  stop: () => void;
  getMachineId: () => string | null;
  waitConnected: (timeoutMs?: number) => Promise<string>;
}

interface PersistedNodeIdentity {
  machineId?: string;
  name?: string;
}

/** Pure liveness frames are regenerated after reconnect and must not be replayed. */
const NON_QUEUEABLE_FRAME_TYPES: ReadonlySet<NodeToControlFrame["type"]> = new Set([
  "node.hello",
  "node.heartbeat",
]);

/**
 * Streaming deltas are superseded by the next full message snapshot, so
 * replaying them after a reconnect only wastes the bounded buffer.
 */
export function isReplayableSessionFrame(frame: Record<string, unknown>): boolean {
  return String(frame.type ?? "") !== "message_update";
}

function nodeFramePriority(frame: NodeToControlFrame): number {
  switch (frame.type) {
    case "node.session.ui_request":
    case "node.session.started":
    case "node.session.exit":
    case "node.rpc.result":
      return 10;
    case "node.session.frame":
    case "node.session.stderr":
    case "node.browser.status":
    case "node.extension.status":
    case "node.warning":
      return 5;
    default:
      return 1;
  }
}

export interface DroppedNodeFrames {
  /** Live (non-replayable) frames lost per session, e.g. streaming deltas. */
  liveBySession: Record<string, number>;
  /** Replayable frames evicted from the bounded queue per session. */
  queuedBySession: Record<string, number>;
  /** Frames with no session scope that were dropped (browser frames, warnings). */
  machine: number;
}

/**
 * Bounded replay buffer for frames the node produced while its WebSocket was
 * down. Critical control frames (approvals, turn exits, RPC results) outrank
 * streaming/state frames and are the last to be evicted.
 */
export class BoundedNodeFrameQueue {
  private entries: Array<{ frame: NodeToControlFrame; priority: number }> = [];
  private readonly droppedLiveBySession = new Map<string, number>();
  private readonly droppedQueuedBySession = new Map<string, number>();
  private droppedMachine = 0;

  constructor(private readonly limit = 256) {
    if (!Number.isFinite(limit) || limit < 1) {
      throw new Error("BoundedNodeFrameQueue limit must be a positive number");
    }
  }

  get size(): number {
    return this.entries.length;
  }

  push(frame: NodeToControlFrame): boolean {
    if (NON_QUEUEABLE_FRAME_TYPES.has(frame.type)) return false;

    if (frame.type === "node.session.frame" && !isReplayableSessionFrame(frame.frame)) {
      this.bump(this.droppedLiveBySession, frame.sessionId);
      return false;
    }
    if (frame.type === "node.browser.frame") {
      this.droppedMachine += 1;
      return false;
    }

    const priority = nodeFramePriority(frame);
    if (this.entries.length >= this.limit) {
      // Evict the lowest-priority queued frame (oldest wins ties); if nothing
      // is less important than the incoming frame, drop the incoming one.
      let evictIndex = -1;
      for (let i = 0; i < this.entries.length; i += 1) {
        const candidate = this.entries[i]!;
        if (candidate.priority > priority) continue;
        if (evictIndex === -1 || candidate.priority < this.entries[evictIndex]!.priority) {
          evictIndex = i;
        }
      }
      if (evictIndex === -1) {
        this.noteQueuedDrop(frame);
        return false;
      }
      const [evicted] = this.entries.splice(evictIndex, 1);
      if (evicted) this.noteQueuedDrop(evicted.frame);
    }

    this.entries.push({ frame, priority });
    return true;
  }

  drain(): NodeToControlFrame[] {
    const frames = this.entries.map((entry) => entry.frame);
    this.entries = [];
    return frames;
  }

  takeDropped(): DroppedNodeFrames {
    const dropped: DroppedNodeFrames = {
      liveBySession: Object.fromEntries(this.droppedLiveBySession),
      queuedBySession: Object.fromEntries(this.droppedQueuedBySession),
      machine: this.droppedMachine,
    };
    this.droppedLiveBySession.clear();
    this.droppedQueuedBySession.clear();
    this.droppedMachine = 0;
    return dropped;
  }

  private noteQueuedDrop(frame: NodeToControlFrame): void {
    if ("sessionId" in frame && typeof frame.sessionId === "string") {
      this.bump(this.droppedQueuedBySession, frame.sessionId);
    } else {
      this.droppedMachine += 1;
    }
  }

  private bump(map: Map<string, number>, key: string): void {
    map.set(key, (map.get(key) ?? 0) + 1);
  }
}

/** Node WebSocket URL — deliberately token-free (see `nodeWsHeaders`). */
export function nodeWsUrl(wsBase: string): string {
  return `${trimEndMatching(wsBase, /\//)}/ws/node`;
}

/**
 * Handshake headers for the node socket. Bun's WebSocket client accepts an
 * init object with `headers`, so the join token travels in the
 * `Authorization` header instead of the URL query string (which would land
 * in proxy/access logs and process listings).
 */
export function nodeWsHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** Why this node must not connect again, if the control plane closed the connection for good. */
function finalCloseReason(code: number, reason: string): string | null {
  if (code === 4001) return "Another node connected with the same join token. Create a separate token for every machine";
  if (code === 4003) return `The control plane refused this node: ${reason || "Node token revoked"}`;
  return null;
}

/** Asks why a connection failed, because a WebSocket only says that it did. */
async function explainFailedConnection(httpUrl: string, token: string): Promise<{ problem: string; tokenRefused: boolean }> {
  try {
    const res = await fetch(`${httpUrl}/ws/node`, {
      headers: nodeWsHeaders(token),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const answer = (await res.text()).trim().slice(0, 200);
    if (res.status === 401) {
      return { problem: "The control plane refused the join token. It is wrong, expired or revoked", tokenRefused: true };
    }
    const problem = res.status === 403
      ? `The control plane refused the connection: ${answer}`
      : res.status === 400
        ? `The control plane at ${httpUrl} answers, but the WebSocket connection failed. A proxy in between may block it`
        : `There is no Riftor control plane at ${httpUrl} (HTTP ${res.status})`;
    return { problem, tokenRefused: false };
  } catch (error) {
    return {
      problem: `No control plane answers at ${httpUrl}: ${error instanceof Error ? error.message : String(error)}`,
      tokenRefused: false,
    };
  }
}

function toHttpAndWsUrls(rawUrl: string): { httpUrl: string; wsBase: string } {
  const clean = trimEndMatching(rawUrl.trim(), /\//);
  let httpUrl = clean.startsWith("ws://")
    ? `http://${clean.slice(5)}`
    : clean.startsWith("wss://")
      ? `https://${clean.slice(6)}`
      : clean.startsWith("http://") || clean.startsWith("https://")
        ? clean
        : `http://${clean}`;
  // Never propagate a legacy `?token=` baked into the control-plane URL.
  try {
    const parsed = new URL(httpUrl);
    parsed.searchParams.delete("token");
    httpUrl = trimEndMatching(parsed.href, /\//);
  } catch {
    // Keep the string form; the socket URL helper only appends `/ws/node`.
  }
  const wsBase = httpUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://");
  return { httpUrl, wsBase };
}

export async function startRiftorNodeDaemon(opts: NodeDaemonOptions): Promise<NodeDaemonHandle> {
  const workdir = opts.workdir || join(homedir(), ".riftor-node");
  mkdirSync(workdir, { recursive: true });
  mkdirSync(join(workdir, "sessions"), { recursive: true });
  mkdirSync(join(workdir, "workdirs"), { recursive: true });

  const statePath = join(workdir, "node.json");
  let saved: PersistedNodeIdentity = {};
  if (existsSync(statePath)) {
    try {
      saved = JSON.parse(readFileSync(statePath, "utf8")) as PersistedNodeIdentity;
    } catch {
      // ignore corrupt identity file
    }
  }

  let machineId: string | null = opts.machineId ?? saved.machineId ?? null;
  let nodeName = opts.name || saved.name || osHostname();
  const extPath = join(workdir, "riftor-extension.mjs");
  const { httpUrl, wsBase } = toHttpAndWsUrls(opts.controlPlaneUrl);
  const wsUrl = nodeWsUrl(wsBase);

  let capabilities: MachineCapabilities = await probeLocalMachine();
  const liveSessions = new Map<string, { client: PiRpcClient; stopped?: boolean }>();

  let ws: WebSocket | null = null;
  let stopped = false;
  let backoffMs = 1_000;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let wasConnected = false;
  let lastProblem: string | null = null;
  const connectedWaiters: Array<{ resolve: (id: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  /**
   * Sends to the live socket, or buffers for replay when it is down. The queue
   * is bounded and prioritizes control frames over streaming state.
   */
  const outboundQueue = new BoundedNodeFrameQueue(opts.maxQueuedFrames ?? 256);

  const sendNodeFrame = (frame: NodeToControlFrame) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(frame));
        return;
      } catch {
        // Socket died mid-send: buffer instead of losing the frame.
      }
    }
    outboundQueue.push(frame);
  };

  const flushOutboundQueue = () => {
    for (const frame of outboundQueue.drain()) {
      sendNodeFrame(frame);
    }
    const dropped = outboundQueue.takeDropped();
    for (const [sessionId, count] of Object.entries(dropped.liveBySession)) {
      sendNodeFrame({
        type: "node.session.stderr",
        sessionId,
        chunk: `[riftor-node] Control plane was disconnected: ${count} live update(s) were dropped. Final turn and message state are replayed on reconnect.`,
      });
    }
    for (const [sessionId, count] of Object.entries(dropped.queuedBySession)) {
      sendNodeFrame({
        type: "node.session.stderr",
        sessionId,
        chunk: `[riftor-node] Replay buffer limit reached: ${count} queued frame(s) for this session were dropped.`,
      });
    }
    if (dropped.machine > 0) {
      sendNodeFrame({
        type: "node.warning",
        warning: {
          code: "frame_replay_overflow",
          message: `${dropped.machine} node/browser frame(s) were dropped while the control plane was disconnected (replay buffer limit).`,
        },
      });
    }
  };

  // Zero downloads / zero browser launches on node daemon startup.
  const browserManager = new BrowserManager({
    machineId: machineId ?? `node_${nodeName}`,
    runtimeDir: join(workdir, "browser-runtime"),
    ...opts.browserManagerOptions,
    onFrame: (frame) => {
      sendNodeFrame({ type: "node.browser.frame", frame });
      opts.browserManagerOptions?.onFrame?.(frame);
    },
    onStatusUpdated: (status) => {
      const { machineId: _ignored, ...rest } = status;
      sendNodeFrame({ type: "node.browser.status", status: rest });
      opts.browserManagerOptions?.onStatusUpdated?.(status);
    },
  });

  const handleControlFrame = async (frame: ControlToNodeFrame) => {
    if (frame.type === "ctrl.welcome") {
      machineId = frame.machineId;
      nodeName = frame.machineName || nodeName;
      browserManager.setMachineId(frame.machineId);
      writeFileSync(statePath, JSON.stringify({ machineId, name: nodeName }, null, 2), { mode: 0o600 });
      if (frame.extensionBundleSource) {
        const actualHash = createHash("sha256").update(frame.extensionBundleSource, "utf8").digest("hex");
        const expectedHash = frame.extensionHash;
        if (expectedHash && expectedHash !== actualHash) {
          const detail =
            `Extension bundle hash mismatch (expected ${expectedHash.slice(0, 12)}…, got ` +
            `${actualHash.slice(0, 12)}…) — refused to overwrite ${extPath}.`;
          console.error(`[riftor-node] ${detail}`);
          sendNodeFrame({
            type: "node.extension.status",
            status: { ok: false, expectedHash, actualHash, written: false, detail },
          });
        } else {
          try {
            writeFileSync(extPath, frame.extensionBundleSource, "utf8");
            sendNodeFrame({
              type: "node.extension.status",
              status: omitUndefined<NodeExtensionStatus>({ ok: true, expectedHash, actualHash, written: true }),
            });
          } catch (err) {
            const detail = `Could not write ${extPath}: ${err instanceof Error ? err.message : String(err)}`;
            console.error(`[riftor-node] ${detail}`);
            sendNodeFrame({
              type: "node.extension.status",
              status: omitUndefined<NodeExtensionStatus>({ ok: false, expectedHash, actualHash, written: false, detail }),
            });
          }
        }
      } else {
        sendNodeFrame({
          type: "node.extension.status",
          status: { ok: true, written: false, detail: "Control plane did not provide an extension bundle." },
        });
      }
      backoffMs = 1_000;
      if (wasConnected) opts.onNotice?.("Connected again");
      wasConnected = true;
      lastProblem = null;
      const pending = connectedWaiters.splice(0, connectedWaiters.length);
      for (const w of pending) {
        clearTimeout(w.timer);
        w.resolve(machineId);
      }
      return;
    }

    if (frame.type === "ctrl.probe") {
      try {
        capabilities = await probeLocalMachine();
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true, data: { capabilities } });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (frame.type === "ctrl.models.list") {
      const bin =
        frame.binary ||
        (frame.provider === "pi" ? capabilities.providers.pi || "pi" : capabilities.providers.omp || "omp");
      const client = new PiRpcClient({
        command: bin,
        args: ["--mode", "rpc", "--no-session", "--no-extensions"],
      });
      client.start();
      try {
        const raw = await client.getAvailableModels(10_000);
        const models: AvailableModel[] = [];
        for (const m of raw) {
          if (typeof m.provider === "string" && typeof m.id === "string") {
            models.push(omitUndefined<AvailableModel>({
              provider: m.provider,
              id: m.id,
              name: typeof m.name === "string" ? m.name : undefined,
              reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
            }));
          }
        }
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true, data: { models } });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        client.stop();
      }
      return;
    }

    if (frame.type === "ctrl.session.start") {
      await startLocalSessionOnNode(frame.requestId, frame.spec);
      return;
    }

    if (frame.type === "ctrl.session.prompt") {
      const entry = liveSessions.get(frame.sessionId);
      if (!entry) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: `Session ${frame.sessionId} is not active on node ${nodeName}`,
        });
        return;
      }
      try {
        if (frame.steer) await entry.client.steer(frame.message);
        else await entry.client.prompt(frame.message);
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (frame.type === "ctrl.session.set_model") {
      const entry = liveSessions.get(frame.sessionId);
      if (!entry) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: `Session ${frame.sessionId} is not active on node ${nodeName}`,
        });
        return;
      }
      try {
        await entry.client.setModel(frame.provider, frame.modelId);
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (frame.type === "ctrl.session.set_thinking") {
      const entry = liveSessions.get(frame.sessionId);
      if (!entry) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: `Session ${frame.sessionId} is not active on node ${nodeName}`,
        });
        return;
      }
      try {
        await entry.client.setThinkingLevel(frame.level);
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (frame.type === "ctrl.session.abort") {
      const entry = liveSessions.get(frame.sessionId);
      if (entry) {
        try {
          await entry.client.abort();
        } catch {
          // ignore
        }
      }
      sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
      return;
    }

    if (frame.type === "ctrl.session.stop") {
      const entry = liveSessions.get(frame.sessionId);
      if (entry) {
        entry.stopped = true;
        entry.client.stop();
        liveSessions.delete(frame.sessionId);
      }
      return;
    }

    if (frame.type === "ctrl.session.stats") {
      const entry = liveSessions.get(frame.sessionId);
      if (!entry) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: `Session ${frame.sessionId} is not active on node ${nodeName}`,
        });
        return;
      }
      try {
        const res = await entry.client.request({ type: "get_session_stats" }, 2_000);
        if (!res.success) {
          sendNodeFrame({
            type: "node.rpc.result",
            requestId: frame.requestId,
            ok: false,
            error: res.error || "get_session_stats failed",
          });
          return;
        }
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: true,
          data: res.data,
        });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (frame.type === "ctrl.session.ui_response") {
      const entry = liveSessions.get(frame.sessionId);
      if (!entry || entry.client.isClosed) {
        sendNodeFrame({
          type: "node.warning",
          warning: {
            code: "approval_delivery_failed",
            sessionId: frame.sessionId,
            message: `Approval response for session ${frame.sessionId} could not be delivered: session is no longer active on node ${nodeName}.`,
          },
        });
        return;
      }
      try {
        if (frame.cancelled) {
          entry.client.respondUiCancel(frame.rpcRequestId);
        } else if (frame.value !== undefined) {
          entry.client.respondUiValue(frame.rpcRequestId, frame.value);
        } else {
          entry.client.respondUiConfirm(frame.rpcRequestId, Boolean(frame.confirmed));
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        sendNodeFrame({
          type: "node.warning",
          warning: {
            code: "approval_delivery_failed",
            sessionId: frame.sessionId,
            message: `Approval response for session ${frame.sessionId} could not be delivered on node ${nodeName}: ${detail}`,
          },
        });
      }
      return;
    }

    if (frame.type === "ctrl.browser.rpc") {
      try {
        const data = await browserManager.handleRpc(frame.method, frame.params ?? {});
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true, data });
      } catch (err) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  async function startLocalSessionOnNode(requestId: string, spec: NodeSessionStartSpec): Promise<void> {
    const existing = liveSessions.get(spec.sessionId);
    if (existing) {
      existing.stopped = true;
      existing.client.stop();
      liveSessions.delete(spec.sessionId);
    }

    let sessionWorkdir = spec.workdir;
    try {
      mkdirSync(sessionWorkdir, { recursive: true });
    } catch {
      sessionWorkdir = join(workdir, "workdirs", spec.engagementId);
      mkdirSync(sessionWorkdir, { recursive: true });
    }

    const sessionDir = join(workdir, "sessions", spec.sessionId);
    mkdirSync(sessionDir, { recursive: true });

    const binary =
      spec.binary ||
      (spec.provider === "pi" ? capabilities.providers.pi || "pi" : capabilities.providers.omp || "omp");

    const extArgs = existsSync(extPath) ? ["--no-extensions", "-e", extPath] : ["--no-extensions"];
    const args = [
      "--mode",
      spec.provider === "acp" ? "acp" : "rpc",
      "--session-dir",
      sessionDir,
      ...(spec.continueSession ? ["--continue"] : []),
      ...extArgs,
    ];
    if (spec.model) args.push("--model", spec.model);
    if (spec.thinkingLevel) args.push("--thinking", spec.thinkingLevel);

    const record: { client: PiRpcClient; stopped?: boolean } = {} as { client: PiRpcClient; stopped?: boolean };
    const client = new PiRpcClient({
      command: binary,
      args,
      cwd: sessionWorkdir,
      env: {
        // Never spread raw process.env: the daemon's shell may hold the
        // control-plane token and other secrets. Use the same allowlist as
        // local sessions, then layer the control plane's per-session env.
        ...buildAgentBaseEnv(process.env),
        ...spec.env,
        // The remote host owns these regardless of what the control plane sent.
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        RIFTOR_API_URL: httpUrl,
      },
      handlers: {
        onFrame: (f) => sendNodeFrame({ type: "node.session.frame", sessionId: spec.sessionId, frame: f }),
        onUiRequest: (req) =>
          sendNodeFrame({
            type: "node.session.ui_request",
            sessionId: spec.sessionId,
            request: req as unknown as Record<string, unknown>,
          }),
        onStderr: (chunk) => sendNodeFrame({ type: "node.session.stderr", sessionId: spec.sessionId, chunk }),
        onExit: (code, message) => {
          if (record.stopped) return;
          liveSessions.delete(spec.sessionId);
          sendNodeFrame({ type: "node.session.exit", sessionId: spec.sessionId, code, message });
        },
      },
    });
    record.client = client;
    liveSessions.set(spec.sessionId, record);

    try {
      client.start();
      const state = await client.getState(12_000);
      const modelObj = state?.model as Record<string, unknown> | undefined;
      const modelName =
        modelObj && typeof modelObj.provider === "string" && typeof modelObj.id === "string"
          ? `${modelObj.provider}/${modelObj.id}`
          : spec.model;
      const thinkingLevel = typeof state?.thinkingLevel === "string" ? state.thinkingLevel : spec.thinkingLevel;

      sendNodeFrame({
        type: "node.session.started",
        requestId,
        sessionId: spec.sessionId,
        ok: true,
        ...(modelName ? { model: modelName } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      });
    } catch (err) {
      record.stopped = true;
      client.stop();
      liveSessions.delete(spec.sessionId);
      sendNodeFrame({
        type: "node.session.started",
        requestId,
        sessionId: spec.sessionId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function stop() {
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    void browserManager.shutdown();
    for (const entry of liveSessions.values()) {
      entry.stopped = true;
      entry.client.stop();
    }
    liveSessions.clear();
    try {
      ws?.close();
    } catch {
      // ignore
    }
    ws = null;
  }

  function giveUp(reason: string) {
    stop();
    for (const w of connectedWaiters.splice(0, connectedWaiters.length)) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    opts.onStopped?.(reason);
  }

  async function explainFailedAttempt() {
    const { problem, tokenRefused } = await explainFailedConnection(httpUrl, opts.token);
    if (stopped || ws?.readyState === WebSocket.OPEN) return;
    // Agents may still be working here if it was connected before, so only a first attempt ends here.
    if (tokenRefused && !wasConnected) return giveUp(problem);
    if (wasConnected && problem !== lastProblem) opts.onNotice?.(problem);
    lastProblem = problem;
  }

  function scheduleReconnect() {
    if (stopped) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const delay = backoffMs;
    backoffMs = Math.min(15_000, backoffMs * 2);
    reconnectTimer = setTimeout(connect, delay);
  }

  function connect() {
    if (stopped) return;
    try {
      // Bun's WebSocket client accepts a `{ headers }` init object; the DOM
      // lib types only model the protocols argument, hence the cast.
      const sock = new WebSocket(wsUrl, {
        headers: nodeWsHeaders(opts.token),
      } as unknown as string[]);
      ws = sock;
      let opened = false;

      sock.onopen = () => {
        if (ws !== sock) return;
        opened = true;
        sendNodeFrame({
          type: "node.hello",
          payload: {
            ...(machineId ? { machineId } : {}),
            name: nodeName,
            capabilities,
            activeSessionIds: [...liveSessions.keys()],
            nodeVersion: RIFTOR_VERSION,
          },
        });
        // Replay control/state frames produced while the socket was down.
        flushOutboundQueue();
      };

      sock.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as ControlToNodeFrame;
          void handleControlFrame(frame).catch((err) => {
            console.error("[riftor-node] Unhandled error processing control frame:", frame.type, err);
            // Without an answer, the control plane would wait until the request times out.
            if ("requestId" in frame) {
              const error = err instanceof Error ? err.message : String(err);
              sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: false, error });
            }
          });
        } catch {
          // ignore malformed control frame
        }
      };

      sock.onclose = (ev) => {
        if (ws === sock) ws = null;
        if (stopped) return;
        const final = finalCloseReason(ev.code, ev.reason);
        if (final) return giveUp(final);
        if (!opened) void explainFailedAttempt();
        else if (wasConnected) opts.onNotice?.("Connection lost, trying again. Agents on this machine keep running");
        scheduleReconnect();
      };

      sock.onerror = () => {
        // close event triggers reconnect
      };
    } catch {
      scheduleReconnect();
    }
  }

  connect();
  heartbeatTimer = setInterval(() => {
    sendNodeFrame({
      type: "node.heartbeat",
      capabilities,
      activeSessionIds: [...liveSessions.keys()],
    });
  }, opts.heartbeatMs ?? 20_000);

  return {
    stop,
    getMachineId: () => machineId,
    waitConnected: (timeoutMs = 10_000) => {
      if (machineId && ws?.readyState === WebSocket.OPEN) {
        return Promise.resolve(machineId);
      }
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = connectedWaiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) connectedWaiters.splice(idx, 1);
          // A host that drops packets hasn't failed any attempt yet.
          const explained = lastProblem ?? explainFailedConnection(httpUrl, opts.token).then(({ problem }) => problem);
          void Promise.resolve(explained).then((problem) => reject(new Error(problem)));
        }, timeoutMs);
        connectedWaiters.push({ resolve, reject, timer });
      });
    },
  };
}
