import { createHash, randomUUID } from "node:crypto";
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
import { MAX_NODE_FRAME_BYTES, trimEndMatching, omitUndefined, type NodeExtensionStatus } from "@riftor/contracts";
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
 * Streaming deltas are superseded by the next full message snapshot, and the control plane doesn't
 * use the others, so replaying them after a reconnect only wastes the bounded buffer.
 */
const NON_REPLAYABLE_SESSION_FRAMES: ReadonlySet<unknown> = new Set([
  "message_start",
  "message_update",
  "tool_execution_update",
  "turn_start",
  "turn_end",
]);

function isReplayable(frame: NodeToControlFrame): boolean {
  if (frame.type === "node.session.frame") return !NON_REPLAYABLE_SESSION_FRAMES.has(frame.frame.type);
  return !NON_QUEUEABLE_FRAME_TYPES.has(frame.type) && frame.type !== "node.browser.frame";
}

function nodeFramePriority(frame: NodeToControlFrame): number {
  switch (frame.type) {
    case "node.session.ui_request":
    case "node.session.started":
    case "node.session.exit":
    case "node.rpc.result":
      return 10;
    case "node.session.frame":
      // Without it, the session would seem to be working forever.
      return frame.frame.type === "agent_end" ? 10 : 5;
    case "node.session.stderr":
    case "node.browser.status":
    case "node.extension.status":
    case "node.warning":
      return 5;
    default:
      return 1;
  }
}

/**
 * Takes the place of a frame that is too large. Otherwise the control plane would close the
 * connection, and again after every reconnect.
 */
function tooLargeNotice(frame: NodeToControlFrame): NodeToControlFrame {
  const seq = frame.seq === undefined ? {} : { seq: frame.seq };
  const limit = `${MAX_NODE_FRAME_BYTES / 1024 / 1024} MB`;
  if (frame.type === "node.rpc.result") {
    return { ...seq, type: frame.type, requestId: frame.requestId, ok: false, error: `The result is larger than ${limit}` };
  }
  const message = `[riftor-node] A frame of type ${frame.type} was left out, because it is larger than ${limit}.`;
  return "sessionId" in frame
    ? { ...seq, type: "node.session.stderr", sessionId: frame.sessionId, chunk: message }
    : { ...seq, type: "node.warning", warning: { code: "frame_too_large", message } };
}

/** How many frames were given up, because the queue was full. */
export interface DroppedNodeFrames {
  bySession: Record<string, number>;
  /** Those that don't belong to a session, such as warnings. */
  machine: number;
}

type NumberedFrame = NodeToControlFrame & { seq: number };

/**
 * Numbers the frames that must not get lost, and keeps them until the control plane has confirmed
 * them. It is bounded: critical control frames (approvals, ends of turns, RPC results) outrank the
 * others and are the last to be evicted.
 */
export class BoundedNodeFrameQueue {
  private entries: Array<{ frame: NumberedFrame; priority: number }> = [];
  private lastSeq = 0;
  private readonly droppedBySession = new Map<string, number>();
  private droppedMachine = 0;

  constructor(private readonly limit = 256) {
    if (!Number.isFinite(limit) || limit < 1) {
      throw new Error("BoundedNodeFrameQueue limit must be a positive number");
    }
  }

  /** Returns the frame with its number, or null if it isn't worth repeating. */
  push(frame: NodeToControlFrame): NumberedFrame | null {
    if (!isReplayable(frame)) return null;
    this.lastSeq += 1;
    const numbered = { ...frame, seq: this.lastSeq };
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
        this.noteDropped(frame);
        return numbered;
      }
      const [evicted] = this.entries.splice(evictIndex, 1);
      if (evicted) this.noteDropped(evicted.frame);
    }

    this.entries.push({ frame: numbered, priority });
    return numbered;
  }

  /** Forgets everything up to this number, because it has arrived. */
  confirm(seq: number): void {
    this.entries = this.entries.filter(({ frame }) => frame.seq > seq);
  }

  /** What has to be sent again after a reconnect, in the original order. */
  unconfirmed(): NumberedFrame[] {
    return this.entries.map(({ frame }) => frame);
  }

  takeDropped(): DroppedNodeFrames {
    const dropped = { bySession: Object.fromEntries(this.droppedBySession), machine: this.droppedMachine };
    this.droppedBySession.clear();
    this.droppedMachine = 0;
    return dropped;
  }

  private noteDropped(frame: NodeToControlFrame): void {
    if ("sessionId" in frame) {
      this.droppedBySession.set(frame.sessionId, (this.droppedBySession.get(frame.sessionId) ?? 0) + 1);
    } else {
      this.droppedMachine += 1;
    }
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

interface LiveSession {
  client: PiRpcClient;
  stopped?: boolean;
  /** Whether the agent is in the middle of a turn. */
  working?: boolean;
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
  const liveSessions = new Map<string, LiveSession>();
  const runId = randomUUID();
  const heartbeatMs = opts.heartbeatMs ?? 20_000;

  let ws: WebSocket | null = null;
  /** Whether the control plane has welcomed this connection. Nothing but the hello is sent before. */
  let linked = false;
  /** Whether it says what it has received. Older control planes don't. */
  let confirms = false;
  let lastHeardAt = 0;
  let stopped = false;
  let backoffMs = 1_000;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let wasConnected = false;
  let lastProblem: string | null = null;
  const connectedWaiters: Array<{ resolve: (id: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  const queue = new BoundedNodeFrameQueue(opts.maxQueuedFrames ?? 256);

  const transmit = (frame: NodeToControlFrame) => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify(frame);
    const fits = Buffer.byteLength(text) <= MAX_NODE_FRAME_BYTES;
    try {
      ws.send(fits ? text : JSON.stringify(tooLargeNotice(frame)));
    } catch {
      return; // What matters is sent again on the next connection.
    }
    if (!confirms && frame.seq !== undefined) queue.confirm(frame.seq);
  };

  /**
   * Reports something to the control plane. What matters is kept until it has arrived, because a
   * connection can be dead for a while before anyone notices.
   */
  const sendNodeFrame = (frame: NodeToControlFrame) => {
    const numbered = queue.push(frame);
    if (linked) transmit(numbered ?? frame);
  };

  /** Catches up on a new connection. `received` is the last frame that arrived on an earlier one. */
  const startSending = (received: number | undefined) => {
    confirms = received !== undefined;
    queue.confirm(received ?? 0);
    linked = true;
    for (const frame of queue.unconfirmed()) transmit(frame);

    const dropped = queue.takeDropped();
    for (const [sessionId, count] of Object.entries(dropped.bySession)) {
      sendNodeFrame({
        type: "node.session.stderr",
        sessionId,
        chunk: `[riftor-node] The connection was down for too long, so ${count} older update(s) of this session are missing.`,
      });
    }
    if (dropped.machine > 0) {
      sendNodeFrame({
        type: "node.warning",
        warning: {
          code: "frame_replay_overflow",
          message: `${dropped.machine} node frame(s) were dropped while the control plane was disconnected (replay buffer limit).`,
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
      startSending(frame.received);
      const pending = connectedWaiters.splice(0, connectedWaiters.length);
      for (const w of pending) {
        clearTimeout(w.timer);
        w.resolve(machineId);
      }
      return;
    }

    if (frame.type === "ctrl.received") {
      queue.confirm(frame.seq);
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
        const data = await entry.client.setModel(frame.provider, frame.modelId);
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true, data });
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
        const data = await entry.client.setThinkingLevel(frame.level);
        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true, data });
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
      if (frame.requestId) sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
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
      "rpc",
      "--session-dir",
      sessionDir,
      ...(spec.continueSession ? ["--continue"] : []),
      ...extArgs,
    ];
    if (spec.model) args.push("--model", spec.model);
    if (spec.thinkingLevel) args.push("--thinking", spec.thinkingLevel);

    const record = {} as LiveSession;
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
        onFrame: (f) => {
          if (f.type === "agent_start") record.working = true;
          if (f.type === "agent_end") record.working = false;
          sendNodeFrame({ type: "node.session.frame", sessionId: spec.sessionId, frame: f });
        },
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
      const { model = spec.model, thinkingLevel = spec.thinkingLevel } = await client.getSettings(12_000);
      sendNodeFrame({
        type: "node.session.started",
        requestId,
        sessionId: spec.sessionId,
        ok: true,
        ...(model ? { model } : {}),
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
        linked = false;
        lastHeardAt = Date.now();
        // An agent that has ended in the meantime still has to report that.
        const reporting = queue.unconfirmed().flatMap((frame) => ("sessionId" in frame ? [frame.sessionId] : []));
        transmit({
          type: "node.hello",
          payload: {
            ...(machineId ? { machineId } : {}),
            name: nodeName,
            capabilities,
            activeSessionIds: [...new Set([...liveSessions.keys(), ...reporting])],
            workingSessionIds: [...liveSessions].flatMap(([id, { working }]) => (working ? [id] : [])),
            nodeVersion: RIFTOR_VERSION,
            runId,
          },
        });
      };

      sock.onmessage = (ev) => {
        lastHeardAt = Date.now();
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
        if (ws === sock) {
          ws = null;
          linked = false;
        }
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
    // The system itself may take many minutes to notice that a connection is dead.
    const expectsAnswer = ws?.readyState === WebSocket.OPEN && (confirms || !linked);
    if (expectsAnswer && Date.now() - lastHeardAt > 3 * heartbeatMs) return ws?.close();
    if (linked) transmit({ type: "node.heartbeat", capabilities, activeSessionIds: [...liveSessions.keys()] });
  }, heartbeatMs);

  return {
    stop,
    getMachineId: () => machineId,
    waitConnected: (timeoutMs = 10_000) => {
      if (machineId && linked) {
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
