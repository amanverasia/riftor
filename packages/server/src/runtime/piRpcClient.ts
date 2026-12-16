import { randomUUID } from "node:crypto";
import { isStorageError } from "../db/util.ts";
import { ExpectedError } from "../expectedError.ts";
import { logUnexpectedError } from "../unexpectedErrors.ts";
import { readAgentLines } from "./agentLines.ts";
import { MAX_TOOL_OUTPUT_CHARS, extractToolOutputText } from "./agentMessages.ts";
import { type AgentProcess, type AgentProcessOptions, startAgentProcess, stopAgentProcess, watchAgentProcess } from "./agentProcess.ts";

export interface AgentSettings {
  /** `provider/id` */
  model?: string;
  thinkingLevel?: string;
}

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
  /** The message says why, as far as the agent did. */
  onExit?: (code: number, message: string) => void;
}

export interface PiRpcSpawnOptions extends AgentProcessOptions {
  handlers?: PiRpcHandlers;
}

interface PendingReq {
  resolve: (res: RpcResponseFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** How long to wait for `pi` to say that it has settled, or to show that it goes on. */
const SETTLE_TIMEOUT_MS = 2_000;

/** The events that Riftor uses. Agents send many more, and some of those repeat whole messages. */
const USED_EVENTS: unknown[] = [
  "agent_start",
  "agent_end",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
  "auto_retry_start",
  "compaction_start",
  "auto_compaction_start",
];

/** How often to try again to save events, and how many of them to keep at most. */
const SAVE_RETRY_MS = 2_000;
const MAX_UNSAVED_EVENTS = 1_000;

/** Large events that aren't used. It isn't worth parsing them to find out. */
const UNUSED_EVENT =
  /^\{"type":"(?:message_start|turn_start|turn_end|tool_execution_update|entry_appended|message_end","message":\{"role":"(?:user|system|toolResult))"/;

/** What Riftor uses of an event. The rest can be megabytes, and a remote node would have to send it. */
function essentials(event: Record<string, unknown>): Record<string, unknown> | null {
  if (!USED_EVENTS.includes(event.type)) return null;
  if (event.type === "message_update") {
    const { type, delta } = (event.assistantMessageEvent ?? {}) as Record<string, unknown>;
    const isShown = type === "text_delta" || type === "thinking_delta";
    return isShown ? { type: event.type, assistantMessageEvent: { type, delta } } : null;
  }
  if (event.type === "tool_execution_end") {
    return { ...event, result: extractToolOutputText(event.result).slice(0, MAX_TOOL_OUTPUT_CHARS) };
  }
  return event;
}

export class PiRpcClient {
  private proc: AgentProcess | null = null;
  private pending = new Map<string, PendingReq>();
  private closed = false;
  /** Whether `pi` has ended a run, but may still go on by itself. */
  private awaitsSettled = false;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Events that couldn't be saved yet, for example because the disk is full. */
  private readonly unsaved: Array<Record<string, unknown>> = [];
  private retryTimer: ReturnType<typeof setInterval> | undefined;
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
    void proc.exited.then(() => {
      this.closed = true;
      clearTimeout(this.settleTimer);
    });
    void watchAgentProcess(proc, this.opts.handlers?.onStderr).then(({ code, message }) => {
      for (const req of this.pending.values()) {
        clearTimeout(req.timer);
        req.reject(new ExpectedError(message, 502));
      }
      this.pending.clear();
      this.deliverUnsaved();
      clearInterval(this.retryTimer);
      this.opts.handlers?.onExit?.(code, message);
    });
  }

  private async readStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const report = (problem: string) => {
      if (!this.closed) this.opts.handlers?.onStderr?.(problem);
    };
    try {
      await readAgentLines(stream, (line, isComplete) => {
        try {
          if (isComplete) this.handleLine(line);
          else if (line.startsWith(`{"type":"agent_end"`)) this.handleRunEnd({ willRetry: false });
          else if (!UNUSED_EVENT.test(line)) report("[stdout truncated] An update from the agent was too large and is missing");
        } catch (err) {
          // The agent must not get stuck because nobody reads what it says anymore.
          logUnexpectedError("an event of an agent", err);
          report(`[handler error] ${String(err)}`);
        }
      });
    } catch (err) {
      report(String(err));
    }
  }

  private handleLine(line: string): void {
    if (UNUSED_EVENT.test(line)) return;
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

    if (frameType === "ready") {
      // Only omp says this, and it can leave out what isn't used. Older versions refuse.
      void this.request({ type: "set_event_filter", events: USED_EVENTS, messageUpdates: "delta" }).catch(() => {});
      return;
    }

    if (frameType === "available_commands_update" && Array.isArray(parsed.commands)) {
      this.availableCommands.splice(0, this.availableCommands.length, ...(parsed.commands as Array<Record<string, unknown>>));
      return;
    }

    if (frameType === "extension_ui_request") {
      this.opts.handlers?.onUiRequest?.(parsed as unknown as RpcUiRequestFrame);
      return;
    }

    if (frameType === "agent_end") {
      this.handleRunEnd(parsed);
      return;
    }
    if (this.awaitsSettled) this.trackContinuation(parsed);

    const event = essentials(parsed);
    if (event) this.deliver(event);
  }

  /**
   * The agent has stopped, but it may go on by itself: after an error of the provider, for example,
   * or once it has summarized a conversation that got too long. Only the last end is passed on.
   */
  private handleRunEnd({ yielded, isTerminal, willRetry }: Record<string, unknown>): void {
    // omp says whether it's done, and reports another end if it isn't.
    if (willRetry === undefined) {
      if ((yielded ?? isTerminal) !== false) this.endTurn();
      return;
    }
    this.awaitsSettled = true;
    if (!willRetry) this.expectSettled();
  }

  /** Follows what `pi` does between the end of a run and the moment when it has settled. */
  private trackContinuation({ type, success, willRetry }: Record<string, unknown>): void {
    switch (type) {
      case "agent_settled":
        this.endTurn();
        break;
      case "agent_start":
        this.awaitsSettled = false;
        clearTimeout(this.settleTimer);
        break;
      case "auto_retry_start":
      case "compaction_start":
      case "auto_compaction_start":
        clearTimeout(this.settleTimer);
        break;
      case "auto_retry_end":
        if (success === false) this.expectSettled();
        break;
      case "compaction_end":
      case "auto_compaction_end":
        if (!willRetry) this.expectSettled();
    }
  }

  /** Versions of `pi` before 0.80.4 don't say that they have settled. */
  private expectSettled(): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.endTurn(), SETTLE_TIMEOUT_MS);
  }

  private endTurn(): void {
    clearTimeout(this.settleTimer);
    this.awaitsSettled = false;
    this.deliver({ type: "agent_end" });
  }

  /** Passes an event on. If it can't be saved at the moment, it waits together with all that follow. */
  private deliver(event: Record<string, unknown>): void {
    if (this.unsaved.length === 0) {
      try {
        this.opts.handlers?.onFrame?.(event);
        return;
      } catch (error) {
        if (!isStorageError(error)) throw error;
        logUnexpectedError("an event of an agent", error);
        this.retryTimer = setInterval(() => this.deliverUnsaved(), SAVE_RETRY_MS);
      }
    }
    // The complete message follows anyway.
    if (event.type !== "message_update") this.unsaved.push(event);
    if (this.unsaved.length > MAX_UNSAVED_EVENTS) this.unsaved.shift();
  }

  private deliverUnsaved(): void {
    while (this.unsaved.length > 0) {
      try {
        this.opts.handlers?.onFrame?.(this.unsaved[0]!);
      } catch (error) {
        if (isStorageError(error)) return;
        logUnexpectedError("an event of an agent", error);
      }
      this.unsaved.shift();
    }
    clearInterval(this.retryTimer);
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

  /** The agent can adjust what it was asked for, for example to what a model supports. */
  async getSettings(timeoutMs?: number): Promise<AgentSettings> {
    const state = await this.getState(timeoutMs);
    const model = state?.model as { provider?: unknown; id?: unknown } | undefined;
    const thinkingLevel = state?.configuredThinkingLevel ?? state?.thinkingLevel;
    return {
      ...(typeof model?.provider === "string" && typeof model.id === "string" ? { model: `${model.provider}/${model.id}` } : {}),
      ...(typeof thinkingLevel === "string" ? { thinkingLevel } : {}),
    };
  }

  /** Starts a turn, or waits for the end of the current one to do so. */
  async prompt(message: string): Promise<void> {
    const res = await this.request({ type: "prompt", message, streamingBehavior: "followUp" }, 30_000);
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

  async setModel(provider: string, modelId: string): Promise<AgentSettings> {
    const res = await this.request({ type: "set_model", provider, modelId }, 10_000);
    if (!res.success) throw new ExpectedError(res.error || "set_model failed", 502);
    return await this.getSettings();
  }

  async setThinkingLevel(level: string): Promise<AgentSettings> {
    const res = await this.request({ type: "set_thinking_level", level }, 10_000);
    if (!res.success) throw new ExpectedError(res.error || "set_thinking_level failed", 502);
    return await this.getSettings();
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
    clearTimeout(this.settleTimer);
    clearInterval(this.retryTimer);
    this.unsaved.length = 0;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new ExpectedError(`RPC client stopped before completing ${id}`, 502));
    }
    this.pending.clear();
    if (this.proc) stopAgentProcess(this.proc, this.opts.env?.RIFTOR_SESSION_ID);
    this.proc = null;
  }
}
