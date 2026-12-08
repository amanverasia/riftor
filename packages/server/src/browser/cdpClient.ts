export type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

export interface CdpClientOptions {
  timeoutMs?: number;
  WebSocketCtor?: typeof WebSocket;
}

interface PendingCommand {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function decodeWsData(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return String(data ?? "");
}

/**
 * Lightweight zero-dependency Chrome DevTools Protocol client over Bun's built-in WebSocket.
 * Supports flat target session multiplexing (`Target.attachToTarget({ flatten: true })`),
 * request ID correlation with timeouts, and scoped event listeners.
 */
export class CdpClient {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly globalListeners = new Map<string, Set<CdpEventListener>>();
  private readonly sessionListeners = new Map<string, Map<string, Set<CdpEventListener>>>();
  private readonly closeListeners = new Set<() => void>();

  private constructor(
    private readonly ws: WebSocket,
    private readonly defaultTimeoutMs: number,
  ) {
    this.ws.onmessage = (ev) => {
      this.handleRawMessage(decodeWsData(ev.data));
    };
    this.ws.onclose = () => {
      this.handleClosed();
    };
    this.ws.onerror = () => {
      this.handleClosed();
    };
  }

  static connect(wsUrl: string, opts: CdpClientOptions = {}): Promise<CdpClient> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const WsCtor = opts.WebSocketCtor ?? WebSocket;

    return new Promise<CdpClient>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WsCtor(wsUrl);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`CDP WebSocket connect timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(message));
      };

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new CdpClient(ws, timeoutMs));
      };

      ws.onerror = () => fail(`CDP WebSocket connection failed (${wsUrl})`);
      ws.onclose = () => fail(`CDP WebSocket closed before opening (${wsUrl})`);
    });
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.isOpen()) {
      return Promise.reject(new Error(`CDP connection closed before sending ${method}`));
    }

    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timeout after ${effectiveTimeout}ms: ${method}`));
      }, effectiveTimeout);

      this.pending.set(id, {
        method,
        resolve: resolve as (value: Record<string, unknown>) => void,
        reject,
        timer,
      });

      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) payload.params = params;
      if (sessionId) payload.sessionId = sessionId;

      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(method: string, listener: CdpEventListener): () => void {
    let set = this.globalListeners.get(method);
    if (!set) {
      set = new Set();
      this.globalListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.globalListeners.delete(method);
      }
    };
  }

  onSession(sessionId: string, method: string, listener: CdpEventListener): () => void {
    let byMethod = this.sessionListeners.get(sessionId);
    if (!byMethod) {
      byMethod = new Map();
      this.sessionListeners.set(sessionId, byMethod);
    }
    let set = byMethod.get(method);
    if (!set) {
      set = new Set();
      byMethod.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        byMethod?.delete(method);
      }
      if (byMethod && byMethod.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  removeSessionListeners(sessionId: string): void {
    this.sessionListeners.delete(sessionId);
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      try {
        listener();
      } catch {
        // ignore
      }
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.handleClosed();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }

  private handleRawMessage(raw: string): void {
    if (!raw) return;
    let msg: CdpMessage;
    try {
      msg = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const detail = msg.error.message || JSON.stringify(msg.error);
        pending.reject(new Error(`CDP ${pending.method} failed: ${detail}`));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const params = msg.params ?? {};
      const globalSet = this.globalListeners.get(msg.method);
      if (globalSet) {
        for (const fn of [...globalSet]) {
          try {
            fn(params, msg.sessionId);
          } catch {
            // isolate event listener errors
          }
        }
      }
      if (msg.sessionId) {
        const sessionSet = this.sessionListeners.get(msg.sessionId)?.get(msg.method);
        if (sessionSet) {
          for (const fn of [...sessionSet]) {
            try {
              fn(params, msg.sessionId);
            } catch {
              // isolate event listener errors
            }
          }
        }
      }
    }
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;

    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(`CDP connection closed during ${pending.method}`));
    }

    this.globalListeners.clear();
    this.sessionListeners.clear();

    for (const fn of [...this.closeListeners]) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear();
  }
}
