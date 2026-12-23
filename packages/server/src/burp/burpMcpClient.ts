import { isAmbiguousIpLiteral, isIp, isIpv6, isPlausibleHost, normalizeHost, trimEndMatching } from "@riftor/contracts";
import { RIFTOR_VERSION } from "../version.ts";

/**
 * Client for a Burp Suite MCP server (PortSwigger's "Burp MCP Server" extension).
 *
 * Burp exposes MCP over either Streamable HTTP (`POST /mcp`) or the older
 * HTTP+SSE transport (`GET /sse`, then `POST /message?sessionId=...`). Riftor
 * agents should not care which one is running, so this client probes for
 * Streamable HTTP first and falls back to SSE.
 *
 * The same client works against a local Burp, or a Burp running on a remote
 * worker reached through an SSH tunnel.
 */
export interface BurpMcpConfig {
  url: string;
  token?: string | undefined;
  sseTimeoutMs?: number | undefined;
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

interface PendingWaiter {
  resolve: (msg: JsonRpcResponse) => void;
  reject: (err: Error) => void;
}

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_SSE_TIMEOUT_MS = 10_000;

export class BurpMcpClient {
  private config: BurpMcpConfig;
  private sessionId: string | null = null;
  private transport: "streamable-http" | "sse" | "unknown" = "unknown";
  private nextId = 1;
  private sseEndpoint: string | null = null;
  private sseAbort: AbortController | null = null;
  private ssePending = new Map<number | string, PendingWaiter>();
  private initialized = false;

  constructor(config: BurpMcpConfig) {
    this.config = {
      url: trimEndMatching(config.url, /\//),
      token: config.token,
      sseTimeoutMs: config.sseTimeoutMs,
    };
  }

  private rejectPendingRequests(err: Error): void {
    for (const waiter of this.ssePending.values()) {
      waiter.reject(err);
    }
    this.ssePending.clear();
  }

  close(): void {
    this.sseEndpoint = null;
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.rejectPendingRequests(new Error("Burp MCP client closed"));
  }

  setConfig(config: BurpMcpConfig): void {
    this.close();
    this.config = {
      url: trimEndMatching(config.url, /\//),
      token: config.token,
      sseTimeoutMs: config.sseTimeoutMs,
    };
    this.sessionId = null;
    this.transport = "unknown";
    this.initialized = false;
  }

  private baseUrl(): string {
    return trimEndMatching(this.config.url, /\//).replace(/\/(?:mcp|sse)$/i, "");
  }

  private mcpUrl(): string {
    return /\/mcp$/i.test(this.config.url) ? this.config.url : `${this.baseUrl()}/mcp`;
  }

  private sseUrl(): string {
    return /\/sse$/i.test(this.config.url) ? this.config.url : `${this.baseUrl()}/sse`;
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

  private tokenHeaders(): Record<string, string> {
    return this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {};
  }

  /** Streamable HTTP: one POST per JSON-RPC message, response comes back as JSON or SSE. */
  private async postStreamable(body: unknown, timeoutMs = 15_000): Promise<JsonRpcResponse> {
    const res = await fetch(this.mcpUrl(), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Burp MCP HTTP ${res.status}`);
    }
    const session = res.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await res.text();
      const parsed = parseSseMessages(text).find((m) => "result" in m || "error" in m);
      if (!parsed) throw new Error("Empty MCP SSE response");
      return parsed;
    }
    return (await res.json()) as JsonRpcResponse;
  }

  /** HTTP+SSE transport: the event stream carries responses; POSTs only carry requests. */
  private async ensureSse(timeoutMs = this.config.sseTimeoutMs ?? DEFAULT_SSE_TIMEOUT_MS): Promise<void> {
    if (this.sseEndpoint) return;
    if (!this.config.url) throw new Error("BURP_MCP_URL not set");

    const controller = new AbortController();
    this.sseAbort = controller;
    const endpointReady = Promise.withResolvers<string>();
    // Prevent unhandled rejection if fetch rejects or times out before awaiting endpointReady.
    endpointReady.promise.catch(() => {});

    let settled = false;
    let timedOut = false;
    const resolveEndpoint = (url: string) => {
      if (settled) return;
      settled = true;
      endpointReady.resolve(url);
    };
    const rejectEndpoint = (err: Error) => {
      if (settled) return;
      settled = true;
      endpointReady.reject(err);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (this.sseAbort === controller) {
        this.sseAbort = null;
      }
      this.sseEndpoint = null;
      controller.abort();
      rejectEndpoint(new Error(`Burp SSE endpoint discovery timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const res = await fetch(this.sseUrl(), {
        headers: this.tokenHeaders(),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`Burp SSE HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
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
                const resolved = new URL(data, `${this.baseUrl()}/`).toString();
                this.sseEndpoint = resolved;
                resolveEndpoint(resolved);
              } else if (data) {
                try {
                  const msg = JSON.parse(data) as JsonRpcResponse;
                  if (msg.id !== undefined && msg.id !== null) {
                    this.ssePending.get(msg.id)?.resolve(msg);
                  }
                } catch {
                  // ignore non-JSON keepalives
                }
              }
              idx = buffer.indexOf("\n\n");
            }
          }
          rejectEndpoint(new Error("Burp SSE stream closed before endpoint event"));
        } catch (err) {
          rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
        } finally {
          if (this.sseAbort === controller) {
            this.sseAbort = null;
            this.sseEndpoint = null;
            this.rejectPendingRequests(new Error("Burp SSE stream closed"));
          }
        }
      })();

      this.sseEndpoint = await endpointReady.promise;
    } catch (err) {
      controller.abort();
      if (this.sseAbort === controller) {
        this.sseAbort = null;
        this.sseEndpoint = null;
      }
      if (timedOut) {
        throw new Error(`Burp SSE endpoint discovery timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async notify(method: string, params: Record<string, unknown>, timeoutMs = 5_000): Promise<void> {
    const body = { jsonrpc: "2.0", method, params };
    if (this.transport === "streamable-http") {
      await fetch(this.mcpUrl(), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return;
    }
    if (this.transport === "sse") {
      await this.ensureSse();
      await fetch(this.sseEndpoint!, {
        method: "POST",
        headers: { ...this.tokenHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
  }

  private async rpc(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (!this.config.url) throw new Error("BURP_MCP_URL not set");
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
      this.ssePending.set(id, {
        resolve: (m) => waiter.resolve(m),
        reject: (err) => waiter.reject(err),
      });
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
      try {
        return await this.rpc(method, params, timeoutMs);
      } catch (err) {
        if (!this.initialized) this.transport = "unknown";
        throw err;
      }
    }
  }

  async connect(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "riftor", version: RIFTOR_VERSION },
    });
    this.initialized = true;
    try {
      await this.notify("notifications/initialized", {});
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
  for (const block of text.replace(/\r\n/g, "\n").split("\n\n")) {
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

/**
 * Extract all network destinations referenced anywhere inside Burp tool arguments
 * so scope can be enforced before any call leaves the control plane.
 */
export function inspectBurpCallArguments(args: Record<string, unknown>): {
  targets: string[];
  hasDestination: boolean;
  hasMalformedDestination: boolean;
} {
  const out: string[] = [];
  const seen = new WeakSet<object>();
  let hasDestination = false;
  let hasMalformedDestination = false;
  const pending: Array<{ value: unknown; key?: string | undefined }> = [{ value: args }];

  const recordDestination = (value: string) => {
    const host = parseBurpDestination(value);
    if (host) {
      out.push(host);
      hasDestination = true;
    } else {
      hasMalformedDestination = true;
    }
  };

  while (pending.length) {
    const { value, key } = pending.pop()!;
    const destination = key !== undefined && BURP_DESTINATION_KEYS.has(key);
    if (typeof value === "string") {
      if (destination) recordDestination(value);
      const requestTarget = key && BURP_RAW_REQUEST_KEYS.has(key)
        ? value.match(/^[A-Z]+[ \t]+(\S+)[ \t]+HTTP\/\d(?:\.\d)?\r?\n/)?.[1]
        : undefined;
      if (requestTarget) {
        if (/^https?:\/\//i.test(requestTarget)) recordDestination(requestTarget);
        const headers = value.split(/\r?\n\r?\n/, 1)[0] ?? "";
        for (const header of headers.matchAll(/^host:[ \t]*([^\r\n]*)/gim)) {
          recordDestination(header[1] ?? "");
        }
      }
      for (const match of value.matchAll(/\bhttps?:\/\/(?:(?!https?:\/\/)[^\s"'<>])+/gi)) {
        const cleaned = trimEndMatching(match[0], /[,;)]/);
        if (cleaned) out.push(cleaned);
      }
      // Raw HTTP requests carry destinations in Host headers, and SSRF payloads
      // often use bare IPs; scan globally so duplicate headers or later IPs are never skipped.
      for (const match of value.matchAll(/\bhost:\s*([^\s\r\n,;"'<>]+)/gi)) {
        if (match[1]) out.push(match[1]);
      }
      for (const match of value.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
        if (isIp(match[0])) out.push(match[0]);
      }
      const trimmed = value.trim();
      if (
        /^(?:[a-z0-9.-]+\.[a-z]{2,}|localhost)(?::\d+)?$/i.test(trimmed) ||
        /^\[?::1\]?(?::\d+)?$/.test(trimmed)
      ) {
        out.push(trimmed);
      }
      continue;
    }
    if (!value || typeof value !== "object") {
      if (destination) hasMalformedDestination = true;
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, key });
      continue;
    }
    for (const [key, item] of Object.entries(value).reverse()) {
      pending.push({ value: item, key: key.toLowerCase().replace(/[-_]/g, "") });
    }
  }

  return { targets: [...new Set(out)], hasDestination, hasMalformedDestination };
}

export function burpCallTargets(args: Record<string, unknown>): string[] {
  return inspectBurpCallArguments(args).targets;
}

const BURP_DESTINATION_KEYS = new Set([
  "host", "hostname", "target", "url", "baseurl", "domain", "ip", "ipaddress", "address",
  "targethost", "targeturl", "targethostname", "destination", "destinationhost", "endpoint", "authority", ":authority",
  "hosts", "targets", "urls", "domains", "addresses",
]);

const BURP_RAW_REQUEST_KEYS = new Set(["request", "raw", "rawrequest", "httprequest", "content", "requests"]);

const LOCAL_BURP_TOOLS = new Set([
  "get_proxy_history", "get_proxy_history_regex", "get_proxy_http_history", "get_proxy_http_history_regex",
  "get_proxy_websocket_history", "get_proxy_websocket_history_regex", "get_scanner_issues",
  "get_active_editor_contents", "set_active_editor_contents", "create_repeater_tab",
  "url_encode", "url_decode", "base64_encode", "base64_decode", "generate_random_string",
]);

export function burpToolRequiresDestination(name: string): boolean {
  return !LOCAL_BURP_TOOLS.has(name);
}

/**
 * Tools that read or write install-wide Burp project state: proxy history,
 * scanner issues and the active editor span every engagement in the Burp
 * project, and creating a Repeater tab writes into that shared project, so
 * — like Caido proxy history — they require an unscoped principal.
 * Engagement-pinned and session tokens are refused.
 */
const INSTALL_WIDE_BURP_TOOLS = new Set([
  "get_proxy_history", "get_proxy_history_regex", "get_proxy_http_history", "get_proxy_http_history_regex",
  "get_proxy_websocket_history", "get_proxy_websocket_history_regex", "get_scanner_issues",
  "get_active_editor_contents", "set_active_editor_contents", "create_repeater_tab",
]);

export function burpToolRequiresUnscopedPrincipal(name: string): boolean {
  return INSTALL_WIDE_BURP_TOOLS.has(name);
}

function parseBurpDestination(value: string): string {
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) return "";
  const candidate = value.trim();
  if (isIpv6(candidate)) return normalizeHost(candidate);
  const authority = candidate.match(/^(?:https?:\/\/|\/\/)?(\[[^\]]+\]|[^\s:/?#@\\]+)(?::(\d{1,5}))?(?:[/?#]\S*)?$/i);
  if (!authority || (authority[2] && Number(authority[2]) > 65535)) return "";
  const host = normalizeHost(authority[1] ?? "");
  if (authority[1]?.startsWith("[") && !isIpv6(host)) return "";
  if (isPlausibleHost(host) || isAmbiguousIpLiteral(host) || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
    return host;
  }
  return "";
}
