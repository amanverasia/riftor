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
import { PiRpcClient } from "./piRpcClient.ts";
import { probeLocalMachine } from "./sshTransport.ts";

export interface NodeDaemonOptions {
  controlPlaneUrl: string;
  token: string;
  name?: string;
  workdir?: string;
  machineId?: string;
  heartbeatMs?: number;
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

function toHttpAndWsUrls(rawUrl: string): { httpUrl: string; wsBase: string } {
  const clean = rawUrl.trim().replace(/\/+$/, "");
  const httpUrl = clean.startsWith("ws://")
    ? `http://${clean.slice(5)}`
    : clean.startsWith("wss://")
      ? `https://${clean.slice(6)}`
      : clean.startsWith("http://") || clean.startsWith("https://")
        ? clean
        : `http://${clean}`;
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
  const wsUrl = `${wsBase}/ws/node?token=${encodeURIComponent(opts.token)}`;

  let capabilities: MachineCapabilities = await probeLocalMachine();
  const liveSessions = new Map<string, { client: PiRpcClient; stopped?: boolean }>();
  let liveBrowser: { streamId: string; proc: ReturnType<typeof Bun.spawn> } | null = null;

  let ws: WebSocket | null = null;
  let stopped = false;
  let backoffMs = 1_000;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const connectedWaiters: Array<{ resolve: (id: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  const sendNodeFrame = (frame: NodeToControlFrame) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  };

  const handleControlFrame = async (frame: ControlToNodeFrame) => {
    if (frame.type === "ctrl.welcome") {
      machineId = frame.machineId;
      nodeName = frame.machineName || nodeName;
      writeFileSync(statePath, JSON.stringify({ machineId, name: nodeName }, null, 2), { mode: 0o600 });
      if (frame.extensionBundleSource) {
        writeFileSync(extPath, frame.extensionBundleSource, "utf8");
      }
      backoffMs = 1_000;
      const pending = connectedWaiters.splice(0, connectedWaiters.length);
      for (const w of pending) {
        clearTimeout(w.timer);
        w.resolve(machineId);
      }
      return;
    }

    if (frame.type === "ctrl.browser.start") {
      try {
        if (liveBrowser) {
          liveBrowser.proc.kill();
          liveBrowser = null;
        }
        const browserRuntimeDir = process.env.RIFTOR_BROWSER_DIR || join(homedir(), ".riftor", "browser-runtime");
        mkdirSync(browserRuntimeDir, { recursive: true });
        // The streamer imports camoufox/playwright-core, so it must live beside the
        // runtime's node_modules rather than in the Riftor checkout.
        const sourcePath = join(import.meta.dir, "..", "browser", "liveStreamer.ts");
        const scriptPath = join(browserRuntimeDir, "live-streamer.ts");
        writeFileSync(scriptPath, readFileSync(sourcePath, "utf8"));

        const proc = Bun.spawn(
          ["bun", scriptPath, frame.url, frame.engine ?? "camoufox", String(frame.width ?? 1366), String(frame.height ?? 768)],
          {
            cwd: browserRuntimeDir,
            env: { ...process.env, RIFTOR_BROWSER_DIR: browserRuntimeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        liveBrowser = { streamId: frame.streamId, proc };
        sendNodeFrame({ type: "node.browser.status", streamId: frame.streamId, running: true, url: frame.url });

        void (async () => {
          const decoder = new TextDecoder();
          let buffer = "";
          for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true });
            let idx = buffer.indexOf("\n");
            while (idx >= 0) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (line) {
                try {
                  const parsed = JSON.parse(line) as {
                    ts?: number;
                    mime?: string;
                    data?: string;
                    status?: string;
                    detail?: string;
                    url?: string;
                  };
                  if (parsed.status === "error") {
                    sendNodeFrame({ type: "node.browser.status", streamId: frame.streamId, running: true, error: parsed.detail });
                  } else if (parsed.ts && parsed.data) {
                    sendNodeFrame({
                      type: "node.browser.frame",
                      streamId: frame.streamId,
                      ts: parsed.ts,
                      mime: "image/jpeg",
                      data: parsed.data,
                    });
                  }
                } catch {
                  // ignore non-JSON output
                }
              }
              idx = buffer.indexOf("\n");
            }
          }
        })();

        void proc.exited.then((code) => {
          if (liveBrowser?.streamId === frame.streamId) liveBrowser = null;
          sendNodeFrame({ type: "node.browser.status", streamId: frame.streamId, running: false, error: code === 0 ? undefined : `streamer exited ${code}` });
        });

        sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
      } catch (error) {
        sendNodeFrame({
          type: "node.rpc.result",
          requestId: frame.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (frame.type === "ctrl.browser.stop") {
      if (liveBrowser && liveBrowser.streamId === frame.streamId) {
        liveBrowser.proc.kill();
        liveBrowser = null;
      }
      sendNodeFrame({ type: "node.browser.status", streamId: frame.streamId, running: false });
      sendNodeFrame({ type: "node.rpc.result", requestId: frame.requestId, ok: true });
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
            models.push({
              provider: m.provider,
              id: m.id,
              name: typeof m.name === "string" ? m.name : undefined,
              reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
            });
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

    if (frame.type === "ctrl.session.ui_response") {
      const entry = liveSessions.get(frame.sessionId);
      if (!entry) return;
      if (frame.cancelled) {
        entry.client.respondUiCancel(frame.rpcRequestId);
      } else if (frame.value !== undefined) {
        entry.client.respondUiValue(frame.rpcRequestId, frame.value);
      } else {
        entry.client.respondUiConfirm(frame.rpcRequestId, Boolean(frame.confirmed));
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
        ...process.env,
        ...spec.env,
        // The remote host owns these regardless of what the control plane sent.
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        RIFTOR_API_URL: httpUrl,
        RIFTOR_BROWSER_DIR: spec.env?.RIFTOR_BROWSER_DIR ?? join(homedir(), ".riftor", "browser-runtime"),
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
        onExit: (code) => {
          if (record.stopped) return;
          liveSessions.delete(spec.sessionId);
          sendNodeFrame({ type: "node.session.exit", sessionId: spec.sessionId, code });
        },
      },
    });
    record.client = client;
    liveSessions.set(spec.sessionId, record);
    client.start();

    try {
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
        model: modelName,
        thinkingLevel,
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
      const sock = new WebSocket(wsUrl);
      ws = sock;

      sock.onopen = () => {
        if (ws !== sock) return;
        sendNodeFrame({
          type: "node.hello",
          payload: {
            machineId: machineId ?? undefined,
            name: nodeName,
            capabilities,
            activeSessionIds: [...liveSessions.keys()],
            nodeVersion: "1.2.0",
          },
        });
      };

      sock.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as ControlToNodeFrame;
          void handleControlFrame(frame);
        } catch {
          // ignore malformed control frame
        }
      };

      sock.onclose = (ev) => {
        if (ws === sock) ws = null;
        if (stopped) return;
        if (ev.code === 4003) {
          // Revoked token — stop reconnecting and fail waiters
          stopped = true;
          const pending = connectedWaiters.splice(0, connectedWaiters.length);
          for (const w of pending) {
            clearTimeout(w.timer);
            w.reject(new Error("Node join token was revoked"));
          }
          return;
        }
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
    stop: () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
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
    },
    getMachineId: () => machineId,
    waitConnected: (timeoutMs = 10_000) => {
      if (machineId && ws?.readyState === WebSocket.OPEN) {
        return Promise.resolve(machineId);
      }
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = connectedWaiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) connectedWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for node connection after ${timeoutMs}ms`));
        }, timeoutMs);
        connectedWaiters.push({ resolve, reject, timer });
      });
    },
  };
}
