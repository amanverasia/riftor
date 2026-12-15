import net from "node:net";
import {
  assessPrivateHost,
  evaluateScopeHost,
  normalizeHost,
  type HostAddressResolver,
  type Scope,
} from "@riftor/contracts";
import { defaultHostAddressResolver } from "./scopeGuard.ts";

/**
 * Per-browser-context forward proxy that pins every Chromium connection to a
 * DNS answer the scope guard has already vetted (dial-time pinning, issue #197).
 *
 * Chromium is pointed at this proxy via `Target.createBrowserContext`
 * (`proxyServer` + `proxyBypassList: "<-loopback>"`), so it never resolves
 * target hostnames itself. For each client connection the proxy:
 *
 * 1. reads one request head (`CONNECT host:port` for HTTPS/wss tunnels, or an
 *    absolute-form `http://` / `ws://` request),
 * 2. resolves the host exactly once through the injected resolver and runs the
 *    shared restricted-host assessment over **every** returned address,
 * 3. dials one of those vetted IP addresses (never the hostname), and
 * 4. pipes bytes both ways. TLS stays end-to-end between Chromium and the
 *    origin, so there is no interception.
 *
 * Resolution failures and timeouts fail closed (502). Private, loopback,
 * link-local, metadata or out-of-scope destinations are refused (403) unless
 * the address itself is explicitly listed in-scope by exact IP/CIDR, matching
 * {@link assessPrivateHost} semantics. Each client connection carries exactly
 * one upstream connection; plain HTTP requests are forced to
 * `Connection: close`, and the client socket is ended when the upstream
 * closes, so Chromium opens (and the proxy re-vets) a new connection for the
 * next request. If an upstream ignores `Connection: close`, any further bytes
 * on that client socket still reach only the already-vetted address.
 */

export interface PinningProxyDecision {
  host: string;
  port: number;
  kind: "connect" | "http";
  allowed: boolean;
  status?: 400 | 403 | 431 | 502 | 504;
  /** Full operator-facing reason (may include resolved addresses). */
  reason?: string;
  /** Vetted address actually dialed (when allowed). */
  address?: string;
}

export type PinningProxyDialer = (opts: { host: string; port: number }) => net.Socket;

export interface PinningProxyOptions {
  /** Scope getter so engagement scope updates apply to new connections immediately. */
  getScope: () => Scope;
  /** DNS resolver returning all A/AAAA records. Defaults to system DNS. */
  resolver?: HostAddressResolver | undefined;
  /** Bound on a single resolution; timeouts fail closed. Default 3000ms. */
  resolveTimeoutMs?: number | undefined;
  /** Bound on dialing a vetted upstream address. Default 10000ms. */
  connectTimeoutMs?: number;
  /** Bound on receiving a complete request head. Default 30000ms. */
  headerTimeoutMs?: number;
  /** Max request head size before 431. Default 64KB. */
  maxHeaderBytes?: number;
  /** Injectable dialer (tests). Defaults to `net.connect`. */
  dial?: PinningProxyDialer;
  /** Called for every vetted request (allowed or refused). */
  onDecision?: (decision: PinningProxyDecision) => void;
}

export interface PinningProxy {
  readonly port: number;
  /** `http://127.0.0.1:<port>` for `Target.createBrowserContext({ proxyServer })`. */
  readonly url: string;
  /** Synchronously destroys every live socket and stops listening. Idempotent. */
  close(): void;
}

const DEFAULT_RESOLVE_TIMEOUT_MS = 3000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_HEADER_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;

const HEAD_TERMINATOR = Buffer.from("\r\n\r\n");

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  403: "Forbidden",
  405: "Method Not Allowed",
  431: "Request Header Fields Too Large",
  502: "Bad Gateway",
  504: "Gateway Timeout",
};

/** Hop-by-hop / proxy headers never forwarded upstream. */
const STRIPPED_REQUEST_HEADERS = new Set([
  "proxy-connection",
  "proxy-authorization",
  "connection",
  "keep-alive",
  "host",
]);

interface ParsedTarget {
  kind: "connect" | "http";
  hostname: string;
  port: number;
  /** For http: rewritten request head (origin-form) to send upstream. */
  upstreamHead?: Buffer;
}

class ProxyRequestError extends Error {
  constructor(
    readonly status: 400 | 405 | 431,
    message: string,
  ) {
    super(message);
  }
}

function parsePort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

function parseConnectAuthority(target: string): { hostname: string; port: number } | null {
  let hostname: string;
  let portStr: string;
  if (target.startsWith("[")) {
    const close = target.indexOf("]");
    if (close < 0 || target[close + 1] !== ":") return null;
    hostname = target.slice(1, close);
    portStr = target.slice(close + 2);
  } else {
    const idx = target.lastIndexOf(":");
    if (idx <= 0) return null;
    hostname = target.slice(0, idx);
    portStr = target.slice(idx + 1);
    if (hostname.includes(":")) return null;
  }
  const port = parsePort(portStr);
  if (!port || !hostname || /[\s/@?#\\]/.test(hostname)) return null;
  return { hostname, port };
}

function parseRequestHead(head: string): ParsedTarget {
  const lines = head.split("\r\n");
  const requestLine = lines[0] ?? "";
  const parts = requestLine.split(" ");
  if (parts.length !== 3) throw new ProxyRequestError(400, "Malformed request line");
  const [method, target, version] = parts as [string, string, string];
  if (!/^[A-Za-z]+$/.test(method) || !/^HTTP\/1\.[01]$/.test(version)) {
    throw new ProxyRequestError(400, "Malformed request line");
  }

  const headers: Array<[string, string]> = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    if (line.startsWith(" ") || line.startsWith("\t")) {
      throw new ProxyRequestError(400, "Obsolete header folding is not supported");
    }
    const colon = line.indexOf(":");
    if (colon <= 0) throw new ProxyRequestError(400, "Malformed header line");
    const name = line.slice(0, colon);
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new ProxyRequestError(400, "Malformed header name");
    headers.push([name, line.slice(colon + 1).trim()]);
  }

  if (method.toUpperCase() === "CONNECT") {
    const authority = parseConnectAuthority(target);
    if (!authority) throw new ProxyRequestError(400, "Malformed CONNECT authority");
    return { kind: "connect", ...authority };
  }

  const schemeMatch = /^(https?|wss?):\/\//i.exec(target);
  if (!schemeMatch) {
    throw new ProxyRequestError(400, "Proxy requests must use an absolute http:// or ws:// URL");
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme === "https" || scheme === "wss") {
    // TLS origins must be tunnelled with CONNECT; never originate TLS here.
    throw new ProxyRequestError(400, "TLS origins must use CONNECT");
  }

  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new ProxyRequestError(400, "Invalid request URL");
  }
  const port = url.port ? parsePort(url.port) : 80;
  if (!port || !url.hostname) throw new ProxyRequestError(400, "Invalid request URL");

  // Origin-form path: slice the raw target after the authority instead of
  // re-serialising the URL, so the path bytes reach the origin unchanged.
  const afterScheme = target.slice(schemeMatch[0].length);
  const pathStart = afterScheme.search(/[/?#]/);
  let path = pathStart < 0 ? "/" : afterScheme.slice(pathStart);
  const hashIdx = path.indexOf("#");
  if (hashIdx >= 0) path = path.slice(0, hashIdx);
  if (!path.startsWith("/")) path = `/${path}`;

  const connectionTokens = headers
    .filter(([name]) => name.toLowerCase() === "connection")
    .flatMap(([, value]) => value.split(",").map((t) => t.trim().toLowerCase()));
  const upgradeHeader = headers.find(([name]) => name.toLowerCase() === "upgrade");
  const isUpgrade = Boolean(upgradeHeader) && connectionTokens.includes("upgrade");

  const out: string[] = [`${method} ${path} ${version}`, `Host: ${url.host}`];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
    // Drop headers the client listed as hop-by-hop in its Connection header.
    if (connectionTokens.includes(lower) && lower !== "upgrade") continue;
    if (lower === "upgrade" && !isUpgrade) continue;
    out.push(`${name}: ${value}`);
  }
  out.push(isUpgrade ? "Connection: Upgrade" : "Connection: close");

  return {
    kind: "http",
    hostname: url.hostname,
    port,
    upstreamHead: Buffer.from(`${out.join("\r\n")}\r\n\r\n`, "latin1"),
  };
}

function writeErrorAndClose(socket: net.Socket, status: number, message: string): void {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  const head =
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\n` +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    "X-Content-Type-Options: nosniff\r\n" +
    "Cache-Control: no-store\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "Connection: close\r\n\r\n";
  socket.end(head + body);
  // Ensure the socket is torn down even if the peer never reads.
  setTimeout(() => socket.destroy(), 1000).unref?.();
}

/** Start a pinning proxy on 127.0.0.1 with an ephemeral port. */
export async function startPinningProxy(opts: PinningProxyOptions): Promise<PinningProxy> {
  const resolver = opts.resolver ?? defaultHostAddressResolver;
  const resolveTimeoutMs = opts.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const headerTimeoutMs = opts.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
  const maxHeaderBytes = opts.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  const dial: PinningProxyDialer = opts.dial ?? ((o) => net.connect({ host: o.host, port: o.port }));

  const sockets = new Set<net.Socket>();
  let closed = false;

  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  const report = (decision: PinningProxyDecision) => {
    try {
      opts.onDecision?.(decision);
    } catch {
      // never let a logging callback break the proxy
    }
  };

  /** Vet a destination. Returns the vetted addresses or an error status. */
  const vet = async (
    rawHost: string,
  ): Promise<{ ok: true; host: string; addresses: string[] } | { ok: false; host: string; status: 403 | 502; reason: string }> => {
    const host = normalizeHost(rawHost);
    if (!host) return { ok: false, host: rawHost, status: 403, reason: `Invalid destination host "${rawHost}"` };
    const scope = opts.getScope();
    const evaluation = evaluateScopeHost(host, scope);
    if (evaluation.verdict === "out_of_scope") {
      return { ok: false, host, status: 403, reason: evaluation.message };
    }
    // One resolution per request; the dial below only uses these addresses.
    const assessment = await assessPrivateHost(host, scope, resolver, { timeoutMs: resolveTimeoutMs });
    if (assessment.requiresOperatorConfirmation) {
      return { ok: false, host, status: 403, reason: assessment.reason };
    }
    if (assessment.resolutionFailed || assessment.resolvedAddresses.length === 0) {
      return { ok: false, host, status: 502, reason: `DNS resolution failed or timed out for "${host}"` };
    }
    return { ok: true, host, addresses: assessment.resolvedAddresses };
  };

  /** Dial vetted addresses in order until one connects. */
  const connectToVetted = (addresses: string[], port: number): Promise<{ socket: net.Socket; address: string } | null> =>
    new Promise((resolve) => {
      let index = 0;
      const attempt = () => {
        if (closed || index >= addresses.length) {
          resolve(null);
          return;
        }
        const address = addresses[index++]!;
        let settled = false;
        let upstream: net.Socket;
        try {
          upstream = dial({ host: address, port });
        } catch {
          attempt();
          return;
        }
        track(upstream);
        const timer = setTimeout(() => fail(), connectTimeoutMs);
        const fail = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          upstream.destroy();
          attempt();
        };
        upstream.once("error", fail);
        // close() destroys in-flight dials without emitting "error".
        upstream.once("close", fail);
        upstream.once("connect", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          upstream.removeListener("error", fail);
          resolve({ socket: upstream, address });
        });
      };
      attempt();
    });

  const handleClient = (client: net.Socket) => {
    track(client);
    if (closed) {
      client.destroy();
      return;
    }
    client.on("error", () => client.destroy());
    client.setTimeout(headerTimeoutMs, () => client.destroy());

    let buffered: Buffer = Buffer.alloc(0);
    let headDone = false;

    const onData = (chunk: Buffer) => {
      if (headDone) return;
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      const end = buffered.indexOf(HEAD_TERMINATOR);
      if (end < 0) {
        if (buffered.length > maxHeaderBytes) {
          headDone = true;
          client.removeListener("data", onData);
          writeErrorAndClose(client, 431, "Request header too large");
        }
        return;
      }
      headDone = true;
      client.removeListener("data", onData);
      client.pause();
      // Head received: vetting and dialing are bounded by their own timeouts.
      client.setTimeout(0);
      if (end + HEAD_TERMINATOR.length > maxHeaderBytes) {
        writeErrorAndClose(client, 431, "Request header too large");
        return;
      }
      const head = buffered.subarray(0, end).toString("latin1");
      const rest = buffered.subarray(end + HEAD_TERMINATOR.length);
      void handleRequest(client, head, rest);
    };
    client.on("data", onData);
  };

  const handleRequest = async (client: net.Socket, head: string, rest: Buffer) => {
    let target: ParsedTarget;
    try {
      target = parseRequestHead(head);
    } catch (err) {
      const status = err instanceof ProxyRequestError ? err.status : 400;
      writeErrorAndClose(client, status, err instanceof Error ? err.message : "Bad request");
      return;
    }

    let verdict: Awaited<ReturnType<typeof vet>>;
    try {
      verdict = await vet(target.hostname);
    } catch {
      verdict = { ok: false, host: target.hostname, status: 502, reason: "Destination vetting failed" };
    }
    if (closed || client.destroyed) return;

    if (!verdict.ok) {
      report({ host: verdict.host, port: target.port, kind: target.kind, allowed: false, status: verdict.status, reason: verdict.reason });
      // Keep resolved internal addresses out of the body: Chromium renders
      // plain-HTTP proxy errors in the target origin.
      writeErrorAndClose(
        client,
        verdict.status,
        verdict.status === 502
          ? "Riftor browser proxy: destination could not be resolved"
          : "Riftor browser proxy: destination blocked by engagement scope",
      );
      return;
    }

    const connected = await connectToVetted(verdict.addresses, target.port);
    if (closed || client.destroyed) {
      connected?.socket.destroy();
      return;
    }
    if (!connected) {
      report({ host: verdict.host, port: target.port, kind: target.kind, allowed: false, status: 502, reason: "Upstream connection failed" });
      writeErrorAndClose(client, 502, "Riftor browser proxy: upstream connection failed");
      return;
    }

    const upstream = connected.socket;
    report({ host: verdict.host, port: target.port, kind: target.kind, allowed: true, address: connected.address });

    client.setTimeout(0);
    upstream.on("error", () => {
      upstream.destroy();
      client.destroy();
    });
    client.removeAllListeners("error");
    client.on("error", () => {
      client.destroy();
      upstream.destroy();
    });
    // Upstream close: let pending response bytes flush, then end the client
    // (never reuse this client socket for another destination).
    upstream.on("close", () => {
      if (!client.destroyed && !client.writableEnded) client.end();
      setTimeout(() => client.destroy(), 5000).unref?.();
    });
    client.on("close", () => upstream.destroy());

    if (target.kind === "connect") {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    } else if (target.upstreamHead) {
      upstream.write(target.upstreamHead);
    }
    if (rest.length) upstream.write(rest);

    upstream.pipe(client);
    client.pipe(upstream);
    client.resume();
  };

  const server = net.createServer(handleClient);
  server.on("error", () => {
    // listen errors surface via the promise below; ignore late errors
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      try {
        server.close();
      } catch {
        // ignore
      }
    },
  };
}
