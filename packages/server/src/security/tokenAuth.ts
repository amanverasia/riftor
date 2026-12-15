import { createHash, timingSafeEqual } from "node:crypto";
import { trimEndMatching } from "@riftor/contracts";

/**
 * Constant-time token comparison. Both sides are SHA-256 hashed first so the
 * comparison always runs over equal-length digests (no length leak, no throw
 * on mismatched input lengths). Used for the master token, which unlike
 * access/node/session tokens is not a hashed DB lookup.
 */
export function tokensEqual(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate || !expected) return false;
  const candidateDigest = createHash("sha256").update(candidate, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

/** `Authorization: Bearer <token>` header only — never the URL query string. */
export function extractHeaderToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth?.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

/**
 * Token for a WebSocket upgrade. Browsers cannot set `Authorization` on a
 * WebSocket handshake, so the UI (`/ws`) still authenticates with `?token=`,
 * and non-browser clients (the node daemon) send the token in an
 * `Authorization` header. A `Sec-WebSocket-Protocol: bearer.<token>` value is
 * also accepted for clients whose WebSocket API exposes protocols but not
 * headers; unrelated subprotocols are ignored. The legacy `?token=` query form
 * remains accepted here so already-deployed node daemons keep connecting.
 * REST routes must use {@link extractHeaderToken} instead — see
 * `extractBearerToken` in routes.ts.
 */
export function extractWsToken(req: Request, url: URL): string | null {
  const headerToken = extractHeaderToken(req);
  if (headerToken) return headerToken;

  const protocol = req.headers.get("sec-websocket-protocol");
  if (protocol) {
    for (const part of protocol.split(",").map((value) => value.trim())) {
      if (!part.toLowerCase().startsWith("bearer.")) continue;
      const token = part.slice("bearer.".length).trim();
      if (token) return token;
    }
  }

  const queryToken = url.searchParams.get("token")?.trim();
  return queryToken || null;
}

/** Host header characters we are willing to echo into a CSP source. */
const CSP_HOST_PATTERN = /^[A-Za-z0-9.:[\]-]+$/;

function webUiCsp(connectSources: readonly string[]): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSources.join(" ")}`,
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * Content-Security-Policy for the served Mission Control UI. The auth token
 * lives in localStorage, so inline-script injection must stay impossible
 * (`script-src 'self'`, no `unsafe-inline` scripts). `style-src` keeps
 * `'unsafe-inline'` for React style attributes; `img-src data:` covers the
 * live browser viewport frames; `frame-src blob:` covers PDF report previews.
 *
 * `connect-src` allows `'self'` plus ws/wss for *this* host only (the live
 * socket is same-host; CSP does not treat ws as same-origin with http under
 * `'self'`). The host comes from the request Host header and is pattern-checked
 * before being echoed into the header.
 */
export function webUiContentSecurityPolicy(host?: string | null): string {
  const connectSources = ["'self'"];
  const candidate = host?.trim();
  if (candidate && CSP_HOST_PATTERN.test(candidate)) {
    connectSources.push(`ws://${candidate}`, `wss://${candidate}`);
  }
  return webUiCsp(connectSources);
}

/** True only when stdout is an interactive terminal — secrets may be printed there. */
export function shouldShowSecretOnStdout(
  stream: { isTTY?: unknown } | null | undefined,
): boolean {
  return stream?.isTTY === true;
}

export interface StartupUrlEntry {
  /** Display label, already padded by the caller (e.g. `"  Local URL:       "`). */
  label: string;
  /** Base URL without any token fragment. */
  url: string;
}

/**
 * Startup URL lines for `riftor start` / the server entrypoint. The master
 * token is appended (`#token=…`) only when stdout is a TTY; detached output
 * (logs, CI, tmux capture) gets bare URLs plus a hint pointing at the 0600
 * `config.json` that stores the token, so a detached instance stays usable
 * via the sign-in screen / local CLI without leaking the master token.
 */
export function masterTokenStartupLines(opts: {
  urls: readonly StartupUrlEntry[];
  token: string;
  showToken: boolean;
  configPath: string;
  hintLabel?: string;
}): string[] {
  const baseUrl = (url: string) => trimEndMatching(url, /\//);
  if (!opts.showToken) {
    const lines = opts.urls.map((entry) => `${entry.label}${baseUrl(entry.url)}`);
    lines.push(
      `${opts.hintLabel ?? "  Token: "}stored in ${opts.configPath} — open Mission Control and paste it when prompted, or run \`riftor status\` after signing in.`,
    );
    return lines;
  }
  return opts.urls.map((entry) => `${entry.label}${baseUrl(entry.url)}/#token=${opts.token}`);
}
