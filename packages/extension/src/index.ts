import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assessPrivateHost,
  assertSafeTarget,
  classifyProbeResult,
  DEFAULT_METHODOLOGY_ITEMS,
  evaluateScopeHost,
  isPrivateOrRestrictedHost,
  normalizeHost,
  PROBE_CLASS_CHECKS,
  PROBE_CLASSES,
  PROBE_LOCATIONS,
  planProbe,
  probeBaseValue,
  probeControlValue,
  extractCaidoHosts,
  extractHostsFromCommand,
  isInfraHost,
  RECON_TASK_CHECKS,
  stripWildcardPrefix,
  type AgentRole,
  type AssetKind,
  type EngagementSnapshot,
  type HostAddressResolver,
  type NoiseProfile,
  type ProbeClass,
  type ProbeLocation,
  type ProbeObservation,
  type Scope,
} from "@riftor/contracts";
import { RiftorApiClient } from "./apiClient.ts";
import { lookupAllHostAddresses } from "./hostResolver.ts";
import { registerBrowserTool } from "./browserTool.ts";
import { registerBurpTool } from "./burpTool.ts";
import { getPayloads, PAYLOAD_CATEGORIES, payloadsFor } from "./payloads.ts";
import { isSubagentPollingCommand } from "./pollingGuard.ts";
import { buildRiftorSystemPrompt } from "./prompts.ts";
import { runShell } from "./shell.ts";
import {
  arrSchema,
  boolSchema,
  enumSchema,
  numSchema,
  objSchema,
  strSchema,
  type JsonSchema,
} from "./schema.ts";

interface ExtensionExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

interface ExtensionUI {
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus?(key: string, text: string | undefined): void;
}

interface ExtensionCtx {
  cwd?: string;
  hasUI: boolean;
  ui: ExtensionUI;
}

interface ExtensionApi {
  on(event: string, handler: (event: any, ctx: ExtensionCtx) => Promise<any> | any): void;
  registerTool(def: {
    name: string;
    label: string;
    description: string;
    promptGuidelines?: string[];
    parameters: JsonSchema;
    execute: (
      toolCallId: string,
      params: any,
      signal: AbortSignal | undefined,
      onUpdate: ((update: { content: Array<{ type: "text"; text: string }> }) => void) | undefined,
      ctx: ExtensionCtx,
    ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
  }): void;
  registerCommand(
    name: string,
    opts: { description?: string; handler: (args: string, ctx: ExtensionCtx) => Promise<void> | void },
  ): void;
  exec(
    cmd: string,
    args: string[],
    opts?: { signal?: AbortSignal | undefined; timeout?: number },
  ): Promise<ExtensionExecResult>;
}

const DANGEROUS_COMMAND_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "destructive rm -rf root/home", re: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(\/|\*|~\/?\b)/i },
  { label: "filesystem format/wipe (mkfs/dd)", re: /\b(mkfs\.[a-z0-9]+|dd\s+if=.*of=\/dev\/)/i },
  { label: "network flood / DoS utility", re: /(--flood\b|\bhping3\b|\bslowloris\b)/i },
  { label: "fork bomb", re: /:\(\)\s*\{.*:\|:&\s*\}/ },
  { label: "high-rate masscan (>5000 pps)", re: /\bmasscan\b.*--rate[=\s]+([5-9]\d{3,}|\d{5,})/i },
];

const WORDLIST_RESOLVER =
  'WL=""; for w in ' +
  "/usr/share/wordlists/dirb/common.txt " +
  "/usr/share/seclists/Discovery/Web-Content/common.txt " +
  "/usr/share/seclists/Discovery/Web-Content/raft-small-directories.txt " +
  "/usr/share/wordlists/dirbuster/directory-list-2.3-small.txt; do " +
  '[ -f "$w" ] && WL="$w" && break; done; ' +
  'if [ -z "$WL" ]; then WL=$(mktemp); ' +
  'printf "%s\\n" admin login api robots.txt sitemap.xml .git .env config backup ' +
  "test dev staging uploads images js css assets api/v1 api/v2 health status " +
  '.well-known wp-admin wp-login.php phpinfo.php server-status > "$WL"; fi';

const RECON_TASKS = [
  "subdomains", "ports", "ports_full", "tech", "dirs", "headers", "whois", "dns",
  "nuclei", "ssl", "wayback", "js_files", "params", "shodan", "github_dorks",
] as const;

const DEFAULT_BATCH = ["subdomains", "ports", "tech", "headers", "dns", "whois"];

const MAX_RECON_SECONDS = 3600;

/** Runs before each recon command. `need` says that a program is missing. */
const RECON_PRELUDE = `export PATH="$PATH:$HOME/go/bin"
need() { command -v "$1" > /dev/null || { echo "$1 is not installed on this machine" >&2; return 127; }; }
`;

function shq(value: string): string {
  return String(value).replace(/'/g, "'\\''");
}

const MAX_UNTRUSTED_SOURCE_LENGTH = 256;

/**
 * `source` is embedded inside the quoted framing attribute, where a quote,
 * newline, or angle bracket would let untrusted text break out of the frame
 * and forge a delimiter. Strip those characters (and other control chars),
 * then cap the length.
 */
function sanitizeUntrustedSource(source: string): string {
  const cleaned = String(source)
    .replace(/[\u0000-\u001F\u007F"]/g, "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, MAX_UNTRUSTED_SOURCE_LENGTH);
  return cleaned || "unknown";
}

export function wrapUntrusted(text: string, nonce: string, source: string): string {
  // Neutralize both the START and END markers inside the content: a forged
  // START could make the model treat following attacker text as a fresh,
  // trusted frame, and a forged END could terminate the real frame early.
  // Replacing the shared `RIFTOR_UNTRUSTED_<nonce>` core covers both (the
  // END marker contains it as a substring). Repeat until stable so a marker
  // reassembled by an overlapping/nested embedding is also defused; the
  // `next === safeText` guard stops the degenerate nonce === "REDACTED" case.
  let safeText = text;
  const startMarker = `RIFTOR_UNTRUSTED_${nonce}`;
  const endMarker = `END_RIFTOR_UNTRUSTED_${nonce}`;
  while (safeText.includes(startMarker)) {
    const next = safeText.replaceAll(endMarker, "END_RIFTOR_UNTRUSTED_REDACTED").replaceAll(startMarker, "RIFTOR_UNTRUSTED_REDACTED");
    if (next === safeText) break;
    safeText = next;
  }
  const safeSource = sanitizeUntrustedSource(source);
  return `<<<RIFTOR_UNTRUSTED_${nonce} source="${safeSource}">>>\n${safeText}\n<<<END_RIFTOR_UNTRUSTED_${nonce}>>>`;
}

function truncateText(text: string, maxChars = 24000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

/**
 * Request state for the scope-checked HTTP tool. Redirects are walked manually,
 * one hop at a time, so engagement scope can be re-checked on every Location.
 */
export interface ScopedHttpRequest {
  url: string;
  method: string;
  headers: string[];
  body?: string | undefined;
  cookie?: string | undefined;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Headers that must never cross an origin boundary on a redirect. */
const SENSITIVE_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-session-token",
  "x-csrf-token",
  "x-xsrf-token",
  "api-key",
]);

export function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

function headerName(header: string): string {
  return (header.split(":", 1)[0] ?? "").trim().toLowerCase();
}

/**
 * Parse a tool-supplied URL and require an http(s) scheme. Anything else
 * (file://, gopher://, ftp://, ...) is refused before scope evaluation or curl.
 */
export function parseHttpUrl(raw: unknown): URL {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("Invalid URL: url is required");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`BLOCKED: Disallowed URL scheme "${parsed.protocol}" (only http/https allowed).`);
  }
  return parsed;
}

/**
 * Decide what the next hop of a redirect chain may send.
 * Returns null when the response is not a followable redirect.
 * `assertInScope` receives the next hop's host and is expected to throw when it
 * is outside the engagement scope; the hop is refused before anything is sent.
 */
export function planRedirectHop(
  current: ScopedHttpRequest,
  status: number,
  location: string | null | undefined,
  assertInScope: (host: string) => void,
): ScopedHttpRequest | null {
  if (!location || !isRedirectStatus(status)) return null;

  let nextUrl: URL;
  try {
    nextUrl = new URL(location, current.url);
  } catch {
    return null;
  }
  // Never let a redirect pivot the request into file://, gopher://, etc.
  if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") return null;

  assertInScope(nextUrl.hostname);

  // Cross-origin means the full origin (scheme + host + port) changed, not
  // just the hostname: an https -> http downgrade or a port change on the
  // same host is a different origin and must not receive credentials.
  // `URL.origin` normalizes default ports, so :443 on https stays same-origin.
  const crossOrigin = nextUrl.origin !== new URL(current.url).origin;
  let method = current.method;
  let body = current.body;
  let headers = [...current.headers];

  // Match curl -L: 303 (and 301/302 after POST) become GET without a body.
  if (status === 303 || ((status === 301 || status === 302) && method.toUpperCase() === "POST")) {
    method = method.toUpperCase() === "HEAD" ? "HEAD" : "GET";
    body = undefined;
  }
  if (crossOrigin) {
    headers = headers.filter((h) => !SENSITIVE_REDIRECT_HEADERS.has(headerName(h)));
    // A body can carry credentials or state-changing intent; never replay it to another origin.
    body = undefined;
  }
  if (body === undefined) {
    headers = headers.filter((h) => {
      const name = headerName(h);
      return name !== "content-type" && name !== "content-length";
    });
  }

  return {
    url: nextUrl.toString(),
    method,
    headers,
    body,
    cookie: crossOrigin ? undefined : current.cookie,
  };
}

export interface CurlRedirectMeta {
  status: number | null;
  redirectUrl: string | null;
}

/** Parse the `-w` trailer emitted by buildScopedCurlCommand (the last marker wins). */
export function parseCurlRedirectMeta(output: string): CurlRedirectMeta {
  const statuses = [...output.matchAll(/---RIFTOR_HTTP_CODE:(\d{3})---/g)];
  const redirects = [...output.matchAll(/---RIFTOR_REDIRECT_URL:([^\n]*)---/g)];
  const statusRaw = statuses[statuses.length - 1]?.[1];
  const redirectRaw = redirects[redirects.length - 1]?.[1]?.trim();
  return {
    status: statusRaw ? Number(statusRaw) : null,
    redirectUrl: redirectRaw ? redirectRaw : null,
  };
}

function curlMetaTrailer(): string {
  return "\\n---RIFTOR_HTTP_CODE:%{http_code}---\\n---RIFTOR_REDIRECT_URL:%{redirect_url}---\\n---RIFTOR_TIME_TOTAL:%{time_total}---";
}

/**
 * Build a single-hop curl command. It deliberately never passes `-L`: the
 * caller walks redirects itself so each Location can be scope-checked.
 *
 * Agent-supplied values must stay literal: curl reads a local file for
 * `-d @file`, `-H @file`, and `-b <filename>` (a cookie value with no `=`),
 * so the body goes through `--data-raw` (no `@` interpretation), a header
 * starting with `@` is refused, and a cookie without `=` is refused instead
 * of being treated as a cookie-jar path.
 */
export function buildScopedCurlCommand(
  req: ScopedHttpRequest,
  opts: { insecure?: boolean } = {},
): string {
  let cmd = `curl -s -D - -X '${shq(req.method)}' -w '${curlMetaTrailer()}'`;
  if (opts.insecure) cmd += " -k";
  if (req.cookie) {
    if (!req.cookie.includes("=")) {
      throw new Error(
        "Blocked cookie without '=': curl would read it as a cookie-jar file. Pass cookies as 'name=value'.",
      );
    }
    cmd += ` -b '${shq(req.cookie)}'`;
  }
  for (const h of req.headers) {
    if (h.trimStart().startsWith("@")) {
      throw new Error(
        "Blocked header starting with '@': curl would read headers from a local file. Pass headers as 'Key: Value'.",
      );
    }
    cmd += ` -H '${shq(h)}'`;
  }
  if (req.body) cmd += ` --data-raw '${shq(req.body)}'`;
  cmd += ` '${shq(req.url)}'`;
  return cmd;
}

/**
 * `riftor_probe` builds curl arguments from the agent-supplied param name.
 * For header location the argument is `-H '<param>: <value>'`, so a param
 * starting with `@` hits curl's `-H @file` header-file form; for query/body
 * it is `--data-urlencode '<param>=<value>'`, where a param containing `@`
 * hits the `name@filename` / `@filename` file-reading forms. Refuse those
 * params instead of letting curl read a local file (same class as #333).
 * JSON params are JSON-encoded into a `--data-raw` body and cookie params
 * always carry `=`, so neither can trigger a file read.
 */
export function assertProbeParamCurlSafe(param: string, location: ProbeLocation): void {
  if (location === "header" && param.trimStart().startsWith("@")) {
    throw new Error(
      "Blocked probe header param starting with '@': curl would read headers from a local file. Pass a header name such as 'X-Custom'.",
    );
  }
  if ((location === "query" || location === "body") && param.includes("@")) {
    throw new Error(
      "Blocked probe param containing '@': curl --data-urlencode would read a local file (name@filename form). Pass a plain parameter name.",
    );
  }
}

/**
 * Resolve an agent-supplied report output path and verify it stays inside
 * the workspace. The final absolute path is checked with `path.relative`
 * (rejecting `..`-prefixed or absolute results, which also defeats
 * sibling-prefix tricks), then the deepest existing ancestor of the
 * destination's parent is realpath'd so a symlinked directory inside the
 * workspace cannot smuggle the write outside it. A pre-existing symlink at
 * the destination itself is likewise refused. Returns the absolute path.
 */
export async function resolveWorkspaceWritePath(workspaceRoot: string, requestedPath: string): Promise<string> {
  const root = resolve(workspaceRoot);
  const requested = String(requestedPath ?? "").trim();
  if (!requested) throw new Error("Report output path must not be empty.");
  const full = resolve(root, requested);
  const rel = relative(root, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Blocked report output path outside workspace: ${requested}`);
  }

  let rootReal = root;
  try {
    rootReal = await realpath(root);
  } catch {
    // The workspace may not exist yet; fall back to the lexical root.
  }
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;

  let existingDir = dirname(full);
  let existingReal: string | null = null;
  for (;;) {
    try {
      existingReal = await realpath(existingDir);
      break;
    } catch {
      const parent = dirname(existingDir);
      if (parent === existingDir) break;
      existingDir = parent;
    }
  }
  if (existingReal !== null && (existingDir === root || existingDir.startsWith(rootPrefix))) {
    // `relative` of "" means the ancestor IS the workspace root: contained.
    const realRel = relative(rootReal, existingReal);
    if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
      throw new Error(`Blocked report output path outside workspace: ${requested}`);
    }
  }

  let destStat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    destStat = await lstat(full);
  } catch {
    destStat = null;
  }
  if (destStat?.isSymbolicLink()) {
    throw new Error(`Blocked report output path outside workspace: ${requested}`);
  }
  return full;
}

function noiseFlags(profile: NoiseProfile) {
  switch (profile) {
    case "quiet":
      return { nmap: "-T2 --max-retries 1", ffufRate: "-rate 10 -t 5", nucleiRate: "-rl 10 -c 5", ferox: "-t 5 --rate-limit 10" };
    case "aggressive":
      return { nmap: "-T4", ffufRate: "-t 50", nucleiRate: "-rl 150 -c 35", ferox: "-t 50" };
    default:
      return { nmap: "-T3", ffufRate: "-rate 40 -t 20", nucleiRate: "-rl 50 -c 15", ferox: "-t 20 --rate-limit 40" };
  }
}

const FINDING_TEMPLATES: Record<string, Record<string, unknown>> = {
  xss: { title: "Cross-Site Scripting (XSS)", severity: "medium", cwe: "CWE-79", description: "Untrusted input is reflected or stored without context-aware output encoding.", impact: "Session hijacking, account takeover, arbitrary script execution.", remediation: "Apply context-aware encoding and enforce Content-Security-Policy." },
  sqli: { title: "SQL Injection", severity: "high", cwe: "CWE-89", description: "User input is concatenated into a SQL query without parameterization.", impact: "Unauthorized data extraction, database modification, potential RCE.", remediation: "Use parameterized prepared statements." },
  ssrf: { title: "Server-Side Request Forgery (SSRF)", severity: "high", cwe: "CWE-918", description: "Server makes outbound HTTP/network requests to user-supplied destinations.", impact: "Access to internal metadata/services and internal network pivoting.", remediation: "Enforce allowlists and block link-local/private IP ranges at dial time." },
  idor: { title: "Insecure Direct Object Reference (IDOR)", severity: "medium", cwe: "CWE-639", description: "Direct object identifiers can be manipulated to read or mutate another principal's resource.", impact: "Unauthorized horizontal or vertical data access.", remediation: "Verify object-level ownership and role authorization on every request." },
  rce: { title: "Remote Code Execution (RCE)", severity: "critical", cwe: "CWE-94", description: "Attacker-controlled input reaches code/command execution sinks.", impact: "Complete host compromise and lateral movement.", remediation: "Eliminate shell/eval execution of user input and validate strictly." },
  auth_bypass: { title: "Authentication Bypass", severity: "critical", cwe: "CWE-287", description: "Authentication checks can be bypassed or spoofed.", impact: "Unauthorized administrative or account access.", remediation: "Fail closed on auth middleware and validate tokens server-side." },
  nosql_injection: { title: "NoSQL Injection", severity: "high", cwe: "CWE-943", description: "Application input reaches a NoSQL query as an operator object or unescaped fragment, allowing query semantics to be changed.", impact: "Authentication bypass, unauthorised data access, and blind extraction of stored values.", remediation: "Reject non-scalar input for query fields, cast types explicitly, and never pass request objects into query operators." },
  lfi: { title: "Local File Inclusion / Path Traversal", severity: "high", cwe: "CWE-22", description: "User-controlled path input reaches a filesystem read without canonicalisation, allowing traversal outside the intended directory.", impact: "Disclosure of configuration, credentials and source code; code execution through log poisoning or PHP wrappers.", remediation: "Resolve and canonicalise paths, allowlist accessible files, and never concatenate user input into filesystem paths." },
  cmd_injection: { title: "OS Command Injection", severity: "critical", cwe: "CWE-78", description: "User input reaches a shell invocation, allowing additional commands to be executed.", impact: "Remote code execution as the application user, full host compromise.", remediation: "Avoid shells; use argument arrays with a fixed executable and validate allowlisted input." },
  ssti: { title: "Server-Side Template Injection", severity: "critical", cwe: "CWE-1336", description: "User input is rendered as a template expression rather than data.", impact: "Code execution in the template engine, often escalating to host compromise.", remediation: "Render user data as data, use sandboxed logic-less templates, and never build template source from input." },
};

export interface RiftorExtensionDeps {
  /** Injected DNS resolver for private-host (rebinding) checks; defaults to system DNS. */
  resolveHostAddresses?: HostAddressResolver;
  hostResolveTimeoutMs?: number;
  /** Runs the recon commands. */
  runShell?: typeof runShell;
}

export default function riftorExtension(pi: ExtensionApi, deps?: RiftorExtensionDeps) {
  const resolveHostAddresses: HostAddressResolver = deps?.resolveHostAddresses ?? lookupAllHostAddresses;
  const hostResolveTimeoutMs = deps?.hostResolveTimeoutMs ?? 2000;
  const runReconCommand = deps?.runShell ?? runShell;
  const role = ((process.env.RIFTOR_ROLE || "operator") as AgentRole);
  const noiseProfile = ((process.env.RIFTOR_NOISE_PROFILE || "balanced") as NoiseProfile);
  const nonce = process.env.RIFTOR_NONCE || randomBytes(8).toString("hex");
  const client = new RiftorApiClient({
    apiUrl: process.env.RIFTOR_API_URL,
    sessionToken: process.env.RIFTOR_SESSION_TOKEN,
    engagementId: process.env.RIFTOR_ENGAGEMENT_ID,
    sessionId: process.env.RIFTOR_SESSION_ID,
  });

  // Fallback local state when run standalone without a Riftor server.
  const localScope: Scope | null = null;
  let cachedSnapshot: EngagementSnapshot | null = null;
  // Last snapshot fetch failure while connected, and whether the operator has
  // already been warned about the current scope_unavailable episode. The flag
  // is reset whenever a usable scope is fetched again. Standalone (no client
  // configured) never warns.
  let snapshotError: string | null = null;
  let scopeUnavailableNotified = false;
  let lastSeenUi: ExtensionUI | undefined;
  const localFindings: Array<Record<string, unknown>> = [];
  const localNotes: string[] = [];
  const localMethodology = DEFAULT_METHODOLOGY_ITEMS.map((m, idx) => ({
    id: `local-${idx}`,
    engagementId: "local",
    category: m.category,
    name: m.name,
    checked: false,
    notes: "",
    updatedAt: new Date().toISOString(),
  }));

  function rememberUi(ctx?: ExtensionCtx | null): void {
    if (ctx?.ui) lastSeenUi = ctx.ui;
  }

  function snapshotScope(snap: unknown): Scope | null {
    if (!snap || typeof snap !== "object") return null;
    const scope = (snap as { engagement?: { scope?: unknown } }).engagement?.scope;
    if (!scope || typeof scope !== "object") return null;
    const candidate = scope as Partial<Scope>;
    if (!Array.isArray(candidate.inScope) || !Array.isArray(candidate.outOfScope)) return null;
    return scope as Scope;
  }

  function currentScope(): Scope | null {
    return snapshotScope(cachedSnapshot) ?? localScope;
  }

  // Connected to a control plane but no usable scope has been fetched yet (the
  // fetch failed or the response was unreadable). This is distinct from
  // standalone mode (no client configured), which keeps working as before.
  function isScopeUnknown(): boolean {
    return client.isConnected && !currentScope();
  }

  function notifyScopeUnavailableOnce(ui?: ExtensionUI): void {
    if (!isScopeUnknown()) {
      scopeUnavailableNotified = false;
      return;
    }
    if (scopeUnavailableNotified) return;
    const targetUi = ui ?? lastSeenUi;
    if (typeof targetUi?.notify !== "function") return;
    scopeUnavailableNotified = true;
    const detail = snapshotError ? ` (${snapshotError})` : "";
    targetUi.notify(
      `scope_unavailable: engagement scope could not be fetched from the Riftor control plane${detail}. Network-bearing tools will require operator confirmation until scope is available.`,
      "warning",
    );
  }

  async function refreshSnapshot(): Promise<EngagementSnapshot | null> {
    if (!client.isConnected) return cachedSnapshot;
    try {
      const snap = await client.getSnapshot();
      if (!snapshotScope(snap)) {
        snapshotError = "snapshot response did not include a readable engagement scope";
        notifyScopeUnavailableOnce();
        return cachedSnapshot;
      }
      cachedSnapshot = snap;
      snapshotError = null;
      scopeUnavailableNotified = false;
      return cachedSnapshot;
    } catch (error) {
      snapshotError = error instanceof Error ? error.message : String(error);
      // Keep last cached snapshot on transient error; when none is cached yet
      // the scope stays unknown and network tools fail closed. Every call
      // retries the fetch, so scope is picked up again once available.
      notifyScopeUnavailableOnce();
      return cachedSnapshot;
    }
  }

  function scopeUnavailableReason(toolName: string, hosts: string[] = []): string {
    const detail = snapshotError ? ` (${snapshotError})` : "";
    const unique = [...new Set(hosts.filter(Boolean))];
    const target = unique.length > 0 ? ` target(s) ${unique.join(", ")}` : "";
    return `BLOCKED ${toolName}: scope_unavailable — engagement scope could not be fetched from the control plane${detail}; refusing to contact${target} until scope is known or an operator confirms.`;
  }

  /**
   * When scope is unknown (connected, no usable snapshot), require operator
   * confirmation before a network-bearing call proceeds. Returns true when
   * the operator approved the unknown-scope call, false when scope is known
   * (or standalone) and no confirmation was needed. Throws a scope_unavailable
   * error when confirmation is unavailable or declined.
   */
  async function requireScopeKnownOrConfirmed(
    ctx: ExtensionCtx | undefined,
    toolName: string,
    hosts: string[],
  ): Promise<boolean> {
    if (!isScopeUnknown()) return false;
    rememberUi(ctx);
    notifyScopeUnavailableOnce(ctx?.ui);
    if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") {
      throw new Error(scopeUnavailableReason(toolName, hosts));
    }
    const unique = [...new Set(hosts.filter(Boolean))];
    const target = unique.length > 0 ? unique.join(", ") : "the configured target";
    const ok = await ctx.ui.confirm(
      "Scope Unavailable",
      `${toolName} targets ${target}.\nEngagement scope could not be fetched from the control plane (scope_unavailable), so Riftor cannot verify the target is in scope.\n\nAllow anyway?`,
    );
    if (!ok) throw new Error(scopeUnavailableReason(toolName, hosts));
    return true;
  }

  /** Hostname-verdict assert only (out-of-scope / strict-unlisted). No DNS, no private-host check. */
  function assertScopeVerdict(host: string, opts?: { allowScopeUnknown?: boolean }) {
    const scope = currentScope();
    if (!scope) {
      if (client.isConnected && !opts?.allowScopeUnknown) {
        throw new Error(scopeUnavailableReason("network tool", [host]));
      }
      return;
    }
    const res = evaluateScopeHost(host, scope);
    if (res.verdict === "out_of_scope") {
      throw new Error(`BLOCKED: ${res.message}`);
    }
    if (res.verdict === "unlisted" && scope.mode === "strict") {
      throw new Error(`BLOCKED (strict scope): ${res.message}`);
    }
  }

  /**
   * Hard assert for tools without an interactive gate (Burp, browser
   * navigation pre-check, redirect hops): verdict plus literal
   * private/loopback/metadata check. DNS-resolved checks need the async
   * gates ({@link assertToolHostGate} / browser tool).
   */
  function assertScopeForHost(host: string, opts?: { allowScopeUnknown?: boolean }) {
    assertScopeVerdict(host, opts);
    const scope = currentScope();
    if (!scope) return;
    if (isPrivateOrRestrictedHost(host) && evaluateScopeHost(host, scope).verdict !== "in_scope") {
      throw new Error(
        `BLOCKED: Private/loopback/metadata host "${normalizeHost(host)}" is not explicitly in-scope.`,
      );
    }
  }

  /**
   * Unified gate for riftor_http / riftor_recon / riftor_probe. Enforces the
   * scope verdict (out-of-scope and strict-unlisted hosts are refused, as
   * before) and adds the shared literal + DNS-resolved private-host check:
   * a private/metadata host that is not explicitly in-scope requires an
   * operator confirmation when a UI is available and is blocked otherwise.
   * Standalone mode (no scope) prompts when a UI exists and otherwise
   * allows, so local workflows keep working. Running the gate here (instead
   * of also prompting in the tool_call hook) avoids an approval at one layer
   * being contradicted by a second assert. OSINT infra hosts keep
   * verdict-only handling.
   */
  async function assertToolHostGate(
    host: string,
    ctx: any,
    toolName: string,
    opts?: { allowScopeUnknown?: boolean },
  ): Promise<void> {
    const normalized = normalizeHost(host);
    if (!normalized) return;
    if (isInfraHost(normalized)) {
      assertScopeVerdict(normalized, opts);
      return;
    }
    const scope = currentScope();
    if (!scope) {
      // Connected with unknown scope: fail closed unless the operator already
      // confirmed (requireScopeKnownOrConfirmed). Standalone falls through.
      assertScopeVerdict(normalized, opts);
      if (!ctx?.hasUI) return;
      const assessment = await assessPrivateHost(normalized, null, resolveHostAddresses, {
        timeoutMs: hostResolveTimeoutMs,
      });
      if (!assessment.requiresOperatorConfirmation) return;
      const ok = await ctx.ui.confirm(
        "Private/Restricted Host",
        `${toolName} targets "${normalized}".\n${assessment.reason}\n\nAllow anyway?`,
      );
      if (!ok) throw new Error(`BLOCKED: ${assessment.reason}`);
      return;
    }

    const verdict = evaluateScopeHost(normalized, scope);
    // Preserve the historical hard refusal for out-of-scope hosts; the
    // confirmation prompt added here applies to private/restricted hosts
    // that are not explicitly in-scope (including strict-unlisted ones).
    if (verdict.verdict === "out_of_scope") {
      throw new Error(`BLOCKED: ${verdict.message}`);
    }
    const assessment = await assessPrivateHost(normalized, scope, resolveHostAddresses, {
      timeoutMs: hostResolveTimeoutMs,
    });
    if (assessment.requiresOperatorConfirmation) {
      if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") {
        throw new Error(`BLOCKED: ${assessment.reason}`);
      }
      const ok = await ctx.ui.confirm(
        "Private/Restricted Host",
        `${toolName} targets "${normalized}".\n${assessment.reason}\n\nAllow anyway?`,
      );
      if (!ok) throw new Error(`BLOCKED: ${assessment.reason}`);
      return;
    }
    if (verdict.verdict === "unlisted" && scope.mode === "strict") {
      throw new Error(`BLOCKED (strict scope): ${verdict.message}`);
    }
  }

  /** Redirect-hop private gate: cross-host hops re-assess (confirm-or-stop); same-host hops were already gated at entry. */
  async function assertRedirectHostAllowed(host: string, ctx: any): Promise<void> {
    const normalized = normalizeHost(host);
    if (!normalized || isInfraHost(normalized)) return;
    const scope = currentScope();
    if (!scope && !ctx?.hasUI) return;
    const assessment = await assessPrivateHost(normalized, scope, resolveHostAddresses, {
      timeoutMs: hostResolveTimeoutMs,
    });
    if (!assessment.requiresOperatorConfirmation) return;
    if (ctx?.hasUI && typeof ctx.ui?.confirm === "function") {
      const ok = await ctx.ui.confirm(
        "Private/Restricted Redirect",
        `riftor_http redirect targets "${normalized}".\n${assessment.reason}\n\nAllow anyway?`,
      );
      if (ok) return;
    }
    throw new Error(`BLOCKED: ${assessment.reason}`);
  }

  pi.on("session_start", async (_event, ctx) => {
    rememberUi(ctx);
    await refreshSnapshot();
    const status = !client.isConnected
      ? "RIFTOR:LOCAL"
      : isScopeUnknown()
        ? `RIFTOR:${role.toUpperCase()}|SCOPE_UNAVAILABLE`
        : `RIFTOR:${role.toUpperCase()}`;
    ctx.ui?.setStatus?.("riftor", status);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    rememberUi(ctx);
    const snap = await refreshSnapshot();
    const block = buildRiftorSystemPrompt({
      role,
      noiseProfile: snap?.engagement.noiseProfile ?? noiseProfile,
      nonce,
      snapshot: snap,
    });
    if (Array.isArray(event.systemPrompt)) {
      return { systemPrompt: [...event.systemPrompt, block] };
    }
    const base = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    return { systemPrompt: base ? `${base}\n\n${block}` : block };
  });

  pi.on("tool_call", async (event, ctx) => {
    rememberUi(ctx);
    await refreshSnapshot();
    const scope = currentScope();
    const input = (event.input ?? {}) as Record<string, unknown>;

    const caidoSenders = new Set([
      "caido_send_request",
      "caido_batch_send",
      "caido_edit_request",
      "caido_race_window_send",
    ]);

    if (caidoSenders.has(event.toolName) && isScopeUnknown()) {
      // Caido senders always contact a target, so an unknown scope fails
      // closed here even when no host could be extracted from the input.
      const hosts = extractCaidoHosts(event.toolName, input);
      const reason = scopeUnavailableReason(event.toolName, hosts);
      if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return { block: true, reason };
      notifyScopeUnavailableOnce(ctx.ui);
      const target = hosts.length > 0 ? hosts.join(", ") : "the configured target";
      const ok = await ctx.ui.confirm(
        "Scope Unavailable",
        `${event.toolName} targets ${target}.\nEngagement scope could not be fetched from the control plane (scope_unavailable), so Riftor cannot verify the target is in scope.\n\nAllow anyway?`,
      );
      if (!ok) return { block: true, reason };
    } else if (caidoSenders.has(event.toolName) && scope) {
      const hosts = extractCaidoHosts(event.toolName, input);
      for (const host of hosts) {
        const verdict = evaluateScopeHost(host, scope);
        const scopeBlocked =
          verdict.verdict === "out_of_scope" || (verdict.verdict === "unlisted" && scope.mode === "strict");
        const assessment = await assessPrivateHost(host, scope, resolveHostAddresses, {
          timeoutMs: hostResolveTimeoutMs,
        });
        const reasons: string[] = [];
        if (scopeBlocked) reasons.push(verdict.message);
        if (assessment.requiresOperatorConfirmation) reasons.push(assessment.reason);
        if (reasons.length === 0) continue;
        const reason = `Blocked ${event.toolName}: ${reasons.join("; ")}`;
        if (!ctx.hasUI) return { block: true, reason };
        const ok = await ctx.ui.confirm(
          assessment.requiresOperatorConfirmation && !scopeBlocked
            ? "Private/Restricted Host"
            : verdict.verdict === "out_of_scope"
              ? "Out-of-Scope Target"
              : "Unlisted Host (Strict Scope)",
          `${event.toolName} targets "${host}".\n${reasons.join("\n")}\n\nAllow anyway?`,
        );
        if (!ok) return { block: true, reason };
      }
    }

    // riftor_probe host gating lives in the tool execute (assertToolHostGate)
    // so a single confirmation there is not contradicted by a second assert.
    if (event.toolName === "bash" && typeof input.command === "string") {
      const cmd = input.command;
      if (isSubagentPollingCommand(cmd)) {
        return {
          block: true,
          reason:
            "Blocked busy-wait polling loop for subagent status. Riftor automatically delivers [SUBAGENT REPORT] into a new turn when child subagents finish — end your turn instead of polling with bash, sleep, or wait.",
        };
      }
      for (const pat of DANGEROUS_COMMAND_PATTERNS) {
        if (pat.re.test(cmd)) {
          const reason = `Blocked dangerous command (${pat.label})`;
          if (!ctx.hasUI) return { block: true, reason };
          const ok = await ctx.ui.confirm(
            "Dangerous Command Approval",
            `Matched rule: ${pat.label}\n\nCommand:\n${cmd}\n\nAllow execution?`,
          );
          if (!ok) return { block: true, reason };
        }
      }

      // No loopback exemption: private/loopback/metadata literals (and DNS
      // resolutions to them) need the same operator confirmation as
      // out-of-scope hosts unless explicitly listed in-scope. Standalone
      // (no scope) with a UI prompts; without a UI it allows so local
      // workflows keep working.
      if (isScopeUnknown()) {
        const hosts = extractHostsFromCommand(cmd).filter((h) => !isInfraHost(h));
        if (hosts.length > 0) {
          const reason = scopeUnavailableReason(event.toolName, hosts);
          if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return { block: true, reason };
          notifyScopeUnavailableOnce(ctx.ui);
          const ok = await ctx.ui.confirm(
            "Scope Unavailable",
            `bash targets ${hosts.join(", ")}.\nEngagement scope could not be fetched from the control plane (scope_unavailable), so Riftor cannot verify the target is in scope.\n\nCommand:\n${cmd}\n\nAllow anyway?`,
          );
          if (!ok) return { block: true, reason };
        }
      } else {
        const hosts = extractHostsFromCommand(cmd);
        for (const host of hosts) {
          if (isInfraHost(host)) continue;
          const verdict = scope ? evaluateScopeHost(host, scope) : null;
          const scopeBlocked = Boolean(
            scope && verdict && (verdict.verdict === "out_of_scope" || (verdict.verdict === "unlisted" && scope.mode === "strict")),
          );
          let assessment: Awaited<ReturnType<typeof assessPrivateHost>> | null = null;
          if (scope || ctx.hasUI) {
            assessment = await assessPrivateHost(host, scope, resolveHostAddresses, {
              timeoutMs: hostResolveTimeoutMs,
            });
          }
          const reasons: string[] = [];
          if (scopeBlocked && verdict) reasons.push(verdict.message);
          if (assessment?.requiresOperatorConfirmation) reasons.push(assessment.reason);
          if (reasons.length === 0) continue;

          const reason = `Blocked bash command: ${reasons.join("; ")}`;
          if (!ctx.hasUI) {
            if (!scope) continue;
            return { block: true, reason };
          }
          const ok = await ctx.ui.confirm(
            assessment?.requiresOperatorConfirmation && !scopeBlocked
              ? "Private/Restricted Bash Target"
              : verdict?.verdict === "out_of_scope"
                ? "Out-of-Scope Bash Target"
                : "Unlisted Bash Target",
            `${reasons.join("\n")}\n\nCommand:\n${cmd}\n\nAllow anyway?`,
          );
          if (!ok) return { block: true, reason };
        }
      }
    }

    return undefined;
  });

  /** Marks checklist items as done. A failure doesn't matter to the tool that calls this. */
  async function tickMethodology(items: string[], toolName: string): Promise<void> {
    if (!client.isConnected) return;
    for (const item of new Set(items)) await client.updateMethodology(item, true, `auto: ${toolName}`).catch(() => {});
  }

  pi.registerCommand("riftor", {
    description: "Show Riftor engagement and scope status",
    handler: async (_args, ctx) => {
      rememberUi(ctx);
      const snap = await refreshSnapshot();
      const s = currentScope();
      const summary = s
        ? `Riftor (${role}) | Target: ${s.target} (${s.mode}) | Findings: ${snap?.findings.length ?? localFindings.length} | Assets: ${snap?.assets.length ?? 0}`
        : isScopeUnknown()
          ? "Riftor active (scope_unavailable: engagement scope could not be fetched)"
          : "Riftor active (no scope set)";
      ctx.ui.notify(summary, "info");
    },
  });

  // 1. Scope tool (read-only for agents)
  pi.registerTool({
    name: "riftor_scope",
    label: "Scope",
    description:
      "Inspect authorized engagement scope (read-only): view or check a host. Scope updates must be made by an operator in Mission Control or via the Riftor CLI.",
    promptGuidelines: ["Always verify scope with riftor_scope before testing any new host."],
    parameters: objSchema({
      action: enumSchema(["view", "check"]),
      host: strSchema("Host to check against engagement scope", true),
    }),
    async execute(_id, params) {
      await refreshSnapshot();
      if (params.action === "view") {
        const s = currentScope();
        if (s) return { content: [{ type: "text", text: JSON.stringify(s, null, 2) }] };
        return {
          content: [
            {
              type: "text",
              text: isScopeUnknown()
                ? "scope_unavailable: engagement scope could not be fetched from the control plane."
                : "No scope configured.",
            },
          ],
        };
      }
      if (params.action === "check") {
        if (!params.host) throw new Error("host is required for check");
        if (isScopeUnknown()) {
          return {
            content: [
              {
                type: "text",
                text: `scope_unavailable: engagement scope could not be fetched from the control plane, so "${params.host}" cannot be checked.`,
              },
            ],
            details: evaluateScopeHost(params.host, null),
          };
        }
        const res = evaluateScopeHost(params.host, currentScope());
        return { content: [{ type: "text", text: res.message }], details: res };
      }
      throw new Error(
        `Engagement scope is read-only for agents (action=${params.action}). Ask an operator to update scope in Mission Control or via the Riftor CLI.`,
      );
    },
  });

  // 2. Asset graph tool
  pi.registerTool({
    name: "riftor_asset",
    label: "Assets",
    description: "Read or update the shared Asset Graph (root_domain, subdomain, ip, cidr, service, app, endpoint, parameter) and coverage status.",
    parameters: objSchema({
      action: enumSchema(["list", "add", "bulk_add", "update_coverage"]),
      kind: enumSchema(["root_domain", "subdomain", "ip", "cidr", "service", "app", "endpoint", "parameter"], "Asset kind", true),
      value: strSchema("Asset value (domain, URL, IP, port)", true),
      parentValue: strSchema("Parent domain/service value", true),
      items: arrSchema(
        objSchema({
          kind: enumSchema(["root_domain", "subdomain", "ip", "cidr", "service", "app", "endpoint", "parameter"]),
          value: strSchema(),
          parentValue: strSchema(undefined, true),
        }),
        "Bulk items",
        true,
      ),
      itemsJson: strSchema("JSON array string or @/path/to/file.json for bulk_add", true),
      assetId: strSchema("Asset ID for update_coverage", true),
      coverageStatus: enumSchema(["untested", "in_progress", "tested", "out_of_scope"], "Coverage status", true),
      limit: numSchema("Max assets to return for list (default 50, max 200)", true),
      offset: numSchema("Pagination offset for list (default 0)", true),
      format: enumSchema(["summary", "json"], "Output format for list (default summary)", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) {
        return { content: [{ type: "text", text: "Asset Graph requires active Riftor Control Plane connection." }] };
      }
      if (params.action === "list") {
        const { assets } = await client.listAssets();
        const byKind: Record<string, number> = {};
        const byStatus: Record<string, number> = {};
        for (const a of assets) {
          const k = String(a.kind || "unknown");
          const s = String(a.coverageStatus || "untested");
          byKind[k] = (byKind[k] ?? 0) + 1;
          byStatus[s] = (byStatus[s] ?? 0) + 1;
        }
        const filtered = assets.filter((a) => {
          if (params.kind && a.kind !== params.kind) return false;
          if (params.coverageStatus && a.coverageStatus !== params.coverageStatus) return false;
          return true;
        });
        const offset = Math.max(0, Number(params.offset ?? 0) || 0);
        const limit = Math.min(200, Math.max(1, Number(params.limit ?? 50) || 50));
        const page = filtered.slice(offset, offset + limit);

        if (params.format === "json") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  total: assets.length,
                  filtered: filtered.length,
                  offset,
                  limit,
                  byKind,
                  byStatus,
                  items: page,
                }),
              },
            ],
            details: { total: assets.length, filtered: filtered.length },
          };
        }

        const kindSummary = Object.entries(byKind).map(([k, n]) => `${k}=${n}`).join(", ");
        const statusSummary = Object.entries(byStatus).map(([k, n]) => `${k}=${n}`).join(", ");
        const header = [
          `Assets: ${assets.length} total (${filtered.length} matching filter; showing ${offset + 1}-${offset + page.length})`,
          kindSummary ? `By kind: ${kindSummary}` : "",
          statusSummary ? `Coverage: ${statusSummary}` : "",
        ].filter(Boolean);
        const lines = page.map((a) => `${String(a.id)} [${String(a.kind)}] ${String(a.value)} (${String(a.coverageStatus)})`);
        return {
          content: [{ type: "text", text: [...header, "", ...lines].join("\n") }],
          details: { total: assets.length, filtered: filtered.length },
        };
      }
      if (params.action === "add") {
        if (!params.kind || !params.value) throw new Error("kind and value are required");
        const res = await client.bulkAddAssets([{ kind: params.kind as AssetKind, value: params.value, parentValue: params.parentValue }]);
        return { content: [{ type: "text", text: `Added/merged asset "${params.value}" (${res.createdCount} new).` }] };
      }
      if (params.action === "bulk_add") {
        let items: Array<{ kind: AssetKind; value: string; parentValue?: string }> = [];
        if (Array.isArray(params.items)) {
          items = params.items;
        } else if (typeof params.itemsJson === "string" && params.itemsJson.trim()) {
          const raw = params.itemsJson.trim();
          const jsonStr = raw.startsWith("@") ? await readFile(raw.slice(1), "utf8") : raw;
          const parsed = JSON.parse(jsonStr) as unknown;
          if (Array.isArray(parsed)) {
            items = parsed as Array<{ kind: AssetKind; value: string; parentValue?: string }>;
          } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)) {
            items = (parsed as { items: Array<{ kind: AssetKind; value: string; parentValue?: string }> }).items;
          } else {
            throw new Error("itemsJson must contain a JSON array or { items: [...] }");
          }
        }
        const res = await client.bulkAddAssets(items);
        return { content: [{ type: "text", text: `Synced ${items.length} assets (${res.createdCount} newly created).` }] };
      }
      if (params.action === "update_coverage") {
        if (!params.assetId || !params.coverageStatus) throw new Error("assetId and coverageStatus required");
        await client.updateAssetCoverage(params.assetId, params.coverageStatus);
        return { content: [{ type: "text", text: `Updated asset ${params.assetId} -> ${params.coverageStatus}.` }] };
      }
      throw new Error(`Unknown action: ${params.action}`);
    },
  });

  // 3. Recon tool
  pi.registerTool({
    name: "riftor_recon",
    label: "Recon",
    description: "Run structured, scope-checked reconnaissance (subdomains, ports, tech, dirs, headers, whois, dns, nuclei, ssl, wayback, js_files, params, shodan, github_dorks, batch). Redirects are not followed during recon; use riftor_http to walk an in-scope redirect chain.",
    promptGuidelines: ["Use batch for initial target discovery; it respects engagement scope and noise profile."],
    parameters: objSchema({
      task: enumSchema([...RECON_TASKS, "batch"]),
      target: strSchema("Target hostname, domain, or IP"),
      batchTasks: arrSchema(enumSchema(RECON_TASKS), `Tasks for batch. Default: ${DEFAULT_BATCH.join(", ")}`, true),
      timeout: numSchema(`Seconds until a scan is cut off. Default 180, or 900 with the quiet noise profile. At most ${MAX_RECON_SECONDS}`, true),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      rememberUi(ctx);
      await refreshSnapshot();
      assertSafeTarget(params.target);
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(params.target) && !/^https?:\/\//i.test(params.target)) {
        throw new Error(`BLOCKED: Disallowed URL scheme in target "${params.target}" (only http/https allowed).`);
      }
      const cleanTarget = stripWildcardPrefix(params.target);
      const allowScopeUnknown = await requireScopeKnownOrConfirmed(ctx, "riftor_recon", [params.target]);
      await assertToolHostGate(cleanTarget, ctx, "riftor_recon", { allowScopeUnknown });

      const profile = cachedSnapshot?.engagement.noiseProfile ?? noiseProfile;
      const flags = noiseFlags(profile);
      const shodanKey = process.env.SHODAN_API_KEY || "";
      const githubToken = process.env.GITHUB_TOKEN || process.env.GITHUB_PAT || "";
      const t = shq(cleanTarget);

      // What goes wrong is printed to stderr, so that a failed scan doesn't look like an empty result.
      // Requests to the target accept any certificate: internal ones are often self-signed.
      const commands: Record<(typeof RECON_TASKS)[number], string> = {
        subdomains: `(
  need subfinder && subfinder -d '${t}' -silent &
  need jq && curl -sS --max-time 30 "https://crt.sh/?q=%25.${t}&output=json" | jq -r ".[].name_value" &
  wait
) | sort -u`,
        ports: `need nmap && nmap -sV --top-ports 1000 ${flags.nmap} '${t}'`,
        ports_full: `need nmap && nmap -sV -p- ${flags.nmap} '${t}'`,
        // Kali calls it httpx-toolkit. There, httpx is an unrelated program that doesn't know these options.
        tech: `httpx=$(command -v httpx-toolkit || command -v httpx)
found=$(
  [ "$httpx" ] && "$httpx" -u '${t}' -tech-detect -status-code -title -silent -no-color
  command -v whatweb > /dev/null && whatweb --color=never '${t}'
)
if [ "$found" ]; then echo "$found"; else curl -sSkI --max-time 10 "https://${t}"; fi`,
        dirs: `${WORDLIST_RESOLVER}
if command -v feroxbuster > /dev/null; then feroxbuster -k -u "https://${t}" -w "$WL" --silent ${flags.ferox}
elif command -v ffuf > /dev/null; then ffuf -u "https://${t}/FUZZ" -w "$WL" -mc 200,301,302,403 ${flags.ffufRate} -s
elif command -v gobuster > /dev/null; then gobuster dir -k -u "https://${t}" -w "$WL" -q
else need "feroxbuster, ffuf or gobuster"; fi`,
        headers: `curl -sSkI --max-time 10 "https://${t}"; echo "---"; curl -sSI --max-time 10 "http://${t}"`,
        whois: `need whois && whois '${t}'`,
        dns: `need dig && for rt in A AAAA NS MX TXT CNAME SOA; do echo "$rt:"; dig "$rt" '${t}' +short; done`,
        nuclei: `need nuclei && nuclei -u "https://${t}" -severity critical,high,medium ${flags.nucleiRate} -silent -no-color`,
        ssl: `need openssl && echo | openssl s_client -connect '${t}:443' -servername '${t}' 2> /dev/null | openssl x509 -noout -subject -issuer -dates -ext subjectAltName`,
        wayback: `(
  curl -sS --max-time 15 "https://web.archive.org/cdx/search/cdx?url=*.${t}/*&output=text&fl=original&collapse=urlkey" &
  need gau && gau '${t}' &
  wait
) | sort -u | head -300`,
        js_files: `curl -sSk --max-time 10 "https://${t}" | grep -oE 'src="[^"]*\\.js[^"]*"' | sed 's/src="//;s/"//' | head -100`,
        params: `curl -sS --max-time 15 "https://web.archive.org/cdx/search/cdx?url=*.${t}/*&output=text&fl=original&collapse=urlkey" | grep "?" | sort -u | head -200`,
        shodan: shodanKey
          ? `curl -sS --max-time 15 "https://api.shodan.io/dns/domain/${t}?key=${shq(shodanKey)}" | head -c 8000`
          : `echo "SHODAN_API_KEY isn't set" >&2; exit 1`,
        github_dorks: githubToken
          ? `curl -sS --max-time 15 -H "Authorization: token ${shq(githubToken)}" "https://api.github.com/search/code?q=${t}+password+OR+secret+OR+api_key&per_page=15" | head -c 8000`
          : `echo "GITHUB_TOKEN isn't set" >&2; exit 1`,
      };

      const tasks = params.task === "batch" ? (params.batchTasks?.length ? params.batchTasks : DEFAULT_BATCH) : [params.task];
      const unknown = tasks.filter((task: string) => !Object.hasOwn(commands, task));
      if (unknown.length > 0) throw new Error(`Unknown recon task: ${unknown.join(", ")}. Choose from ${RECON_TASKS.join(", ")}.`);
      const seconds = params.timeout > 0 ? Math.min(params.timeout, MAX_RECON_SECONDS) : profile === "quiet" ? 900 : 180;

      const scans = await Promise.all([...new Set<keyof typeof commands>(tasks)].map(async (task) => {
        const result = await runReconCommand(RECON_PRELUDE + commands[task], { signal, timeoutMs: seconds * 1000 });
        const stderr = result.stderr.trim();
        // Without the long fingerprints that nmap prints for services it doesn't know.
        const stdout = result.stdout.replace(/^(SF[-:]|=+NEXT SERVICE).*\n/gm, "").trim();
        const output = [stdout, stderr && `STDERR: ${stderr}`].filter(Boolean).join("\n") || "(no output)";
        return {
          ...result,
          task,
          text: tasks.length > 1 ? `=== ${task.toUpperCase()} ===\n${truncateText(output, 8000)}` : truncateText(output),
          // Some commands end with `sort` or `head`, which succeed even if nothing reached them.
          succeeded: result.code === 0 && (stdout !== "" || stderr === ""),
        };
      }));
      await tickMethodology(scans.filter((scan) => scan.succeeded).flatMap((scan) => RECON_TASK_CHECKS[scan.task] ?? []), "riftor_recon");
      const unfinished = scans.filter((scan) => scan.timedOut).map((scan) => scan.task);

      // Best-effort asset ingestion on subdomain/url discoveries
      if (client.isConnected) {
        const baseHost = cleanTarget.toLowerCase();
        const found = scans.map((scan) => scan.stdout).join("\n");
        const discoveredSubs = [...new Set(found.match(/[a-z0-9.-]+\.[a-z]{2,}/gi) ?? [])]
          .map((h) => h.toLowerCase())
          .filter((h) => h === baseHost || h.endsWith(`.${baseHost}`))
          .slice(0, 60);
        if (discoveredSubs.length > 0) {
          try {
            await client.bulkAddAssets(
              discoveredSubs.map((sub) => ({
                kind: sub === baseHost ? "root_domain" : "subdomain",
                value: sub,
                ...(sub === baseHost ? {} : { parentValue: baseHost }),
              })),
            );
          } catch {
            // non-fatal
          }
        }
      }

      const results = wrapUntrusted(scans.map((scan) => scan.text).join("\n\n"), nonce, `recon:${params.task}:${params.target}`);
      const note = unfinished.length === 0 ? "" : `\n\nCut off after ${seconds} seconds: ${unfinished.join(", ")}. ` +
        "These results are incomplete, so don't conclude anything from what is missing. " +
        `Run it again with a higher \`timeout\` (at most ${MAX_RECON_SECONDS}) to finish.`;
      return {
        content: [{ type: "text", text: results + note }],
        details: { task: params.task, target: params.target, unfinished },
      };
    },
  });

  // 4. HTTP probe tool
  pi.registerTool({
    name: "riftor_http",
    label: "HTTP",
    description: "Send a scope-checked HTTP request via curl, optionally saving the exchange into the evidence chain. Redirects are followed one hop at a time: every Location is re-checked against engagement scope, and Authorization/Cookie/API-key headers, cookies and request bodies are stripped when a redirect crosses to a different origin (scheme, host, or port).",
    parameters: objSchema({
      url: strSchema("Target URL"),
      method: enumSchema(["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"], "HTTP method", true),
      headers: arrSchema(strSchema(), "Headers as 'Key: Value'", true),
      body: strSchema("Request body", true),
      cookie: strSchema("Cookie header value", true),
      followRedirects: boolSchema("Follow redirects (default true), re-checking scope on every hop", true),
      insecure: boolSchema("Skip TLS verification", true),
      saveEvidenceTitle: strSchema("If set, store this exchange in the Riftor evidence vault", true),
      findingId: strSchema("Optional finding ID to link saved evidence", true),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      rememberUi(ctx);
      await refreshSnapshot();
      const host = parseHttpUrl(params.url).hostname;
      const allowScopeUnknown = await requireScopeKnownOrConfirmed(ctx, "riftor_http", [host]);
      await assertToolHostGate(host, ctx, "riftor_http", { allowScopeUnknown });
      const initialHost = normalizeHost(host);

      const method = params.method || "GET";
      const followRedirects = params.followRedirects !== false;
      const maxRedirects = 10;

      let state: ScopedHttpRequest = {
        url: params.url,
        method,
        headers: Array.isArray(params.headers) ? params.headers.map(String) : [],
        body: params.body,
        cookie: params.cookie,
      };
      const curlCommands: string[] = [];
      const chunks: string[] = [];
      let redirects = 0;
      let exitCode: number | null = null;
      let answered = false;

      for (;;) {
        const cmd = buildScopedCurlCommand(state, { insecure: Boolean(params.insecure) });
        curlCommands.push(cmd);
        const res = await pi.exec("bash", ["-c", cmd], { signal, timeout: 30_000 });
        exitCode = res.code;
        const hopOutput = res.stdout || res.stderr || "(no response)";
        chunks.push(redirects === 0 ? hopOutput : `\n=== RIFTOR REDIRECT ${redirects}: ${state.url} ===\n${hopOutput}`);

        const meta = parseCurlRedirectMeta(hopOutput);
        if (meta.status) answered = true;
        if (!followRedirects) break;
        let next: ScopedHttpRequest | null;
        try {
          // No allowScopeUnknown here: an operator approval covered only the
          // initial host, so unknown-scope redirects still fail closed.
          next = planRedirectHop(state, meta.status ?? 0, meta.redirectUrl, (h) => assertScopeVerdict(h));
        } catch (error) {
          chunks.push(`\n[riftor] Redirect NOT followed: ${(error as Error).message}`);
          break;
        }
        if (!next) break;
        if (redirects >= maxRedirects) {
          chunks.push(`\n[riftor] Redirect limit reached (${maxRedirects}); stopping.`);
          break;
        }
        try {
          const nextHost = normalizeHost(new URL(next.url).hostname);
          if (!initialHost || nextHost !== initialHost) {
            await assertRedirectHostAllowed(nextHost, ctx);
          }
        } catch (error) {
          chunks.push(`\n[riftor] Redirect NOT followed: ${(error as Error).message}`);
          break;
        }
        state = next;
        redirects += 1;
      }

      const rawOutput = truncateText(chunks.join(""));
      if (answered) await tickMethodology(["Security headers review"], "riftor_http");

      if (params.saveEvidenceTitle && client.isConnected) {
        try {
          await client.addEvidence({
            findingId: params.findingId,
            kind: "http_exchange",
            title: params.saveEvidenceTitle,
            rawRequest: `${method} ${params.url}\n${(params.headers ?? []).join("\n")}${params.body ? `\n\n${params.body}` : ""}`,
            rawResponse: rawOutput,
            curlCommand: curlCommands.join("\n\n"),
          });
        } catch {
          // non-fatal
        }
      }

      return {
        content: [{ type: "text", text: wrapUntrusted(rawOutput, nonce, `http:${method}:${params.url}`) }],
        details: { url: params.url, finalUrl: state.url, method, redirects, exitCode },
      };
    },
  });

  // 4b. Burp MCP bridge tool
  registerBurpTool({
    pi,
    client,
    nonce,
    refreshSnapshot,
    assertScopeForHost,
    isScopeUnknown,
    requireScopeKnownOrConfirmed,
    wrapUntrusted,
    truncateText,
  });

  // 4c. Scope-checked headless browser tool
  registerBrowserTool({
    pi,
    client,
    nonce,
    refreshSnapshot,
    getScope: currentScope,
    resolveHostAddresses,
    hostResolveTimeoutMs,
    assertScopeForHost,
    isScopeUnknown,
    requireScopeKnownOrConfirmed,
    wrapUntrusted,
    truncateText,
  });

  // 4d. Injection probe — SQL, NoSQL, LFI, SSRF, command, SSTI, CRLF
  pi.registerTool({
    name: "riftor_probe",
    label: "Probe",
    description: "Test one parameter for SQL injection, NoSQL injection, LFI/path traversal, SSRF, command injection, SSTI or CRLF injection. Each class is confirmed by its own oracle (database error, known file content, metadata keys, command output) with a negative control, never by response length alone.",
    promptGuidelines: [
      "A confirmed verdict means the class-specific oracle fired on the payload and stayed silent on the control value; report only those.",
      "verdict=likely is a differential, not a vulnerability: inspect the response before claiming impact.",
      "Safe by default: GET only and read-only payloads. intrusive=true adds boolean OR-1=1 and time-based payloads and permits POST/PUT/PATCH/DELETE, any of which can change or hold the target; ask the operator before enabling it.",
      "NoSQL probing is JSON-only (location=json) and therefore needs intrusive=true.",
    ],
    parameters: objSchema({
      url: strSchema("In-scope URL accepting the parameter"),
      vulnClass: enumSchema(["sqli", "nosql", "lfi", "ssrf", "cmd", "ssti", "crlf"], "Injection class to test"),
      param: strSchema("Parameter/header/cookie name to inject into"),
      location: enumSchema(["query", "body", "json", "header", "cookie"], "Where the parameter lives (default query)", true),
      method: enumSchema(["GET", "POST"], "HTTP method (defaults to POST for body/json, GET otherwise)", true),
      value: strSchema("Benign baseline value (class-dependent default)", true),
      payloads: arrSchema(strSchema(), "Custom payloads; defaults come from the class pack", true),
      intrusive: boolSchema("Operator-approved: allow state-changing methods, boolean OR-1=1 and time-based payloads (default false)", true),
      maxPayloads: numSchema("Cap payloads per run (default 12, max 40); stops at the first confirmed hit", true),
      saveEvidenceTitle: strSchema("If set, store the confirmed exchange in the evidence vault", true),
      findingId: strSchema("Optional finding ID to link saved evidence", true),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      rememberUi(ctx);
      await refreshSnapshot();
      const host = parseHttpUrl(params.url).hostname;
      const allowScopeUnknown = await requireScopeKnownOrConfirmed(ctx, "riftor_probe", [host]);
      await assertToolHostGate(host, ctx, "riftor_probe", { allowScopeUnknown });

      const probeClass = params.vulnClass as ProbeClass;
      if (!PROBE_CLASSES.includes(probeClass)) throw new Error(`Unsupported vulnClass: ${params.vulnClass}`);
      const location = ((params.location as ProbeLocation) ?? "query") satisfies ProbeLocation;
      if (!PROBE_LOCATIONS.includes(location)) throw new Error(`Unsupported location: ${params.location}`);
      const param = String(params.param || "").trim();
      if (!param) throw new Error("param is required");
      assertProbeParamCurlSafe(param, location);
      const method = (params.method as "GET" | "POST") ?? (location === "body" || location === "json" ? "POST" : "GET");
      const limit = Math.min(40, Math.max(1, Number(params.maxPayloads ?? 12) || 12));
      const intrusive = Boolean(params.intrusive);
      const plan = planProbe({ probeClass, location, method, intrusive });
      if (plan.error) throw new Error(plan.error);
      const supplied = Array.isArray(params.payloads) && params.payloads.length > 0 ? params.payloads : plan.packs.flatMap((pack) => payloadsFor(pack));
      const chosenPayloads = supplied.slice(0, limit);
      if (chosenPayloads.length === 0) throw new Error(`No payloads available for ${probeClass} (${plan.packs.join(", ")}).`);
      const delayMs = (cachedSnapshot?.engagement.noiseProfile ?? noiseProfile) === "quiet" ? 1000 : (cachedSnapshot?.engagement.noiseProfile ?? noiseProfile) === "aggressive" ? 0 : 250;

      // Only NoSQL payloads are meant to be JSON structures; for every other class the payload stays a string.
      const jsonValue = (raw: string) => (probeClass === "nosql" && (raw.trim().startsWith("{") || raw.trim().startsWith("[")) ? raw : JSON.stringify(raw));

      function buildCurl(value: string, captureHeaders: boolean): string {
        const parts = ["curl -s"];
        if (captureHeaders) parts.push("-D -");
        if (location === "query" && probeClass === "crlf") {
          // CRLF payloads must reach the query string verbatim; --data-urlencode would
          // re-encode the %0d%0a sequence that the sink is supposed to decode.
          const sep = params.url.includes("?") ? "&" : "?";
          // Keep %0d%0a literal for the sink to decode, but a raw space would break the URL.
          const rawValue = value.replace(/ /g, "%20");
          parts.push(`'${shq(`${params.url}${sep}${param}=${rawValue}`)}'`);
          parts.push("-w", "'\\n---RIFTOR_META---\\n%{http_code}\\n%{time_total}'");
          return parts.join(" ");
        }
        if (location === "query") {
          parts.push("-G", `--data-urlencode '${shq(`${param}=${value}`)}'`);
        } else if (location === "body") {
          parts.push("-X", method, `--data-urlencode '${shq(`${param}=${value}`)}'`);
        } else if (location === "json") {
          parts.push("-X", method, "-H", "'Content-Type: application/json'", `--data-raw '${shq(`{${JSON.stringify(param)}:${jsonValue(value)}}`)}'`);
        } else if (location === "header") {
          parts.push("-H", `'${shq(`${param}: ${value}`)}'`);
        } else {
          parts.push("-b", `'${shq(`${param}=${value}`)}'`);
        }
        if (method === "GET" && location !== "query") parts.push("-X", "GET");
        parts.push("-w", "'\\n---RIFTOR_META---\\n%{http_code}\\n%{time_total}'", `'${shq(params.url)}'`);
        return parts.join(" ");
      }

      interface ProbeRun {
        status: number;
        body: string;
        headers: string;
        elapsedMs: number;
      }

      async function run(value: string, captureHeaders: boolean): Promise<ProbeRun> {
        const res = await pi.exec("bash", ["-lc", buildCurl(value, captureHeaders)], { signal, timeout: 30_000 });
        const raw = res.stdout || "";
        const metaAt = raw.lastIndexOf("---RIFTOR_META---");
        const head = metaAt >= 0 ? raw.slice(0, metaAt) : raw;
        const meta = metaAt >= 0 ? raw.slice(metaAt + "---RIFTOR_META---".length).trim().split("\n") : [];
        const status = Number(meta[0] ?? 0) || 0;
        const elapsedMs = Math.round((Number(meta[1] ?? 0) || 0) * 1000);
        const headerEnd = head.indexOf("\r\n\r\n");
        const headers = captureHeaders && headerEnd > 0 ? head.slice(0, headerEnd) : "";
        const body = captureHeaders && headerEnd > 0 ? head.slice(headerEnd + 4) : head;
        return { status, body, headers, elapsedMs };
      }

      const asObservation = (r: ProbeRun): ProbeObservation => ({
        status: r.status,
        body: r.body,
        bodyLength: r.body.length,
        elapsedMs: r.elapsedMs,
        headers: r.headers,
      });

      const baselineValue = params.value || probeBaseValue(probeClass);
      const baseline = await run(baselineValue, false);
      if (baseline.status === 0) throw new Error(`No HTTP response from ${host}; the target is unreachable, so nothing was probed.`);
      const control = await run(probeControlValue(probeClass, randomBytes(4).toString("hex")), probeClass === "crlf");

      const baselineObs = { status: baseline.status, bodyLength: baseline.body.length, elapsedMs: baseline.elapsedMs, body: baseline.body };
      const controlObs = asObservation(control);

      const results: Array<{ payload: string; verdict: string; reason: string; signal?: string | undefined; status: number; length: number; elapsedMs: number; body: string }> = [];
      for (const payload of chosenPayloads) {
        if (delayMs > 0 && results.length > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        let res = await run(payload, probeClass === "crlf");
        let obs = asObservation(res);
        const classify = () => classifyProbeResult(probeClass, obs, baselineObs, controlObs, { requestedPath: payload, payload, intrusive });
        let verdict = classify();
        if (verdict.verdict === "confirmed" && verdict.basis === "timing") {
          // One slow response is not proof: the delay has to reproduce.
          res = await run(payload, false);
          obs = asObservation(res);
          if (classify().verdict !== "confirmed") {
            verdict = { ...verdict, verdict: "likely", reason: `${verdict.reason} It did not reproduce on retry.` };
          }
        }
        results.push({
          payload,
          verdict: verdict.verdict,
          reason: verdict.reason,
          signal: verdict.signal,
          status: obs.status,
          length: obs.bodyLength,
          elapsedMs: obs.elapsedMs,
          body: obs.body,
        });
        if (verdict.verdict === "confirmed") {
          if (params.saveEvidenceTitle && client.isConnected) {
            try {
              await client.addEvidence({
                findingId: params.findingId,
                kind: "http_exchange",
                title: params.saveEvidenceTitle,
                rawRequest: `${method} ${params.url}\n${location} ${param}=${payload}`,
                rawResponse: `status: ${obs.status}\ntime: ${obs.elapsedMs}ms\nsignal: ${verdict.signal ?? ""}\n\n${truncateText(obs.body, 4000)}`,
                curlCommand: buildCurl(payload, probeClass === "crlf"),
              });
            } catch {
              // non-fatal
            }
          }
          break;
        }
      }

      await tickMethodology(PROBE_CLASS_CHECKS[probeClass], "riftor_probe");
      const confirmed = results.filter((r) => r.verdict === "confirmed");
      const likely = results.filter((r) => r.verdict === "likely");
      const summary = [
        `${probeClass.toUpperCase()} probe on ${host} (${location}:${param}) — ${confirmed.length} confirmed, ${likely.length} likely, ${results.length - confirmed.length - likely.length} no-signal`,
        `baseline: status ${baseline.status}, ${baseline.body.length} bytes, ${baseline.elapsedMs}ms`,
        `negative control: status ${control.status}, ${control.body.length} bytes`,
        "",
        ...results.map((r) => `[${r.verdict}] ${r.payload.slice(0, 80)}\n    ${r.reason}`),
        confirmed.length > 0 ? `\nNext: log a finding with riftor_finding (template ${probeClass === "lfi" ? "lfi" : probeClass === "cmd" ? "cmd_injection" : probeClass === "nosql" ? "nosql_injection" : probeClass === "ssti" ? "ssti" : probeClass}), then attach the saved evidence.` : "",
      ].filter(Boolean).join("\n");

      return {
        content: [{ type: "text", text: wrapUntrusted(summary, nonce, `probe:${probeClass}:${host}`) }],
        details: {
          probeClass,
          location,
          param,
          baseline: { status: baseline.status, bodyLength: baseline.body.length, elapsedMs: baseline.elapsedMs },
          control: { status: control.status, bodyLength: control.body.length },
          confirmed: confirmed.map((r) => ({ payload: r.payload, signal: r.signal })),
          likely: likely.map((r) => ({ payload: r.payload, reason: r.reason })),
          results: results.map((r) => ({ payload: r.payload, verdict: r.verdict, reason: r.reason, status: r.status, length: r.length, elapsedMs: r.elapsedMs })),
        },
      };
    },
  });

  // 5. Findings tool
  pi.registerTool({
    name: "riftor_finding",
    label: "Finding",
    description: "Log, update, list, delete, or fetch finding templates in the shared Riftor engagement database.",
    parameters: objSchema({
      action: enumSchema(["add", "list", "update", "remove", "template"]),
      id: strSchema("Finding ID (for update/remove)", true),
      title: strSchema("Finding title or template type (xss, sqli, ssrf, idor, rce, auth_bypass)", true),
      severity: enumSchema(["critical", "high", "medium", "low", "info"], undefined, true),
      confidence: enumSchema(["high", "medium", "low"], undefined, true),
      status: enumSchema(["open", "confirmed", "duplicate", "wontfix", "fixed", "accepted"], undefined, true),
      description: strSchema(undefined, true),
      endpoint: strSchema(undefined, true),
      steps: arrSchema(strSchema(), undefined, true),
      impact: strSchema(undefined, true),
      remediation: strSchema(undefined, true),
      cvss: strSchema(undefined, true),
      cwe: strSchema(undefined, true),
      references: arrSchema(strSchema(), undefined, true),
      tags: arrSchema(strSchema(), undefined, true),
    }),
    async execute(_id, params) {
      if (params.action === "template") {
        const key = String(params.title || "").toLowerCase().replace(/[^a-z_]/g, "");
        const tpl = FINDING_TEMPLATES[key];
        return {
          content: [{ type: "text", text: tpl ? JSON.stringify(tpl, null, 2) : `Templates: ${Object.keys(FINDING_TEMPLATES).join(", ")}` }],
        };
      }

      if (!client.isConnected) {
        if (params.action === "add") {
          const item = { id: `local-${localFindings.length + 1}`, ...params };
          localFindings.push(item);
          return { content: [{ type: "text", text: `Logged local finding: ${params.title}` }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(localFindings, null, 2) }] };
      }

      if (params.action === "list") {
        const { findings } = await client.listFindings();
        return { content: [{ type: "text", text: JSON.stringify(findings, null, 2) }] };
      }
      if (params.action === "add") {
        if (!params.title) throw new Error("title is required");
        const res = await client.addFinding(params);
        const dup = res.possibleDuplicates.length > 0 ? ` (warning: ${res.possibleDuplicates.length} possible duplicate(s))` : "";
        return { content: [{ type: "text", text: `Finding #${res.finding.number} (${res.finding.id}) saved${dup}: ${res.finding.title}` }] };
      }
      if (params.action === "update") {
        if (!params.id) throw new Error("id is required");
        const { action: _a, id, ...patch } = params;
        const res = await client.updateFinding(id, patch);
        return { content: [{ type: "text", text: `Updated finding ${res.finding.id}` }] };
      }
      if (params.action === "remove") {
        if (!params.id) throw new Error("id is required");
        await client.deleteFinding(params.id);
        return { content: [{ type: "text", text: `Deleted finding ${params.id}` }] };
      }
      throw new Error(`Unknown action: ${params.action}`);
    },
  });

  // 6. Evidence tool
  pi.registerTool({
    name: "riftor_evidence",
    label: "Evidence",
    description:
      "Store hash-chained PoC scripts, raw HTTP dumps, Caido request references, or existing files as tamper-evident evidence. `list` shows which receipts exist; `read` returns what one of them captured.",
    parameters: objSchema({
      action: enumSchema(["save", "attach", "list", "read", "from_caido"]),
      evidenceId: strSchema("Evidence ID (for read)", true),
      findingId: strSchema("Finding ID to link evidence to, or to list evidence for", true),
      title: strSchema("Short evidence title", true),
      filename: strSchema("Filename (for save)", true),
      content: strSchema("Text/PoC/HTTP content (for save)", true),
      evidencePath: strSchema("Existing path on disk (for attach)", true),
      caidoRequestId: strSchema("Caido request ID (for from_caido)", true),
      rawRequest: strSchema(undefined, true),
      rawResponse: strSchema(undefined, true),
      curlCommand: strSchema(undefined, true),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.action === "list") {
        if (!client.isConnected) return { content: [{ type: "text", text: "Requires active Riftor server." }] };
        const res = await client.listEvidence(params.findingId);
        // Titles can come from the target too, for example from the page in a screenshot.
        const receipts = wrapUntrusted(JSON.stringify(res.evidence, null, 2), nonce, "evidence");
        return { content: [{ type: "text", text: `Chain valid: ${res.chainValid}\n${receipts}` }] };
      }

      if (params.action === "read") {
        if (!params.evidenceId) throw new Error("evidenceId is required for read");
        if (!client.isConnected) return { content: [{ type: "text", text: "Requires active Riftor server." }] };
        const receipt = await client.getEvidence(params.evidenceId);
        if (!receipt) throw new Error(`Evidence not found: ${params.evidenceId}`);
        const { rawRequest, rawResponse, curlCommand, ...about } = receipt;
        const captured = Object.entries({ Request: rawRequest, Response: rawResponse, cURL: curlCommand })
          .filter((part): part is [string, string] => Boolean(part[1]))
          .map(([label, text]) => `--- ${label} ---\n${truncateText(text)}`);
        const text = [JSON.stringify(about, null, 2), ...captured].join("\n\n");
        return { content: [{ type: "text", text: wrapUntrusted(text, nonce, `evidence:${receipt.id}`) }] };
      }

      if (params.action === "save") {
        if (!params.filename || params.content === undefined) throw new Error("filename and content are required");
        const cwd = ctx.cwd || process.cwd();
        const safeName = String(params.filename).replace(/[^a-zA-Z0-9._-]/g, "_");
        const relPath = `poc/${safeName}`;
        await mkdir(join(cwd, "poc"), { recursive: true });
        await writeFile(join(cwd, relPath), params.content, "utf8");

        if (client.isConnected) {
          const res = await client.addEvidence({
            findingId: params.findingId,
            kind: "poc_script",
            title: params.title || safeName,
            filename: safeName,
            filePath: relPath,
            content: params.content,
          });
          return { content: [{ type: "text", text: `Evidence saved (${res.evidence.id}, sha256=${String(res.evidence.sha256).slice(0, 12)}) at ${relPath}` }] };
        }
        return { content: [{ type: "text", text: `Saved local evidence file at ${relPath}` }] };
      }

      if (params.action === "attach") {
        if (!params.evidencePath) throw new Error("evidencePath required");
        const cwd = ctx.cwd || process.cwd();
        const full = params.evidencePath.startsWith("/") ? params.evidencePath : join(cwd, params.evidencePath);
        if (!existsSync(full)) throw new Error(`File not found: ${params.evidencePath}`);
        const content = await readFile(full, "utf8").catch(() => "");
        if (!client.isConnected) return { content: [{ type: "text", text: `Verified local file ${params.evidencePath}` }] };
        const res = await client.addEvidence({
          findingId: params.findingId,
          kind: "file",
          title: params.title || params.evidencePath,
          filePath: params.evidencePath,
          content,
        });
        return { content: [{ type: "text", text: `Attached evidence ${res.evidence.id}` }] };
      }

      if (params.action === "from_caido") {
        if (!client.isConnected) throw new Error("Requires active Riftor server");
        const res = await client.addEvidence({
          findingId: params.findingId,
          kind: "caido_request",
          title: params.title || `Caido Request ${params.caidoRequestId ?? ""}`.trim(),
          caidoRequestId: params.caidoRequestId,
          rawRequest: params.rawRequest,
          rawResponse: params.rawResponse,
          curlCommand: params.curlCommand,
        });
        return { content: [{ type: "text", text: `Linked Caido evidence ${res.evidence.id}` }] };
      }

      throw new Error(`Unknown action: ${params.action}`);
    },
  });

  // 7. Methodology tool
  pi.registerTool({
    name: "riftor_methodology",
    label: "Methodology",
    description: "View or toggle OWASP/PTES methodology checklist items.",
    parameters: objSchema({
      action: enumSchema(["view", "check", "uncheck", "add_notes"]),
      item: strSchema("Item name or substring", true),
      notes: strSchema("Optional notes", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) {
        if (params.action === "view") {
          return { content: [{ type: "text", text: localMethodology.map((i) => `[${i.checked ? "x" : " "}] ${i.category}: ${i.name}`).join("\n") }] };
        }
        const match = localMethodology.find((m) => m.name.toLowerCase().includes(String(params.item || "").toLowerCase()));
        if (!match) throw new Error(`Item not found: ${params.item}`);
        if (params.action === "check") match.checked = true;
        if (params.action === "uncheck") match.checked = false;
        if (params.notes !== undefined) match.notes = params.notes;
        return { content: [{ type: "text", text: `Updated ${match.name}` }] };
      }

      if (params.action === "view") {
        const { items } = await client.listMethodology();
        const text = items.map((m) => `[${m.checked ? "x" : " "}] ${m.category}: ${m.name}${m.notes ? ` — ${m.notes}` : ""}`).join("\n");
        return { content: [{ type: "text", text }] };
      }
      if (!params.item) throw new Error("item is required");
      const checked = params.action === "check" ? true : params.action === "uncheck" ? false : undefined;
      const res = await client.updateMethodology(params.item, checked, params.notes);
      return { content: [{ type: "text", text: `Methodology updated: ${res.item.name} (checked=${res.item.checked})` }] };
    },
  });

  // 8. Payloads tool
  pi.registerTool({
    name: "riftor_payloads",
    label: "Payloads",
    description: "Retrieve security testing payloads for common vulnerability classes.",
    parameters: objSchema({
      category: enumSchema(PAYLOAD_CATEGORIES),
      context: strSchema("Target context (e.g. JSON API, PHP, Node)", true),
    }),
    async execute(_id, params) {
      const list = getPayloads(params.category, params.context);
      return { content: [{ type: "text", text: `${String(params.category).toUpperCase()} Payloads:\n\n${list}` }] };
    },
  });

  // 9. Notes tool
  pi.registerTool({
    name: "riftor_notes",
    label: "Notes",
    description: "Manage engagement notes (tech stack, auth details, observations).",
    parameters: objSchema({
      action: enumSchema(["add", "list", "remove"]),
      text: strSchema("Note text", true),
      id: strSchema("Note ID (for remove)", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) {
        if (params.action === "add" && params.text) {
          localNotes.push(params.text);
          return { content: [{ type: "text", text: `Added note #${localNotes.length}` }] };
        }
        return { content: [{ type: "text", text: localNotes.join("\n") || "(no notes)" }] };
      }
      if (params.action === "add") {
        if (!params.text) throw new Error("text required");
        const res = await client.addNote(params.text);
        return { content: [{ type: "text", text: `Note added (${res.note.id}).` }] };
      }
      if (params.action === "list") {
        const { notes } = await client.listNotes();
        return { content: [{ type: "text", text: notes.map((n, i) => `${i + 1}. (${n.id}) ${n.text}`).join("\n") || "(no notes)" }] };
      }
      if (params.action === "remove") {
        if (!params.id) throw new Error("id required");
        await client.deleteNote(params.id);
        return { content: [{ type: "text", text: `Removed note ${params.id}` }] };
      }
      throw new Error(`Unknown action: ${params.action}`);
    },
  });

  // 10. Report tool
  pi.registerTool({
    name: "riftor_report",
    label: "Report",
    description: "Export engagement findings as Markdown, HackerOne template, JSON, SARIF 2.1.0, HTML, or PDF.",
    parameters: objSchema({
      format: enumSchema(["markdown", "hackerone", "json", "sarif", "html", "pdf"], "Report format", true),
      outputPath: strSchema("Optional relative path inside workspace", true),
      write: boolSchema("Write report to disk (default true)", true),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!client.isConnected) throw new Error("riftor_report requires an active Riftor Control Plane connection.");
      const format = (params.format ?? "markdown") as "markdown" | "hackerone" | "json" | "sarif" | "html" | "pdf";
      const { content, encoding } = await client.exportReport(format);
      const bytes = encoding === "base64" ? Buffer.from(content, "base64") : content;
      const byteLength = typeof bytes === "string" ? Buffer.byteLength(bytes, "utf8") : bytes.length;
      if (params.write === false) {
        if (encoding === "base64") {
          return {
            content: [
              { type: "text", text: `Generated ${format.toUpperCase()} report (${byteLength} bytes). Pass write=true to write it to disk.` },
            ],
          };
        }
        return { content: [{ type: "text", text: content }] };
      }
      const ext =
        format === "json"
          ? "json"
          : format === "sarif"
            ? "sarif.json"
            : format === "html"
              ? "html"
              : format === "pdf"
                ? "pdf"
                : "md";
      const requestedPath = String(params.outputPath || `reports/report-${format}.${ext}`);
      const cwd = ctx.cwd || process.cwd();
      const full = await resolveWorkspaceWritePath(cwd, requestedPath);
      const dir = dirname(full);
      if (dir) await mkdir(dir, { recursive: true });
      await writeFile(full, bytes);
      const rel = relative(resolve(cwd), full);
      return { content: [{ type: "text", text: `Report (${format}) written to ${rel} (${byteLength} bytes).` }] };
    },
  });

  // 11. Exploration graph tool
  pi.registerTool({
    name: "riftor_exploration",
    label: "Exploration Graph",
    description: "Read and update the ARTEX-style Exploration Graph (goal, intent, fact, finding, hint nodes anchored to assets).",
    parameters: objSchema({
      action: enumSchema(["overview", "add_intent", "add_fact", "add_hint", "prove_goal"]),
      title: strSchema("Node title", true),
      detail: strSchema("Node details or proof summary", true),
      parentId: strSchema("Parent node ID", true),
      goalId: strSchema("Goal node ID for prove_goal", true),
      anchorAssetIds: arrSchema(strSchema(), "Linked asset IDs", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) throw new Error("riftor_exploration requires an active Riftor Control Plane connection.");
      if (params.action === "overview") {
        const { nodes } = await client.listExploration();
        return { content: [{ type: "text", text: JSON.stringify(nodes, null, 2) }] };
      }
      if (params.action === "prove_goal") {
        if (!params.goalId) throw new Error("goalId required");
        const res = await client.updateExplorationNode(params.goalId, {
          status: "proven",
          ...(params.detail ? { detail: params.detail } : {}),
        });
        return { content: [{ type: "text", text: `Goal marked proven: ${res.node.id}` }] };
      }
      const kindMap: Record<string, "intent" | "fact" | "hint"> = {
        add_intent: "intent",
        add_fact: "fact",
        add_hint: "hint",
      };
      const kind = kindMap[params.action];
      if (!kind || !params.title) throw new Error("title is required");
      const res = await client.addExplorationNode({
        kind,
        title: params.title,
        detail: params.detail || "",
        parentId: params.parentId,
        anchorAssetIds: params.anchorAssetIds,
      });
      return { content: [{ type: "text", text: `Recorded ${kind} node (${res.node.id}): ${res.node.title}` }] };
    },
  });

  // 12. Multi-machine delegate tool
  pi.registerTool({
    name: "riftor_delegate",
    label: "Delegate",
    description: "Spawn a specialized Riftor worker or sub-orchestrator session (recon, tester, analyst, red_teamer, report_maker, planner) reporting to you on the local host, a connected node relay, or an SSH machine.",
    parameters: objSchema({
      role: enumSchema(["recon", "tester", "analyst", "red_teamer", "report_maker", "planner"]),
      task: strSchema("Clear task prompt for the worker or sub-orchestrator"),
      machineId: strSchema("Optional target machine ID from riftor_machines (auto-selects online node/Kali/local if omitted)", true),
      title: strSchema("Short session title", true),
      assetIds: arrSchema(strSchema(), "Optional asset IDs to assign", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) throw new Error("riftor_delegate requires an active Riftor Control Plane connection.");
      const res = await client.delegateTask(params);
      return {
        content: [
          {
            type: "text",
            text: `Delegated ${params.role} session ${res.session.id} on machine ${res.session.machineId} (status=${res.session.status}). Riftor will automatically deliver a [SUBAGENT REPORT] when it completes — do NOT poll with bash/sleep/wait; end your turn once all delegations are queued.`,
          },
        ],
        details: res.session,
      };
    },
  });

  // 13. Fleet inspection tool
  pi.registerTool({
    name: "riftor_machines",
    label: "Machines",
    description: "List all registered Riftor execution machines/nodes, their online status, OS, verified tools, and broken tools.",
    parameters: objSchema({
      action: enumSchema(["list"]),
    }),
    async execute(_id, _params) {
      if (!client.isConnected) {
        return { content: [{ type: "text", text: "Machine fleet requires active Riftor Control Plane connection." }] };
      }
      const { machines } = await client.listMachines();
      const lines = machines.map((m) => {
        const caps = m.capabilities;
        const providers = Object.entries(caps.providers || {})
          .filter(([, v]) => Boolean(v))
          .map(([k]) => k)
          .join(", ") || "none";
        const tools = caps.tools.join(", ") || "none";
        const broken = caps.brokenTools?.length
          ? ` | brokenTools: ${caps.brokenTools.map((b) => `${b.name} (${b.reason})`).join("; ")}`
          : "";
        return `- ${m.id} [${m.status.toUpperCase()}] "${m.name}" (${m.kind}${caps.isKali ? ", Kali" : ""}, ${caps.os}) | providers: ${providers} | tools: ${tools}${broken}`;
      });
      return {
        content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No machines registered." }],
        details: machines,
      };
    },
  });

  // 14. Child & peer session inspection/messaging/lifecycle tool
  pi.registerTool({
    name: "riftor_sessions",
    label: "Sessions",
    description: "Inspect engagement sessions or direct children, read transcripts, guide workers, and settle or archive finished subagents.",
    parameters: objSchema({
      action: enumSchema(["list", "children", "status", "read", "send", "settle", "archive"]),
      sessionId: strSchema("Target session ID (required for status, read, send, settle, archive)", true),
      limit: numSchema("Max recent messages for read (default 20)", true),
      message: strSchema("Guidance/prompt text for send", true),
      steer: boolSchema("Deliver as live steer instead of queuing a turn", true),
      summary: strSchema("Completion summary when settling a session", true),
      reason: strSchema("Reason when archiving a session", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) {
        return { content: [{ type: "text", text: "Session tools require active Riftor Control Plane connection." }] };
      }
      if (params.action === "list") {
        const { sessions } = await client.listSessions();
        const lines = sessions.map((s) => {
          const parentInfo = s.parentSessionId ? ` | parent=${s.parentSessionId}` : "";
          const summaryInfo = s.summary ? ` | summary: ${s.summary.slice(0, 120)}` : "";
          return `- ${s.id} [${s.role}] ${s.status}${s.statusDetail ? ` (${s.statusDetail})` : ""} | node=${s.machineId}${parentInfo} | "${s.title}"${summaryInfo}`;
        });
        return {
          content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No sessions found in this engagement." }],
          details: sessions,
        };
      }
      if (params.action === "children") {
        const { sessions } = await client.listSessions();
        const kids = sessions.filter((s) => client.sessionId && s.parentSessionId === client.sessionId);
        const lines = kids.map((s) => {
          const summaryInfo = s.summary ? `\n  summary: ${s.summary}` : "";
          const activityInfo = s.lastActivity ? ` | activity=${s.lastActivity}` : "";
          return `- ${s.id} [${s.role}] ${s.status} | node=${s.machineId}${activityInfo} | "${s.title}"${summaryInfo}`;
        });
        return {
          content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No direct child subagents assigned to this session." }],
          details: kids,
        };
      }
      if (!params.sessionId) throw new Error("sessionId is required for status/read/send/settle/archive");
      if (params.action === "status") {
        const { sessions } = await client.listSessions();
        const found = sessions.find((s) => s.id === params.sessionId);
        if (!found) throw new Error(`Session not found in engagement: ${params.sessionId}`);
        return {
          content: [{ type: "text", text: JSON.stringify(found, null, 2) }],
          details: found,
        };
      }
      if (params.action === "read") {
        const limit = Math.min(80, Math.max(1, Number(params.limit ?? 20) || 20));
        const { messages } = await client.getSessionMessages(params.sessionId, limit);
        const formatted = messages.map((m) => {
          const tag = m.toolName ? `${m.role}/${m.kind}:${m.toolName}` : `${m.role}/${m.kind}`;
          const errTag = m.isError ? " [ERR]" : "";
          const body = truncateText(String(m.content || ""), 1200);
          return `[${m.createdAt}] ${tag}${errTag}:\n${body}`;
        });
        return {
          content: [{ type: "text", text: formatted.length > 0 ? formatted.join("\n\n") : "No messages recorded yet." }],
          details: { count: messages.length },
        };
      }
      if (params.action === "send") {
        if (!params.message) throw new Error("message is required for send");
        await client.sendSessionPrompt(params.sessionId, params.message, Boolean(params.steer));
        return { content: [{ type: "text", text: `Guided session ${params.sessionId}.` }] };
      }
      if (params.action === "settle") {
        const res = await client.settleSession(params.sessionId, params.summary);
        return {
          content: [{ type: "text", text: `Settled session ${res.session.id} (${res.session.statusDetail || "done"}).` }],
          details: res.session,
        };
      }
      if (params.action === "archive") {
        const res = await client.archiveSession(params.sessionId, params.reason);
        return {
          content: [{ type: "text", text: `Archived session ${res.session.id} (${res.session.statusDetail || "archived"}).` }],
          details: res.session,
        };
      }
      throw new Error(`Unknown action: ${params.action}`);
    },
  });
}
