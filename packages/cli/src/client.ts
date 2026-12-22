import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionMessage, SessionMessagePage } from "@riftor/contracts";
import { flagStr, parsePort, parseTimeoutMs } from "./args.ts";

/** Default request timeout for client commands (`--timeout <seconds>` overrides). */
export const DEFAULT_TIMEOUT_MS = 15_000;

export interface ClientTarget {
  baseUrl: string;
  token: string;
  dataDir: string;
  timeoutMs: number;
}

export interface ResolveClientTargetOptions {
  flags: Record<string, string | boolean>;
  env?: Record<string, string | undefined>;
  home?: string;
}

/** Adds a missing scheme and strips trailing slashes so paths can be appended safely. */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
}

/**
 * Reads the auth token from `<dataDir>/config.json` without creating or
 * rewriting anything. Read-only commands must not mint a config file as a side
 * effect of connecting; only `riftor start` does that.
 */
export function readAuthTokenFromConfig(dataDir: string): string | undefined {
  const path = join(dataDir, "config.json");
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Riftor config at ${path} is not valid JSON (${reason}).\nFix the file, or delete it deliberately to mint a new token on the next \`riftor start\`.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Riftor config at ${path} must be a JSON object containing an "authToken".`);
  }
  const token = (parsed as Record<string, unknown>).authToken;
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new Error(`Riftor config at ${path} is missing a non-empty "authToken".`);
  }
  return token;
}

/** Validates a client-side `RIFTOR_PORT` (1–65535; 0 is only for binding). */
export function envPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid RIFTOR_PORT "${raw}": expected an integer between 1 and 65535`);
  const port = Number(raw);
  if (port < 1 || port > 65535) throw new Error(`Invalid RIFTOR_PORT "${raw}": expected an integer between 1 and 65535`);
  return port;
}

/**
 * Resolves where a client command should connect. Unlike `loadConfig` from
 * `@riftor/server` this never writes to disk, so `riftor status` cannot create
 * `~/.riftor/config.json` behind the operator's back.
 */
export function resolveClientTarget(opts: ResolveClientTargetOptions): ClientTarget {
  const { flags } = opts;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const dataDir = resolve(flagStr(flags, "data-dir") || env.RIFTOR_DATA_DIR || join(home, ".riftor"));

  const token = flagStr(flags, "token") || env.RIFTOR_AUTH_TOKEN || readAuthTokenFromConfig(dataDir) || "";

  const host = flagStr(flags, "host") || env.RIFTOR_HOST || "127.0.0.1";
  const port = parsePort(flags.port) ?? envPort(env.RIFTOR_PORT) ?? 4777;
  const baseUrl = normalizeBaseUrl(
    flagStr(flags, "url") || `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
  );
  const timeoutMs = parseTimeoutMs(flags.timeout) ?? DEFAULT_TIMEOUT_MS;

  return { baseUrl, token, dataDir, timeoutMs };
}

function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string") {
    return (cause as { code: string }).code;
  }
  if (typeof (err as { code?: unknown }).code === "string") return (err as { code: string }).code;
  return undefined;
}

/**
 * Turns raw fetch/abort failures into an actionable message instead of
 * `TypeError: fetch failed`.
 */
export function friendlyConnectionError(baseUrl: string, err: unknown, timeoutMs?: number): string {
  const name = err instanceof Error ? err.name : "";
  const code = errorCode(err);
  if (name === "TimeoutError" || name === "AbortError") {
    const after = timeoutMs ? ` after ${Math.round(timeoutMs / 1000)}s` : "";
    return `Request to ${baseUrl} timed out${after}. Is the control plane running? Start it with \`riftor start\`, or raise the limit with --timeout <seconds>.`;
  }
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") {
    return `Cannot connect to ${baseUrl}: connection refused. Is the control plane running? Start it with \`riftor start\`.`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `Cannot resolve the control plane host for ${baseUrl} (${code}). Check --url/--host or your Tailscale connection.`;
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return `The connection to ${baseUrl} was reset (${code}). Is the control plane still running?`;
  }
  const detail = err instanceof Error ? err.message : String(err);
  return `Request to ${baseUrl} failed: ${detail}. Is the control plane running? Start it with \`riftor start\`.`;
}

export interface ApiConnection {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  dataDir?: string;
}

function authHint(conn: ApiConnection): string {
  const where = conn.dataDir ? ` or check ${join(conn.dataDir, "config.json")}` : "";
  return `Pass --token <token>, set RIFTOR_AUTH_TOKEN${where}.`;
}

export interface ApiRequestOptions {
  /** Override `conn.timeoutMs` for this call, or `null` to disable the timeout. */
  timeoutMs?: number | null;
}

/** JSON API request with a timeout and human-readable connection/auth errors. */
/** A session's whole transcript, oldest first. The server returns it one page at a time. */
export async function fetchTranscript(conn: ApiConnection, sessionId: string): Promise<SessionMessage[]> {
  const pages: SessionMessage[][] = [];
  let cursor = "";
  for (;;) {
    const page = await apiRequest<SessionMessagePage>(
      conn,
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=1000${cursor}`,
    );
    pages.unshift(page.messages);
    if (page.nextBefore === undefined) return pages.flat();
    cursor = `&before=${page.nextBefore}`;
  }
}

export async function apiRequest<T>(
  conn: ApiConnection,
  method: string,
  path: string,
  body?: unknown,
  opts?: ApiRequestOptions,
): Promise<T> {
  if (!conn.token) {
    throw new Error(`No auth token found for ${conn.baseUrl}. ${authHint(conn)}`);
  }
  const effectiveTimeoutMs = opts && "timeoutMs" in opts ? opts.timeoutMs : conn.timeoutMs;
  let res: Response;
  try {
    res = await fetch(`${conn.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(effectiveTimeoutMs != null ? { signal: AbortSignal.timeout(effectiveTimeoutMs) } : {}),
    });
  } catch (err) {
    throw new Error(friendlyConnectionError(conn.baseUrl, err, effectiveTimeoutMs ?? undefined));
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401) {
      throw new Error(`Unauthorized (401) at ${conn.baseUrl}: the auth token was rejected. ${authHint(conn)}`);
    }
    throw new Error(String(data.error || `HTTP ${res.status} ${res.statusText}`.trim()));
  }
  return data as T;
}
