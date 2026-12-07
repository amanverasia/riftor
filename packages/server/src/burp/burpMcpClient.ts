/**
 * Client for a Burp Suite MCP server (PortSwigger's "Burp MCP Server" extension).
 *
 * Burp exposes MCP over either Streamable HTTP (`POST /mcp` or `/`) or the older
 * HTTP+SSE transport (`GET /sse`, then `POST /message?sessionId=...`). Riftor
 * agents should not care which one is running, so this client probes for
 * Streamable HTTP first and falls back to SSE.
 *
 * The same client works against a local Burp, or a Burp running on a remote
 * worker reached through an SSH tunnel.
 */
export interface BurpMcpConfig {
  url: string;
  token?: string;
}

export interface BurpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface BurpMcpStatus {
  configured: boolean;
  reachable: boolean;
  transport: "streamable-http" | "sse" | "unknown";
  toolCount: number;
  detail?: string;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PROTOCOL_VERSION = "2024-11-05";

export class BurpMcpClient {
  private config: BurpMcpConfig;
  private sessionId: string | null = null;
  private transport: "streamable-http" | "sse" | "unknown" = "unknown";
  private nextId = 1;
  private sseEndpoint: string | null = null;
  private sseAbort: AbortController | null = null;
  private ssePending = new Map<number, (msg: JsonRpcResponse) => void>();
  private initialized = false;

  constructor(config: BurpMcpConfig) {
    this.config = { url: config.url.replace(/\/+$/, ""), token: config.token };
  }

  setConfig(config: BurpMcpConfig): void {
    this.config = { url: config.url.replace(/\/+$/, ""), token: config.token };
    this.sessionId = null;
    this.transport = "unknown";
    this.initialized = false;
    this.sseEndpoint = null;
    this.sseAbort?.abort();
    this.sseAbort = null;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.config.token) headers.Authorization = `Bearer ${this.config.token}`;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    return headers;
  }

  /** Streamable HTTP: one POST per JSON-RPC message, response comes back as JSON or SSE. */
  private async postStreamable(body: unknown, timeoutMs = 15_000): Promise<JsonRpcResponse> {
    const res = await fetch(`${this.config.url}/mcp`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const session = res.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await res.text();
      const parsed = parseSseMessages(text).find((m) => "result" in m || "error" in m);
      if (!parsed) throw new Error("Empty MCP SSE response");
      return parsed as JsonRpcResponse;
    }
    const json = (await res.json()) as JsonRpcResponse;
    return json;
  }

  /** HTTP+SSE transport: the event stream carries responses; POSTs only carry requests. */
  private async ensureSse(): Promise<void> {
    if (this.sseEndpoint) return;
    const controller = new AbortController();
    this.sseAbort = controller;
    const res = await fetch(`${this.config.url}/sse`, {
      headers: this.tokenHeaders(),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`Burp SSE HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const endpointReady = Promise.withResolvers<string>();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf("\n\n");
          while (idx >= 0) {
            const chunk = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const event = /^event:\s*(.+)$/m.exec(chunk)?.[1]?.trim();
            const data = chunk
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("\n");
            if (event === "endpoint" && data) {
              this.sseEndpoint = data.startsWith("http") ? data : `${this.config.url}${data}`;
              endpointReady.resolve(this.sseEndpoint);
            } else if (data) {
              try {
                const msg = JSON.parse(data) as JsonRpcResponse;
                if (typeof msg.id === "number") this.ssePending.get(msg.id)?.(msg);
              } catch {
                // ignore non-JSON keepalives
              }
            }
            idx = buffer.indexOf("\n\n");
          }
        }
      } catch {
        // stream closed
      }
    })();
    this.sseEndpoint = await endpointReady.promise;
  }

  private tokenHeaders(): Record<string, string> {
    return this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {};
  }

  private async rpc(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const id = this.nextId++;
    const body = { jsonrpc: "2.0", id, method, params };

    if (this.transport === "streamable-http") {
      const msg = await this.postStreamable(body, timeoutMs);
      if (msg.error) throw new Error(`Burp MCP ${method}: ${msg.error.message}`);
      return msg.result;
    }

    if (this.transport === "sse") {
      await this.ensureSse();
      const target = this.sseEndpoint!;
      const waiter = Promise.withResolvers<JsonRpcResponse>();
      this.ssePending.set(id, (m) => waiter.resolve(m));
      const timer = setTimeout(() => waiter.reject(new Error(`Burp MCP ${method} timed out`)), timeoutMs);
      try {
        const res = await fetch(target, {
          method: "POST",
          headers: { ...this.tokenHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`Burp MCP POST HTTP ${res.status}`);
        const msg = await waiter.promise;
        if (msg.error) throw new Error(`Burp MCP ${method}: ${msg.error.message}`);
        return msg.result;
      } finally {
        clearTimeout(timer);
        this.ssePending.delete(id);
      }
    }

    // Not negotiated yet: try Streamable HTTP, then SSE.
    try {
      const msg = await this.postStreamable(body, timeoutMs);
      this.transport = "streamable-http";
      if (msg.error) throw new Error(`Burp MCP ${method}: ${msg.error.message}`);
      return msg.result;
    } catch {
      this.transport = "sse";
      return this.rpc(method, params, timeoutMs);
    }
  }

  async connect(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "riftor", version: "1.0.0" },
    });
    this.initialized = true;
    try {
      await this.rpc("notifications/initialized", {});
    } catch {
      // notifications may not return a result; ignore
    }
  }

  async listTools(): Promise<BurpToolDescriptor[]> {
    await this.connect();
    const result = (await this.rpc("tools/list", {})) as { tools?: BurpToolDescriptor[] };
    return result.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!name) throw new Error("Burp tool name is required");
    await this.connect();
    return await this.rpc("tools/call", { name, arguments: args }, 60_000);
  }

  async getStatus(): Promise<BurpMcpStatus> {
    if (!this.config.url) {
      return { configured: false, reachable: false, transport: "unknown", toolCount: 0, detail: "BURP_MCP_URL not set" };
    }
    try {
      const tools = await this.listTools();
      return { configured: true, reachable: true, transport: this.transport, toolCount: tools.length };
    } catch (error) {
      return {
        configured: true,
        reachable: false,
        transport: this.transport,
        toolCount: 0,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

/** Parse a concatenated SSE body into JSON-RPC messages. */
export function parseSseMessages(text: string): JsonRpcResponse[] {
  const out: JsonRpcResponse[] = [];
  for (const block of text.split("\n\n")) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data) as JsonRpcResponse);
    } catch {
      // not a JSON payload
    }
  }
  return out;
}

/** Arguments of a Burp tool that carry a destination, so scope can be enforced before the call. */
export function burpCallTargets(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || value == null) return;
    if (typeof value === "string") {
      const urlMatch = /\bhttps?:\/\/[^\s"'<>]+/i.exec(value);
      if (urlMatch) out.push(urlMatch[0]);
      // Raw HTTP requests carry the destination in a Host header, and SSRF payloads
      // are often bare IPs, which a domain-only pattern would miss entirely.
      const hostHeader = /\bhost:\s*([^\s\r\n]+)/i.exec(value)?.[1];
      if (hostHeader) out.push(hostHeader);
      const ipv4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/.exec(value)?.[0];
      if (ipv4) out.push(ipv4);
      if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?$/i.test(value.trim())) out.push(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) visit(item, depth + 1);
    }
  };
  visit(args, 0);
  return [...new Set(out)];
}
