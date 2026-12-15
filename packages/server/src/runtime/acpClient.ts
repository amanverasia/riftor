import { RIFTOR_VERSION } from "../version.ts";

export interface AcpServerRequest {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
}

export interface AcpHandlers {
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Agent-initiated JSON-RPC requests (permission prompts, fs/terminal calls). */
  onRequest?: (req: AcpServerRequest) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (code: number | null) => void;
}

export interface AcpSpawnOptions {
  command: string;
  args: string[];
  cwd?: string | undefined;
  env?: Record<string, string | undefined>;
  handlers?: AcpHandlers;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Lightweight JSON-RPC 2.0 stdio adapter for generic ACP agents (`omp --mode acp`, etc.).
 *
 * Handles both directions of the protocol: client→agent requests, and
 * agent→client requests (e.g. `session/request_permission`) which must be
 * answered via `respond`/`respondError` or the agent waits forever.
 */
const MAX_STDOUT_LINE_CHARS = 4 * 1024 * 1024;

export class AcpClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private closed = false;
  public sessionId: string | null = null;

  constructor(private readonly opts: AcpSpawnOptions) {}

  /** True once the process exited or `stop()` was called; stdin is no longer writable. */
  get isClosed(): boolean {
    return this.closed || !this.proc;
  }

  start(): void {
    if (this.proc) return;
    const proc = Bun.spawn([this.opts.command, ...this.opts.args], {
      ...(this.opts.cwd ? { cwd: this.opts.cwd } : {}),
      env: this.opts.env ?? process.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    void this.readStdout(proc.stdout);
    void this.readStderr(proc.stderr);
    void proc.exited.then((code) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error(`ACP process exited with code ${code}`));
      }
      this.pending.clear();
      this.opts.handlers?.onExit?.(code);
    });
  }

  private async readStdout(stream: ReadableStream<Uint8Array> | number | undefined): Promise<void> {
    if (!stream || typeof stream === "number") return;
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let droppingOversizedLine = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        if (droppingOversizedLine) {
          const nlIdx = buf.indexOf("\n");
          if (nlIdx === -1) {
            buf = "";
            continue;
          }
          buf = buf.slice(nlIdx + 1);
          droppingOversizedLine = false;
        }

        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        if (buf.length > MAX_STDOUT_LINE_CHARS) {
          if (!this.closed) {
            this.opts.handlers?.onStderr?.(
              `[acp stdout truncated] line exceeded ${MAX_STDOUT_LINE_CHARS} chars`,
            );
          }
          buf = "";
          droppingOversizedLine = true;
        }

        for (const raw of lines) {
          const line = raw.replace(/\r$/, "").trim();
          if (!line) continue;
          if (line.length > MAX_STDOUT_LINE_CHARS) {
            if (!this.closed) {
              this.opts.handlers?.onStderr?.(
                `[acp stdout truncated] line exceeded ${MAX_STDOUT_LINE_CHARS} chars`,
              );
            }
            continue;
          }
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            if (!this.closed) {
              this.opts.handlers?.onStderr?.(`[acp non-json] ${line}`);
            }
            continue;
          }
          try {
            this.handleMessage(msg);
          } catch (err) {
            if (!this.closed) {
              this.opts.handlers?.onStderr?.(`[acp handler error] ${String(err)}`);
            }
          }
        }
      }
      const tail = decoder.decode();
      if (!droppingOversizedLine && buf + tail) {
        const line = (buf + tail).replace(/\r$/, "").trim();
        if (line) {
          if (line.length > MAX_STDOUT_LINE_CHARS) {
            if (!this.closed) {
              this.opts.handlers?.onStderr?.(
                `[acp stdout truncated] line exceeded ${MAX_STDOUT_LINE_CHARS} chars`,
              );
            }
          } else {
            try {
              const msg = JSON.parse(line) as Record<string, unknown>;
              this.handleMessage(msg);
            } catch {
              if (!this.closed) {
                this.opts.handlers?.onStderr?.(`[acp non-json] ${line}`);
              }
            }
          }
        }
      }
    } catch (err) {
      if (!this.closed) {
        this.opts.handlers?.onStderr?.(String(err));
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    // Response to a request we sent.
    if (hasId && (msg.result !== undefined || msg.error !== undefined)) {
      const p = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
      if (p) {
        if (p.timer) clearTimeout(p.timer);
        this.pending.delete(msg.id as number);
        if (msg.error) {
          p.reject(new Error(JSON.stringify(msg.error)));
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (typeof msg.method !== "string") return;
    const params = (msg.params as Record<string, unknown>) ?? {};
    if (hasId) {
      // Agent-initiated request: it expects a response with the same id.
      this.opts.handlers?.onRequest?.({ id: msg.id as string | number, method: msg.method, params });
    } else {
      this.opts.handlers?.onNotification?.(msg.method, params);
    }
  }

  private async readStderr(stream: ReadableStream<Uint8Array> | number | undefined): Promise<void> {
    if (!stream || typeof stream === "number") return;
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text.trim()) this.opts.handlers?.onStderr?.(text);
      }
    } catch {
      // ignore
    }
  }

  private sendRequest<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): { id: number; done: Promise<T> } {
    const stdin = this.proc?.stdin;
    if (this.closed || !stdin || typeof stdin === "number") {
      throw new Error("ACP stdin is closed");
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<T>((resolve, reject) => {
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP ${method} timed out`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
    });
    return { id, done };
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    return this.sendRequest<T>(method, params, timeoutMs).done;
  }

  async initialize(cwd: string): Promise<void> {
    await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "riftor", version: RIFTOR_VERSION },
      capabilities: {},
    });
    const created = await this.request<{ sessionId?: string }>("session/new", {
      cwd,
      mcpServers: [],
    });
    if (created?.sessionId) {
      this.sessionId = created.sessionId;
    }
  }

  /**
   * Dispatches a prompt turn and returns immediately with the turn's
   * completion promise. `session/prompt` only resolves when the agent finishes
   * the turn, so callers that need dispatch semantics (like pi's RPC prompt)
   * should not await `done` inline.
   */
  startPrompt(text: string): { id: number; done: Promise<unknown> } {
    if (!this.sessionId) throw new Error("ACP session not initialized");
    // No timeout: a turn can legitimately run for a long time (or wait on an
    // approval); it is bounded by `cancel()` or process exit instead.
    return this.sendRequest(
      "session/prompt",
      {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      },
      0,
    );
  }

  async prompt(text: string): Promise<unknown> {
    return await this.startPrompt(text).done;
  }

  /** Cancels the in-flight turn (`session/cancel` notification per ACP). */
  cancel(): boolean {
    if (!this.sessionId) return false;
    return this.writeMessage({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId },
    });
  }

  /** Answers an agent-initiated request. Returns false when stdin is gone. */
  respond(id: string | number, result: unknown): boolean {
    return this.writeMessage({ jsonrpc: "2.0", id, result });
  }

  /** Answers an agent-initiated request with a JSON-RPC error. */
  respondError(id: string | number, code: number, message: string): boolean {
    return this.writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
  }

  /**
   * Answers `session/request_permission`. Passing `null` selects the ACP
   * "cancelled" outcome (used when the operator denies or the session aborts).
   */
  respondPermission(id: string | number, optionId: string | null): boolean {
    return optionId
      ? this.respond(id, { outcome: { outcome: "selected", optionId } })
      : this.respond(id, { outcome: { outcome: "cancelled" } });
  }

  private writeMessage(payload: Record<string, unknown>): boolean {
    const stdin = this.proc?.stdin;
    if (this.closed || !stdin || typeof stdin === "number") return false;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  stop(): void {
    this.closed = true;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("ACP client stopped"));
    }
    this.pending.clear();
    const stdin = this.proc?.stdin;
    if (stdin && typeof stdin !== "number" && "end" in stdin && typeof stdin.end === "function") {
      try {
        stdin.end();
      } catch {
        // ignore if already closed
      }
    }
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    this.proc = null;
  }
}
