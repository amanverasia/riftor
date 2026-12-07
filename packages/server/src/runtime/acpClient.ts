export interface AcpHandlers {
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (code: number | null) => void;
}

export interface AcpSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  handlers?: AcpHandlers;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight JSON-RPC 2.0 stdio adapter for generic ACP agents (`omp --mode acp`, etc.).
 */
export class AcpClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private closed = false;
  public sessionId: string | null = null;

  constructor(private readonly opts: AcpSpawnOptions) {}

  start(): void {
    if (this.proc) return;
    const proc = Bun.spawn([this.opts.command, ...this.opts.args], {
      cwd: this.opts.cwd,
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
        clearTimeout(p.timer);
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
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.replace(/\r$/, "").trim();
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
              const p = this.pending.get(msg.id);
              if (p) {
                clearTimeout(p.timer);
                this.pending.delete(msg.id);
                if (msg.error) {
                  p.reject(new Error(JSON.stringify(msg.error)));
                } else {
                  p.resolve(msg.result);
                }
              }
            } else if (typeof msg.method === "string") {
              this.opts.handlers?.onNotification?.(msg.method, (msg.params as Record<string, unknown>) ?? {});
            }
          } catch {
            this.opts.handlers?.onStderr?.(`[acp non-json] ${line}`);
          }
        }
      }
    } catch (err) {
      this.opts.handlers?.onStderr?.(String(err));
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

  request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const stdin = this.proc?.stdin;
    if (this.closed || !stdin || typeof stdin === "number") {
      return Promise.reject(new Error("ACP stdin is closed"));
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async initialize(cwd: string): Promise<void> {
    await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "riftor", version: "1.1.0" },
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

  async prompt(text: string): Promise<unknown> {
    if (!this.sessionId) throw new Error("ACP session not initialized");
    return await this.request(
      "session/prompt",
      {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      },
      120_000,
    );
  }

  stop(): void {
    this.closed = true;
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    this.proc = null;
  }
}
