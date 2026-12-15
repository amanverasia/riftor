import { randomUUID } from "node:crypto";
import { ExpectedError } from "../expectedError.ts";
import { type AgentProcessOptions, startAgentProcess } from "./agentProcess.ts";

export type RpcResponseFrame = {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
};

export type RpcUiRequestFrame = {
  type: "extension_ui_request";
  id: string;
  method:
    | "select"
    | "confirm"
    | "input"
    | "editor"
    | "notify"
    | "setStatus"
    | "setWidget"
    | "setTitle"
    | "set_editor_text";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  notifyType?: "info" | "warning" | "error";
  statusKey?: string;
  statusText?: string;
  timeout?: number;
};

export interface PiRpcHandlers {
  onFrame?: (frame: Record<string, unknown>) => void;
  onUiRequest?: (req: RpcUiRequestFrame) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (code: number | null) => void;
}

export interface PiRpcSpawnOptions extends AgentProcessOptions {
  handlers?: PiRpcHandlers;
}

interface PendingReq {
  resolve: (res: RpcResponseFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_STDOUT_LINE_CHARS = 4 * 1024 * 1024;

export class PiRpcClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private pending = new Map<string, PendingReq>();
  private closed = false;
  public readonly availableCommands: Array<Record<string, unknown>> = [];

  constructor(private readonly opts: PiRpcSpawnOptions) {}

  /** True once the process exited or `stop()` was called; stdin is no longer writable. */
  get isClosed(): boolean {
    return this.closed || !this.proc;
  }

  start(): void {
    if (this.proc) return;
    const proc = startAgentProcess(this.opts);
    this.proc = proc;
    void this.readStdout(proc.stdout);
    void this.readStderr(proc.stderr);
    void proc.exited.then((code) => {
      this.closed = true;
      for (const [id, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new ExpectedError(`RPC process exited (${code}) before completing ${id}`, 502));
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
              `[stdout truncated] line exceeded ${MAX_STDOUT_LINE_CHARS} chars`,
            );
          }
          buf = "";
          droppingOversizedLine = true;
        }

        for (const rawLine of lines) {
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (!line.trim()) continue;
          if (line.length > MAX_STDOUT_LINE_CHARS) {
            if (!this.closed) {
              this.opts.handlers?.onStderr?.(
                `[stdout truncated] line exceeded ${MAX_STDOUT_LINE_CHARS} chars`,
              );
            }
            continue;
          }
          this.handleLine(line);
        }
      }
      const tail = decoder.decode();
      if (!droppingOversizedLine && buf + tail) {
        const line = (buf + tail).replace(/\r$/, "");
        if (line.trim()) {
          if (line.length > MAX_STDOUT_LINE_CHARS) {
            if (!this.closed) {
              this.opts.handlers?.onStderr?.(
                `[stdout truncated] line exceeded ${MAX_STDOUT_LINE_CHARS} chars`,
              );
            }
          } else {
            this.handleLine(line);
          }
        }
      }
    } catch (err) {
      if (!this.closed) {
        this.opts.handlers?.onStderr?.(String(err));
      }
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
      // ignore stream close
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.opts.handlers?.onStderr?.(`[non-json stdout] ${line}`);
      return;
    }

    const frameType = parsed.type;
    if (frameType === "response" && typeof parsed.id === "string") {
      const pending = this.pending.get(parsed.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(parsed.id);
        pending.resolve(parsed as unknown as RpcResponseFrame);
        return;
      }
    }

    if (frameType === "available_commands_update" && Array.isArray(parsed.commands)) {
      this.availableCommands.splice(0, this.availableCommands.length, ...(parsed.commands as Array<Record<string, unknown>>));
    }

    if (frameType === "extension_ui_request") {
      this.opts.handlers?.onUiRequest?.(parsed as unknown as RpcUiRequestFrame);
      return;
    }

    this.opts.handlers?.onFrame?.(parsed);
  }

  sendRaw(payload: Record<string, unknown>): void {
    if (this.closed || !this.proc?.stdin || typeof this.proc.stdin === "number") {
      throw new ExpectedError("RPC process stdin is not writable", 502);
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(
    command: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<RpcResponseFrame> {
    const id = typeof command.id === "string" ? command.id : `rpc_${randomUUID().slice(0, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ExpectedError(`RPC request ${String(command.type)} timed out after ${timeoutMs}ms`, 502));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ ...command, id });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getState(timeoutMs = 10_000): Promise<Record<string, unknown> | undefined> {
    const res = await this.request({ type: "get_state" }, timeoutMs);
    if (!res.success) throw new ExpectedError(res.error || "get_state failed", 502);
    return res.data;
  }

  async getAvailableModels(timeoutMs = 10_000): Promise<Array<Record<string, unknown>>> {
    const res = await this.request({ type: "get_available_models" }, timeoutMs);
    if (!res.success) return [];
    const models = res.data?.models;
    return Array.isArray(models) ? (models as Array<Record<string, unknown>>) : [];
  }

  async prompt(message: string): Promise<void> {
    const res = await this.request({ type: "prompt", message }, 30_000);
    if (!res.success) throw new ExpectedError(res.error || "prompt failed", 502);
  }

  async steer(message: string): Promise<void> {
    const res = await this.request({ type: "steer", message }, 15_000);
    if (!res.success) throw new ExpectedError(res.error || "steer failed", 502);
  }

  async abort(): Promise<void> {
    const res = await this.request({ type: "abort" }, 10_000);
    if (!res.success) throw new ExpectedError(res.error || "abort failed", 502);
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    const res = await this.request({ type: "set_model", provider, modelId }, 10_000);
    if (!res.success) throw new ExpectedError(res.error || "set_model failed", 502);
  }

  async setThinkingLevel(level: string): Promise<void> {
    const res = await this.request({ type: "set_thinking_level", level }, 10_000);
    if (!res.success) throw new ExpectedError(res.error || "set_thinking_level failed", 502);
  }

  respondUiConfirm(id: string, confirmed: boolean): void {
    this.sendRaw({ type: "extension_ui_response", id, confirmed });
  }

  respondUiValue(id: string, value: string): void {
    this.sendRaw({ type: "extension_ui_response", id, value });
  }

  respondUiCancel(id: string): void {
    this.sendRaw({ type: "extension_ui_response", id, cancelled: true });
  }

  stop(): void {
    this.closed = true;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new ExpectedError(`RPC client stopped before completing ${id}`, 502));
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
      // ignore if already exited
    }
    this.proc = null;
  }
}
