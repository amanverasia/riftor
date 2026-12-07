import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertSafeTarget,
  buildLeadCards,
  classifyProbeResult,
  DEFAULT_METHODOLOGY_ITEMS,
  DOM_SINK_PATTERNS,
  DOM_SOURCE_PATTERNS,
  DOM_XSS_PAYLOADS,
  evaluateScopeHost,
  firstEntryForSource,
  PROBE_CLASS_CHECKS,
  PROBE_CLASSES,
  PROBE_LOCATIONS,
  probeBaseValue,
  extractCaidoHosts,
  extractHostsFromCommand,
  isInfraHost,
  isLoopbackHost,
  RECON_TASK_CHECKS,
  stripWildcardPrefix,
  urlWithEntry,
  type AgentRole,
  type AssetKind,
  type BrowserEngine,
  type BrowserEngineInfo,
  type BrowserFingerprint,
  type DomAuditReport,
  type DomEntry,
  type DomSinkProbe,
  type EngagementSnapshot,
  type NoiseProfile,
  type ProbeClass,
  type ProbeLocation,
  type ProbeObservation,
  type Scope,
} from "@riftor/contracts";
import { RiftorApiClient } from "./apiClient.ts";
import { getPayloads, PAYLOAD_CATEGORIES, payloadsFor } from "./payloads.ts";
import { isSubagentPollingCommand } from "./pollingGuard.ts";
import { buildRiftorSystemPrompt } from "./prompts.ts";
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
    opts?: { signal?: AbortSignal; timeout?: number },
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

function shq(value: string): string {
  return String(value).replace(/'/g, "'\\''");
}

function wrapUntrusted(text: string, nonce: string, source: string): string {
  const safeText = text.replaceAll(`END_RIFTOR_UNTRUSTED_${nonce}`, "END_RIFTOR_UNTRUSTED_REDACTED");
  return `<<<RIFTOR_UNTRUSTED_${nonce} source="${source}">>>\n${safeText}\n<<<END_RIFTOR_UNTRUSTED_${nonce}>>>`;
}

function truncateText(text: string, maxChars = 24000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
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
  dom_xss: { title: "DOM-based Cross-Site Scripting (XSS)", severity: "high", cwe: "CWE-79", description: "An untrusted URL or postMessage source reaches a dangerous DOM sink, so attacker-controlled markup executes as script in the victim's browser.", impact: "Script execution in the target origin: session/token theft, account takeover, actions on behalf of the victim.", remediation: "Use context-aware sinks (textContent, setAttribute), sanitize with a vetted HTML sanitizer, restrict postMessage origins, and enforce a strict Content-Security-Policy." },
  nosql_injection: { title: "NoSQL Injection", severity: "high", cwe: "CWE-943", description: "Application input reaches a NoSQL query as an operator object or unescaped fragment, allowing query semantics to be changed.", impact: "Authentication bypass, unauthorised data access, and blind extraction of stored values.", remediation: "Reject non-scalar input for query fields, cast types explicitly, and never pass request objects into query operators." },
  lfi: { title: "Local File Inclusion / Path Traversal", severity: "high", cwe: "CWE-22", description: "User-controlled path input reaches a filesystem read without canonicalisation, allowing traversal outside the intended directory.", impact: "Disclosure of configuration, credentials and source code; code execution through log poisoning or PHP wrappers.", remediation: "Resolve and canonicalise paths, allowlist accessible files, and never concatenate user input into filesystem paths." },
  cmd_injection: { title: "OS Command Injection", severity: "critical", cwe: "CWE-78", description: "User input reaches a shell invocation, allowing additional commands to be executed.", impact: "Remote code execution as the application user, full host compromise.", remediation: "Avoid shells; use argument arrays with a fixed executable and validate allowlisted input." },
  ssti: { title: "Server-Side Template Injection", severity: "critical", cwe: "CWE-1336", description: "User input is rendered as a template expression rather than data.", impact: "Code execution in the template engine, often escalating to host compromise.", remediation: "Render user data as data, use sandboxed logic-less templates, and never build template source from input." },
  html_injection: { title: "HTML Injection", severity: "low", cwe: "CWE-79", description: "Untrusted input is written into the DOM as markup, and the injection point is not exploitable for script execution at this time.", impact: "Page defacement, phishing content, and content spoofing inside the trusted origin. Escalate if a later gadget restores script execution.", remediation: "Encode untrusted input before inserting into the DOM; prefer textContent over innerHTML." },
};

const DOM_XSS_STEPS = [
  "Identify the tainted source in the URL: fragment, path segment, or query parameter.",
  "Locate the DOM sink the source reaches (innerHTML, document.write, jQuery .html(), eval, ...).",
  "Open the PoC URL in a fresh private window and compare against the negative-control URL that must not execute.",
  "Capture the browser console alert, console timeline, and DOM snapshot into the evidence vault.",
];

const BROWSER_CANDIDATES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "msedge",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

/** Locate a Chromium-family browser once per process: explicit env, then PATH, then Playwright's cache. */
let browserPathCache: { value: string | null } | null = null;
async function resolveBrowserPath(pi: ExtensionApi): Promise<string | null> {
  if (browserPathCache) return browserPathCache.value;
  let found: string | null = null;
  const explicit = process.env.RIFTOR_BROWSER_PATH;
  if (explicit && existsSync(explicit)) {
    found = explicit;
  } else if (!explicit) {
    try {
      const res = await pi.exec("bash", ["-lc", BROWSER_CANDIDATES.map((c) => `command -v '${c}'`).join("; "), "2>/dev/null"], {
        timeout: 10_000,
      });
      found = res.stdout.split("\n").map((l) => l.trim()).find((l) => l && existsSync(l)) ?? null;
      if (!found && process.env.RIFTOR_BROWSER_DIR) {
        const res2 = await pi.exec(
          "bash",
          ["-lc", `find '${shq(process.env.RIFTOR_BROWSER_DIR)}' -maxdepth 5 -type f \\( -name headless_shell -o -name chrome \\) -perm -u+x 2>/dev/null | head -1`],
          { timeout: 10_000 },
        );
        const hit = res2.stdout.trim();
        if (hit && existsSync(hit)) found = hit;
      }
    } catch {
      found = null;
    }
  }
  browserPathCache = { value: found };
  return found;
}

/** Split a URL into the components an attacker can control. */
function urlParts(rawUrl: string): { base: string; origin: string; path: string; query: string; hash: string } {
  const u = new URL(rawUrl);
  return {
    base: `${u.origin}${u.pathname}`,
    origin: u.origin,
    path: u.pathname,
    query: u.search.replace(/^\?/, ""),
    hash: u.hash.replace(/^#/, ""),
  };
}

function snippetIndexed(text: string, start: number, end: number): string {
  const from = Math.max(0, start - 30);
  const to = Math.min(text.length, end + 30);
  return text.slice(from, to).replace(/\s+/g, " ");
}

/**
 * Build lead cards from captured JavaScript. `texts` are concatenated script
 * bodies; postMessage listeners are detected per file so they can be reported
 * as their own entry point.
 */
function domAuditReport(target: string, texts: string[], warnings: string[] = []): DomAuditReport {
  const corpus = texts.join("\n");
  const sourceCounts = new Map<string, number>();
  const sinkCounts = new Map<string, { count: number; snippets: string[] }>();

  for (const pattern of DOM_SOURCE_PATTERNS) {
    let n = 0;
    for (let m = pattern.re.exec(corpus); m !== null; m = pattern.re.exec(corpus)) {
      n++;
      if (pattern.re.lastIndex === m.index) pattern.re.lastIndex++;
    }
    if (n > 0) sourceCounts.set(pattern.id, n);
  }
  for (const pattern of DOM_SINK_PATTERNS) {
    let n = 0;
    const snippets: string[] = [];
    for (let m = pattern.re.exec(corpus); m !== null; m = pattern.re.exec(corpus)) {
      n++;
      if (snippets.length < 3) snippets.push(snippetIndexed(corpus, m.index, m.index + m[0].length));
      if (pattern.re.lastIndex === m.index) pattern.re.lastIndex++;
    }
    if (n > 0) sinkCounts.set(pattern.id, { count: n, snippets });
  }

  const sources = DOM_SOURCE_PATTERNS.filter((p) => sourceCounts.has(p.id));
  const sinks = DOM_SINK_PATTERNS.filter((p) => sinkCounts.has(p.id));
  const cards = buildLeadCards(sources, sinks);
  const executableSinks = new Set(
    DOM_SINK_PATTERNS.filter((p) => p.tag === "sink").map((p) => p.id),
  );
  const payload = DOM_XSS_PAYLOADS[0] ?? { payload: "<img src=x onerror=alert(1)>", name: "img-onerror", executable: true };
  const probes: DomSinkProbe[] = cards.map((card, index) => ({
    index,
    src: card.source.id,
    sink: card.sink.id,
    entrySource: card.source.id,
    payload: payload.payload,
    executable: executableSinks.has(card.sink.id),
    url: urlWithEntry(target, firstEntryForSource(card.source.id), payload.payload),
    verdict: "unverified",
  }));

  return {
    target,
    scripts: texts.length,
    pairs: probes.length,
    probes,
    confirmed: 0,
    sources: [...sourceCounts.entries()].map(([id, count]) => ({ id, count })),
    sinks: [...sinkCounts.entries()].map(([id, v]) => ({ id, count: v.count })),
    warnings,
  };
}

interface JxscoutArtifact {
  scripts?: Array<{ url?: string; content?: string; code?: string; body?: string }>;
  requests?: Array<{ url?: string; content?: string }>;
  target?: string;
  url?: string;
  warnings?: string[];
}

/** Parse jxscout output: an in-memory export, a JSON object, or a directory of captured files. */
interface JxscoutCorpus {
  texts: string[];
  warnings: string[];
  ok: boolean;
}

async function readJxscoutCorpus(pi: ExtensionApi, artifactPath: string, target: string): Promise<JxscoutCorpus> {
  const texts: string[] = [];
  const warnings: string[] = [];
  let isFile = false;
  let exists = false;
  try {
    const st = await stat(artifactPath);
    exists = true;
    isFile = st.isFile();
  } catch {
    exists = false;
  }
  if (!exists) {
    warnings.push(`jxscout artifact "${artifactPath}" not found; auditing the target's own script tags instead.`);
  } else if (isFile) {
    const raw = await readFile(artifactPath, "utf8");
    try {
      const parsed = JSON.parse(raw) as JxscoutArtifact;
      for (const script of parsed.scripts ?? []) {
        const body = script.content ?? script.code ?? script.body;
        if (body) texts.push(body);
      }
      for (const req of parsed.requests ?? []) {
        if (req.content) texts.push(req.content);
      }
      if (texts.length === 0) texts.push(raw);
    } catch {
      texts.push(raw);
    }
  } else {
    const res = await pi.exec("bash", ["-lc", `find '${shq(artifactPath)}' -type f \\( -name '*.js' -o -name '*.json' \\) -size -4M | head -2000 | xargs -r cat`], {
      timeout: 60_000,
    });
    if (res.stdout.trim()) texts.push(res.stdout);
    else warnings.push(`No .js/.json files under jxscout artifact "${artifactPath}".`);
  }
  return { texts, warnings, ok: texts.length > 0 };
}


interface BrowserProbeResult {
  url: string;
  controlUrl?: string;
  title: string;
  verdict: "confirmed" | "no-execution" | "blocked" | "error";
  markerPresent: boolean;
  alertFired: boolean;
  controlClean: boolean;
  note: string;
  capturedAt: string;
  engine?: BrowserEngineInfo;
  fingerprint?: BrowserFingerprint;
}

export interface BrowserConfirmOptions {
  /** URL that already carries the payload in the entry component under test. */
  probeUrl: string;
  /** Same page with no payload; a marker already present here invalidates the probe. */
  controlUrl: string;
  payload: string;
  entry: DomEntry;
  timeoutMs?: number;
  engine?: BrowserEngine;
  headless?: "true" | "virtual";
  humanize?: boolean;
  geoip?: boolean;
  proxy?: string;
  profileDir?: string;
}

function browserRuntimeDir(): string {
  return process.env.RIFTOR_BROWSER_DIR || join(process.cwd(), ".riftor", "browser");
}


/** Hosts referenced anywhere in a JSON argument tree, for scope checks before a Burp call. */
function probeValueTargets(value: unknown, depth = 0): string[] {
  const out: string[] = [];
  if (depth > 4 || value == null) return out;
  if (typeof value === "string") {
    const url = /\bhttps?:\/\/[^\s"'<>]+/i.exec(value);
    if (url) {
      try {
        out.push(new URL(url[0]).hostname);
      } catch {
        // ignore malformed
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) out.push(...probeValueTargets(item, depth + 1));
    return out;
  }
  if (typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) out.push(...probeValueTargets(item, depth + 1));
  }
  return [...new Set(out)];
}

/**
 * Environment for the browser child process. The agent's session token, engagement id and
 * the optional OSINT API keys are stripped: a stealth browser runs untrusted page JavaScript,
 * so it must never be able to read Riftor's credentials from its own environment.
 */
const SCRUBBED_ENV_KEYS = [
  "RIFTOR_SESSION_TOKEN",
  "RIFTOR_API_URL",
  "RIFTOR_ENGAGEMENT_ID",
  "RIFTOR_SESSION_ID",
  "RIFTOR_NONCE",
  "SHODAN_API_KEY",
  "GITHUB_TOKEN",
  "GITHUB_PAT",
  "CAIDO_TOKEN",
];

export /**
 * Camoufox resolves its build through the user cache dir. Point that at the Riftor
 * runtime only when a build is actually provisioned there; otherwise keep the host
 * cache (a build may already exist) and never force an online fetch mid-probe.
 */
function camoufoxCacheHome(): string | null {
  const runtimeCache = join(browserRuntimeDir(), "cache");
  if (existsSync(join(runtimeCache, "camoufox", "browsers", "official"))) return runtimeCache;
  const hostCache = join(process.env.HOME ?? "", ".cache");
  if (existsSync(join(hostCache, "camoufox", "browsers", "official"))) return hostCache;
  return null;
}

export function browserEnvPrefix(browserPath: string | null, profileDir: string): string {
  const dir = browserRuntimeDir();
  // `env` parses its options before any assignment, so `-u` must come first; this
  // coreutils build rejects a `--` terminator, so none is emitted (nothing can glue).
  const unset = SCRUBBED_ENV_KEYS.map((key) => `-u ${key}`).join(" ");
  const assignments = [
    `PLAYWRIGHT_BROWSERS_PATH='${shq(join(dir, "browsers"))}'`,
    // camoufox resolves its build from the user cache dir; XDG_CACHE_HOME redirects it.
    ...(camoufoxCacheHome() ? [`XDG_CACHE_HOME='${shq(camoufoxCacheHome()!)}'`] : []),
    `RIFTOR_PROFILE_DIR='${shq(profileDir)}'`,
  ];
  if (browserPath) assignments.push(`RIFTOR_BROWSER_PATH='${shq(browserPath)}'`);
  return `env ${unset} ${assignments.join(" ")} `;
}

/** Per-engagement profile so an authenticated walk stays authenticated across probes. */
function engagementProfileDir(): string {
  const eng = process.env.RIFTOR_ENGAGEMENT_ID || "local";
  return join(browserRuntimeDir(), "profiles", eng.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

/**
 * Firefox refuses to start on a profile another instance holds. A stealth browser must
 * keep one profile (cookie/login state is the point), so probes queue on a per-profile
 * lock instead of racing, and a profile left behind by a killed process is reclaimed.
 *//**
 * Firefox refuses to start on a profile another instance holds, and a killed browser
 * leaves `lock`/`.parentlock` behind. The kernel owns the lock instead of our own
 * bookkeeping: flock is released the moment the holding process dies, so no staleness
 * heuristic (and no `pgrep` whose pattern matches its own command line) is needed.
 */
function profileLockCommand(profileDir: string, cmd: string): string {
  const lockPath = join(profileDir, ".riftor.lock");
  mkdirSync(profileDir, { recursive: true });
  return `flock -w 180 '${shq(lockPath)}' -c '${shq(cmd)}'`;
}



/** Generated probe script; exported so a test can prove it parses for both engines. */
export function confirmScript(options: BrowserConfirmOptions): string {
  // No top-level browser import: each engine is loaded lazily so the runtime only
  // needs the package actually selected.
  const script = `
const probeUrl = ${JSON.stringify(options.probeUrl)};
const controlUrl = ${JSON.stringify(options.controlUrl)};
const entry = ${JSON.stringify(options.entry)};
const payload = ${JSON.stringify(options.payload)};
const timeout = ${String(options.timeoutMs ?? 15_000)};

// Markup the payload introduces. A marker only counts when it is absent from the clean control page.
const marker = (payload.match(/onerror=|onload=|ontoggle=|srcdoc|<iframe|<script|javascript:/i) || ["<img"])[0];
const engine = ${JSON.stringify(options.engine ?? "camoufox")};
const profileDir = ${JSON.stringify(options.profileDir ?? "")};
const humanize = ${options.humanize !== false};
const headless = ${JSON.stringify(options.headless ?? "true")};
const proxy = ${JSON.stringify(options.proxy ?? "")};

// Launch through a helper so both engines expose the same { browser, context }.
async function launch() {
  if (engine === "chromium") {
    // The runtime installs playwright-core; the full playwright package is not provisioned.
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.RIFTOR_BROWSER_PATH || undefined,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    return { browser, context: await browser.newContext({ ignoreHTTPSErrors: true }), version: browser.version() };
  }
  const { Camoufox } = await import("camoufox");
  const launchOpts = {
    headless: headless === "virtual" ? "virtual" : true,
    humanize,
    geoip: ${JSON.stringify(options.geoip !== false)},
    os: "linux",
    ...(proxy ? { proxy: { server: proxy } } : {}),
    ...(profileDir
      ? { persistent_context: true, user_data_dir: profileDir }
      : {}),
  };
  const ctx = await Camoufox(launchOpts);
  // With a persistent profile Camoufox returns the context itself.
  const context = profileDir ? ctx : await ctx.newContext({ ignoreHTTPSErrors: true });
  const browser = profileDir ? context.browser() : ctx;
  return { browser, context, version: browser ? browser.version() : "camoufox" };
}

async function probe(context, url, inject) {
  const page = await context.newPage();
  let alertFired = false;
  page.on("dialog", async (d) => { alertFired = true; await d.dismiss(); });
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    if (inject) {
      if (entry === "postmessage") {
        await page.evaluate((p) => window.dispatchEvent(new MessageEvent("message", { data: p, origin: location.origin })), payload);
      } else if (entry === "hash") {
        await page.evaluate(() => window.dispatchEvent(new HashChangeEvent("hashchange")));
      } else if (entry === "popstate") {
        await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
      }
    }
    await page.waitForTimeout(3000);
    const state = await page.evaluate((m) => {
      const html = String(document.documentElement.innerHTML || "");
      return {
        markerPresent: html.includes(m),
        scriptCount: document.scripts.length,
        title: document.title,
      };
    }, marker);
    return { ...state, alertFired, error: null };
  } catch (error) {
    return { markerPresent: false, scriptCount: 0, title: "", alertFired, error: String(error && error.message || error) };
  } finally {
    await page.close().catch(() => {});
  }
}

let browser = null;
try {
  const launched = await launch();
  browser = launched.browser;
  const { context, version } = launched;
  const main = await probe(context, probeUrl, true);
  const control = await probe(context, controlUrl, false);

  // A page that already ships the marker cannot attribute it to the payload.
  const controlClean = !control.markerPresent;
  let verdict = "no-execution";
  let note = "No DOM execution observed.";
  if (main.alertFired && controlClean) {
    verdict = "confirmed";
    note = "alert() fired on the payload URL; the control page stayed silent.";
  } else if (!controlClean) {
    verdict = "blocked";
    note = "The clean control page already contains the marker, so the behavior is page-wide, not payload-specific.";
  } else if (main.markerPresent && main.scriptCount > 1) {
    verdict = "confirmed";
    note = "Payload markup landed in the DOM and spawned a script element; the control page stayed clean.";
  } else if (main.markerPresent) {
    note = "Payload landed as markup but did not execute; possible HTML injection or a CSP-protected sink.";
  } else if (main.error) {
    verdict = "error";
    note = main.error;
  }
  const fingerprintPage = await context.newPage();
  await fingerprintPage.goto("about:blank");
  const fingerprint = await fingerprintPage.evaluate(() => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl");
    const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
    return {
      userAgent: navigator.userAgent,
      webdriver: navigator.webdriver,
      plugins: navigator.plugins.length,
      languages: navigator.languages.join(","),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      screen: screen.width + "x" + screen.height,
      webglVendor: dbg && gl ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) + " / " + gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "none",
      headlessHint: /HeadlessChrome|Headless/i.test(navigator.userAgent),
    };
  });
  await fingerprintPage.close();

  console.log(JSON.stringify({
    url: probeUrl,
    controlUrl,
    title: main.title,
    verdict,
    markerPresent: main.markerPresent,
    alertFired: main.alertFired,
    controlClean,
    note,
    engine: { engine, version, spoofed: engine === "camoufox" },
    fingerprint,
  }));
} catch (error) {
  console.log(JSON.stringify({ url: probeUrl, verdict: "error", note: String(error && error.message || error) }));
} finally {
  // Closing a persistent Camoufox context can hang; the result is already printed,
  // so bound the cleanup and exit explicitly rather than blocking the caller.
  if (browser) {
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  }
  process.exit(0);
}
`;
  return script;
}

export default function riftorExtension(pi: ExtensionApi) {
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
  let localScope: Scope | null = null;
  let cachedSnapshot: EngagementSnapshot | null = null;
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

  async function refreshSnapshot(): Promise<EngagementSnapshot | null> {
    if (!client.isConnected) return null;
    try {
      cachedSnapshot = await client.getSnapshot();
    } catch {
      // Keep last cached snapshot on transient error
    }
    return cachedSnapshot;
  }

  function currentScope(): Scope | null {
    return cachedSnapshot?.engagement.scope ?? localScope;
  }

  function assertScopeForHost(host: string) {
    const scope = currentScope();
    if (!scope) return;
    const res = evaluateScopeHost(host, scope);
    if (res.verdict === "out_of_scope") {
      throw new Error(`BLOCKED: ${res.message}`);
    }
    if (res.verdict === "unlisted" && scope.mode === "strict") {
      throw new Error(`BLOCKED (strict scope): ${res.message}`);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    await refreshSnapshot();
    ctx.ui?.setStatus?.("riftor", client.isConnected ? `RIFTOR:${role.toUpperCase()}` : "RIFTOR:LOCAL");
  });

  pi.on("before_agent_start", async (event) => {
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
    await refreshSnapshot();
    const scope = currentScope();
    const input = (event.input ?? {}) as Record<string, unknown>;

    const caidoSenders = new Set([
      "caido_send_request",
      "caido_batch_send",
      "caido_edit_request",
      "caido_race_window_send",
    ]);

    if (caidoSenders.has(event.toolName) && scope) {
      const hosts = extractCaidoHosts(event.toolName, input);
      for (const host of hosts) {
        if (isLoopbackHost(host) || isInfraHost(host)) continue;
        const verdict = evaluateScopeHost(host, scope);
        if (verdict.verdict === "out_of_scope" || (verdict.verdict === "unlisted" && scope.mode === "strict")) {
          const reason = `Blocked ${event.toolName}: ${verdict.message}`;
          if (!ctx.hasUI) return { block: true, reason };
          const ok = await ctx.ui.confirm(
            verdict.verdict === "out_of_scope" ? "Out-of-Scope Target" : "Unlisted Host (Strict Scope)",
            `${event.toolName} targets "${host}".\n${verdict.message}\n\nAllow anyway?`,
          );
          if (!ok) return { block: true, reason };
        }
      }
    }

    const browserTargets =
      event.toolName === "riftor_browser"
        ? [input.url, input.controlUrl]
        : event.toolName === "riftor_dom_audit"
          ? [input.target]
          : event.toolName === "riftor_probe"
            ? [input.url]
            : [];
    for (const raw of browserTargets) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      let host: string;
      try {
        host = new URL(raw).hostname;
      } catch {
        return { block: true, reason: `Blocked ${event.toolName}: "${raw}" is not a valid http(s) URL.` };
      }
      if (!scope) continue;
      if (isLoopbackHost(host) || isInfraHost(host)) continue;
      const verdict = evaluateScopeHost(host, scope);
      if (verdict.verdict === "out_of_scope" || (verdict.verdict === "unlisted" && scope.mode === "strict")) {
        const reason = `Blocked ${event.toolName}: ${verdict.message}`;
        if (!ctx.hasUI) return { block: true, reason };
        const ok = await ctx.ui.confirm(
          verdict.verdict === "out_of_scope" ? "Out-of-Scope Browser Target" : "Unlisted Browser Target",
          `${event.toolName} will load "${host}" in a headless browser.\n${verdict.message}\n\nAllow anyway?`,
        );
        if (!ok) return { block: true, reason };
      }
    }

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

      if (scope) {
        const hosts = extractHostsFromCommand(cmd);
        for (const host of hosts) {
          if (isInfraHost(host) || isLoopbackHost(host)) continue;
          const verdict = evaluateScopeHost(host, scope);
          if (verdict.verdict === "out_of_scope" || (verdict.verdict === "unlisted" && scope.mode === "strict")) {
            const reason = `Blocked bash command: ${verdict.message}`;
            if (!ctx.hasUI) return { block: true, reason };
            const ok = await ctx.ui.confirm(
              verdict.verdict === "out_of_scope" ? "Out-of-Scope Bash Target" : "Unlisted Bash Target",
              `${verdict.message}\n\nCommand:\n${cmd}\n\nAllow anyway?`,
            );
            if (!ok) return { block: true, reason };
          }
        }
      }
    }

    return undefined;
  });

  pi.on("tool_result", async (event) => {
    if (event.isError || !client.isConnected) return;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const toTick: string[] = [];

    if (event.toolName === "riftor_recon") {
      const tasks =
        input.task === "batch"
          ? Array.isArray(input.batchTasks)
            ? (input.batchTasks as string[])
            : ["subdomains", "ports", "tech", "headers", "dns", "whois"]
          : typeof input.task === "string"
            ? [input.task]
            : [];
      for (const taskName of tasks) {
        for (const itemName of RECON_TASK_CHECKS[taskName] ?? []) {
          toTick.push(itemName);
        }
      }
    } else if (event.toolName === "riftor_http") {
      toTick.push("Security headers review");
    } else if (event.toolName === "riftor_browser" && input.probe !== false) {
      toTick.push("DOM-based XSS");
    } else if (event.toolName === "riftor_probe") {
      const cls = input.vulnClass as ProbeClass | undefined;
      if (cls) for (const item of PROBE_CLASS_CHECKS[cls] ?? []) toTick.push(item);
    } else if (event.toolName === "riftor_dom_audit") {
      toTick.push("DOM source/sink audit");
      if (input.confirm === true) toTick.push("DOM-based XSS");
      if (input.entry === "postmessage") toTick.push("Postmessage vulnerabilities");
    }

    for (const itemName of new Set(toTick)) {
      try {
        await client.updateMethodology(itemName, true, `auto: ${event.toolName}`);
      } catch {
        // best-effort auto tick
      }
    }
  });

  pi.registerCommand("riftor", {
    description: "Show Riftor engagement and scope status",
    handler: async (_args, ctx) => {
      const snap = await refreshSnapshot();
      const s = snap?.engagement.scope ?? localScope;
      const summary = s
        ? `Riftor (${role}) | Target: ${s.target} (${s.mode}) | Findings: ${snap?.findings.length ?? localFindings.length} | Assets: ${snap?.assets.length ?? 0}`
        : "Riftor active (no scope set)";
      ctx.ui.notify(summary, "info");
    },
  });

  // 1. Scope tool
  pi.registerTool({
    name: "riftor_scope",
    label: "Scope",
    description: "Manage authorized engagement scope: view, set, add_inscope, add_outofscope, check.",
    promptGuidelines: ["Always verify scope with riftor_scope before testing any new host."],
    parameters: objSchema({
      action: enumSchema(["view", "set", "add_inscope", "add_outofscope", "check"]),
      target: strSchema("Primary target name or domain", true),
      platform: strSchema("Program platform (HackerOne, Bugcrowd, Private)", true),
      bountyRange: strSchema("Bounty range", true),
      inScope: arrSchema(strSchema(), "In-scope hosts, wildcards, or CIDRs", true),
      outOfScope: arrSchema(strSchema(), "Out-of-scope exclusions", true),
      mode: enumSchema(["strict", "flexible"], "Scope enforcement mode", true),
      host: strSchema("Host to check or add", true),
      notes: strSchema("Rules of engagement notes", true),
    }),
    async execute(_id, params) {
      await refreshSnapshot();
      if (params.action === "view") {
        const s = currentScope();
        return { content: [{ type: "text", text: s ? JSON.stringify(s, null, 2) : "No scope configured." }] };
      }
      if (params.action === "check") {
        if (!params.host) throw new Error("host is required for check");
        const res = evaluateScopeHost(params.host, currentScope());
        return { content: [{ type: "text", text: res.message }], details: res };
      }
      if (params.action === "set") {
        const next: Scope = {
          target: params.target || currentScope()?.target || "unknown",
          platform: params.platform,
          bountyRange: params.bountyRange,
          inScope: params.inScope ?? (params.target ? [params.target] : []),
          outOfScope: params.outOfScope ?? [],
          mode: params.mode ?? currentScope()?.mode ?? "strict",
          notes: params.notes,
        };
        if (client.isConnected) {
          const updated = await client.updateScope(next);
          await refreshSnapshot();
          return { content: [{ type: "text", text: `Scope updated:\n${JSON.stringify(updated, null, 2)}` }] };
        }
        localScope = next;
        return { content: [{ type: "text", text: `Local scope set:\n${JSON.stringify(next, null, 2)}` }] };
      }
      if ((params.action === "add_inscope" || params.action === "add_outofscope") && params.host) {
        const existing = currentScope() ?? {
          target: params.host,
          inScope: [],
          outOfScope: [],
          mode: "strict",
        };
        const updatedScope: Scope = {
          ...existing,
          inScope: params.action === "add_inscope" ? [...new Set([...existing.inScope, params.host])] : existing.inScope,
          outOfScope: params.action === "add_outofscope" ? [...new Set([...existing.outOfScope, params.host])] : existing.outOfScope,
        };
        if (client.isConnected) {
          await client.updateScope(updatedScope);
          await refreshSnapshot();
        } else {
          localScope = updatedScope;
        }
        return { content: [{ type: "text", text: `Added "${params.host}" (${params.action}).` }] };
      }
      throw new Error(`Invalid riftor_scope call for action=${params.action}`);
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
    description: "Run structured, scope-checked reconnaissance (subdomains, ports, tech, dirs, headers, whois, dns, nuclei, ssl, wayback, js_files, params, shodan, github_dorks, batch).",
    promptGuidelines: ["Use batch for initial target discovery; it respects engagement scope and noise profile."],
    parameters: objSchema({
      task: enumSchema([
        "subdomains", "ports", "ports_full", "tech", "dirs", "headers",
        "whois", "dns", "nuclei", "ssl", "wayback", "js_files", "params",
        "shodan", "github_dorks", "batch",
      ]),
      target: strSchema("Target hostname, domain, or IP"),
      options: strSchema("Extra flags", true),
      batchTasks: arrSchema(strSchema(), "Subset of batch tasks", true),
    }),
    async execute(_id, params, signal) {
      await refreshSnapshot();
      assertSafeTarget(params.target);
      assertScopeForHost(params.target);

      const profile = cachedSnapshot?.engagement.noiseProfile ?? noiseProfile;
      const flags = noiseFlags(profile);
      const shodanKey = process.env.SHODAN_API_KEY || "";
      const githubToken = process.env.GITHUB_TOKEN || process.env.GITHUB_PAT || "";
      const cleanTarget = stripWildcardPrefix(params.target);
      const t = shq(cleanTarget);

      const commands: Record<string, string> = {
        subdomains: `( subfinder -d '${t}' -silent 2>/dev/null & curl -s --max-time 10 "https://crt.sh/?q=%25.${t}&output=json" 2>/dev/null | jq -r ".[].name_value" 2>/dev/null & wait ) | sort -u`,
        ports: `nmap -sV --top-ports 1000 ${flags.nmap} '${t}' 2>/dev/null || echo "nmap not installed"`,
        ports_full: `nmap -sV -p- ${flags.nmap} '${t}' 2>/dev/null || echo "nmap not installed"`,
        tech: `( httpx -u '${t}' -tech-detect -status-code -title -follow-redirects -silent 2>/dev/null; whatweb -q '${t}' 2>/dev/null ) || curl -sI "https://${t}"`,
        dirs: `${WORDLIST_RESOLVER}; feroxbuster -u "https://${t}" -w "$WL" --silent ${flags.ferox} 2>/dev/null || ffuf -u "https://${t}/FUZZ" -w "$WL" -mc 200,301,302,403 ${flags.ffufRate} -s 2>/dev/null || gobuster dir -u "https://${t}" -w "$WL" -q 2>/dev/null || echo "No dir brute tool installed"`,
        headers: `curl -sI -L --max-time 10 "https://${t}" && echo "---" && curl -sI -L --max-time 10 "http://${t}"`,
        whois: `whois '${t}' 2>/dev/null || echo "whois not installed"`,
        dns: `for rt in A AAAA NS MX TXT CNAME SOA; do echo "=== $rt ==="; dig "$rt" '${t}' +short 2>/dev/null; done`,
        nuclei: `nuclei -u "https://${t}" -severity critical,high,medium ${flags.nucleiRate} -silent 2>/dev/null || echo "nuclei not installed"`,
        ssl: `echo | openssl s_client -connect '${t}:443' -servername '${t}' 2>/dev/null | openssl x509 -noout -subject -issuer -dates -ext subjectAltName 2>/dev/null || echo "SSL check failed"`,
        wayback: `( curl -s --max-time 15 "https://web.archive.org/cdx/search/cdx?url=*.${t}/*&output=text&fl=original&collapse=urlkey" 2>/dev/null & gau '${t}' 2>/dev/null & wait ) | sort -u | head -300`,
        js_files: `curl -s --max-time 10 "https://${t}" | grep -oE 'src="[^"]*\\.js[^"]*"' | sed 's/src="//;s/"//' | head -100`,
        params: `curl -s --max-time 15 "https://web.archive.org/cdx/search/cdx?url=*.${t}/*&output=text&fl=original&collapse=urlkey" 2>/dev/null | grep "?" | sort -u | head -200`,
        shodan: shodanKey
          ? `curl -s --max-time 15 "https://api.shodan.io/dns/domain/${t}?key=${shq(shodanKey)}" 2>/dev/null | head -c 8000`
          : `echo "SHODAN_API_KEY not configured in environment."`,
        github_dorks: githubToken
          ? `curl -s --max-time 15 -H "Authorization: token ${shq(githubToken)}" "https://api.github.com/search/code?q=${t}+password+OR+secret+OR+api_key&per_page=15" 2>/dev/null | head -c 8000`
          : `echo "GITHUB_TOKEN not configured in environment."`,
      };

      let cmdToRun = "";
      if (params.task === "batch") {
        const tasks: string[] = Array.isArray(params.batchTasks) && params.batchTasks.length > 0
          ? params.batchTasks
          : ["subdomains", "ports", "tech", "headers", "dns", "whois"];
        const parts = tasks
          .filter((name) => commands[name])
          .map((name) => `( echo "=== ${name.toUpperCase()} ===" && (${commands[name]}) 2>&1 ) &`);
        if (parts.length === 0) throw new Error("No valid batchTasks provided.");
        cmdToRun = `export PATH="$PATH:$HOME/go/bin"\n${parts.join("\n")}\nwait`;
      } else {
        const base = commands[params.task];
        if (!base) throw new Error(`Unsupported recon task: ${params.task}`);
        cmdToRun = `export PATH="$PATH:$HOME/go/bin"; ${base}`;
      }

      const res = await pi.exec("bash", ["-c", cmdToRun], { signal, timeout: 180_000 });
      const raw = truncateText((res.stdout || "") + (res.stderr ? `\nSTDERR: ${res.stderr}` : ""));

      // Best-effort asset ingestion on subdomain/url discoveries
      if (client.isConnected) {
        const baseHost = cleanTarget.toLowerCase();
        const discoveredSubs = [...new Set(raw.match(/[a-z0-9.-]+\.[a-z]{2,}/gi) ?? [])]
          .map((h) => h.toLowerCase())
          .filter((h) => h === baseHost || h.endsWith(`.${baseHost}`))
          .slice(0, 60);
        if (discoveredSubs.length > 0) {
          try {
            await client.bulkAddAssets(
              discoveredSubs.map((sub) => ({
                kind: sub === baseHost ? "root_domain" : "subdomain",
                value: sub,
                parentValue: sub === baseHost ? undefined : baseHost,
              })),
            );
          } catch {
            // non-fatal
          }
        }
      }

      return {
        content: [{ type: "text", text: wrapUntrusted(raw || "(no output)", nonce, `recon:${params.task}:${params.target}`) }],
        details: { task: params.task, target: params.target, exitCode: res.code },
      };
    },
  });

  // 4. HTTP probe tool
  pi.registerTool({
    name: "riftor_http",
    label: "HTTP",
    description: "Send a scope-checked HTTP request via curl, optionally saving the exchange into the evidence chain.",
    parameters: objSchema({
      url: strSchema("Target URL"),
      method: enumSchema(["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"], "HTTP method", true),
      headers: arrSchema(strSchema(), "Headers as 'Key: Value'", true),
      body: strSchema("Request body", true),
      cookie: strSchema("Cookie header value", true),
      followRedirects: boolSchema("Follow redirects (default true)", true),
      insecure: boolSchema("Skip TLS verification", true),
      saveEvidenceTitle: strSchema("If set, store this exchange in the Riftor evidence vault", true),
      findingId: strSchema("Optional finding ID to link saved evidence", true),
    }),
    async execute(_id, params, signal) {
      await refreshSnapshot();
      let host: string;
      try {
        host = new URL(params.url).hostname;
      } catch {
        throw new Error(`Invalid URL: ${params.url}`);
      }
      assertScopeForHost(host);

      const method = params.method || "GET";
      let cmd = `curl -s -w '\\n---HTTP_CODE:%{http_code}---\\n---TIME_TOTAL:%{time_total}---' -D - -X '${shq(method)}'`;
      if (params.followRedirects !== false) cmd += " -L";
      if (params.insecure) cmd += " -k";
      if (params.cookie) cmd += ` -b '${shq(params.cookie)}'`;
      if (Array.isArray(params.headers)) {
        for (const h of params.headers) cmd += ` -H '${shq(h)}'`;
      }
      if (params.body) cmd += ` -d '${shq(params.body)}'`;
      cmd += ` '${shq(params.url)}'`;

      const res = await pi.exec("bash", ["-c", cmd], { signal, timeout: 30_000 });
      const rawOutput = truncateText(res.stdout || res.stderr || "(no response)");

      if (params.saveEvidenceTitle && client.isConnected) {
        try {
          await client.addEvidence({
            findingId: params.findingId,
            kind: "http_exchange",
            title: params.saveEvidenceTitle,
            rawRequest: `${method} ${params.url}\n${(params.headers ?? []).join("\n")}${params.body ? `\n\n${params.body}` : ""}`,
            rawResponse: rawOutput,
            curlCommand: cmd,
          });
        } catch {
          // non-fatal
        }
      }

      return {
        content: [{ type: "text", text: wrapUntrusted(rawOutput, nonce, `http:${method}:${params.url}`) }],
        details: { url: params.url, method, exitCode: res.code },
      };
    },
  });

  // 4b. Browser tool — real DOM navigation with Playwright, execution confirmation
  pi.registerTool({
    name: "riftor_browser",
    label: "Browser",
    description: "Drive a headless Chromium DOM: open scope-checked URLs, fire/detect DOM XSS sources (fragment, query, path, postMessage), and confirm script execution behind a negative control.",
    promptGuidelines: [
      "A DOM XSS claim is only real when riftor_browser reports verdict=confirmed on the payload URL while the control URL stays clean. HTML insertion or DevTools-console execution is not XSS.",
    ],
    parameters: objSchema({
      url: strSchema("In-scope URL to load (http/https)"),
      probe: boolSchema("Run DOM XSS confirmation against the URL (default true)", true),
      payload: strSchema("Payload to inject (default <img src=x onerror=alert(1)>)", true),
      entry: enumSchema(["hash", "path", "query", "postmessage", "none"], "Which URL component carries the payload (default hash)", true),
      sink: strSchema("Sink being tested, e.g. innerHTML, eval (informational, stored in the report)", true),
      controlUrl: strSchema("Negative-control URL without the payload (defaults to the clean base URL)", true),
      engine: enumSchema(["camoufox", "chromium"], "Browser engine (default camoufox: patched Firefox, webdriver hidden)", true),
      humanize: boolSchema("Human-like mouse/keyboard timing (camoufox only, default true)", true),
      headless: enumSchema(["true", "virtual"], "true = headless; virtual = real window on Xvfb (camoufox only, default true)", true),
      geoip: boolSchema("Derive timezone/locale/WebRTC from the egress IP (default true)", true),
      proxy: strSchema("Proxy URL for the probe, e.g. http://user:pass@host:8080", true),
      saveEvidenceTitle: strSchema("If set, store the probe transcript in the evidence vault", true),
      findingId: strSchema("Optional finding ID to link saved evidence", true),
    }),
    async execute(_id, params, signal) {
      await refreshSnapshot();
      let host: string;
      try {
        host = new URL(params.url).hostname;
      } catch {
        throw new Error(`Invalid URL: ${params.url}`);
      }
      assertScopeForHost(host);

      const entry: DomEntry = (params.entry as DomEntry) ?? "hash";
      if (entry === "path") {
        throw new Error("entry=path is not supported by riftor_browser; choose hash, query, or postmessage.");
      }
      const shouldProbe = params.probe !== false;
      const payload = params.payload || DOM_XSS_PAYLOADS[0]?.payload || "<img src=x onerror=alert(1)>";
      const probeUrl = shouldProbe && entry !== "none" ? urlWithEntry(params.url, entry, payload) : params.url;
      const controlUrl = params.controlUrl || urlParts(params.url).base;
      const engine: BrowserEngine = (params.engine as BrowserEngine) ?? "camoufox";
      if (params.proxy) assertSafeTarget(new URL(params.proxy.replace(/^[a-z]+:\/\//i, "")).hostname);
      const profileDir = engagementProfileDir();

      const browserPath = engine === "chromium" ? await resolveBrowserPath(pi) : null;
      const runtimeDir = browserRuntimeDir();
      const scriptPath = join(runtimeDir, `probe-${randomBytes(6).toString("hex")}.mjs`);
      const script = confirmScript({
        probeUrl,
        controlUrl,
        payload,
        entry,
        timeoutMs: 20_000,
        engine,
        humanize: params.humanize,
        headless: params.headless,
        geoip: params.geoip,
        proxy: params.proxy,
        profileDir,
      });
      await writeFile(scriptPath, script, "utf8");

      const cmd = `cd '${shq(runtimeDir)}' && ${browserEnvPrefix(browserPath, profileDir)}bun '${shq(scriptPath)}'`;
      let res: ExtensionExecResult;
      try {
        res = await pi.exec("bash", ["-lc", profileLockCommand(profileDir, cmd)], { signal, timeout: 240_000 });
      } finally {
        await rm(scriptPath, { force: true }).catch(() => {});
      }

      const stdout = (res.stdout || "").trim();
      let result: BrowserProbeResult;
      try {
        const parsed = JSON.parse(stdout.split("\n").filter(Boolean).pop() ?? "{}") as Partial<BrowserProbeResult>;
        result = {
          url: typeof parsed.url === "string" ? parsed.url : probeUrl,
          controlUrl,
          title: typeof parsed.title === "string" ? parsed.title : "",
          verdict: (parsed.verdict as BrowserProbeResult["verdict"]) ?? "error",
          markerPresent: Boolean(parsed.markerPresent),
          alertFired: Boolean(parsed.alertFired),
          controlClean: Boolean(parsed.controlClean),
          note: typeof parsed.note === "string" ? parsed.note : "No structured output.",
          capturedAt: new Date().toISOString(),
          engine: parsed.engine,
          fingerprint: parsed.fingerprint,
        };
      } catch {
        result = {
          url: probeUrl,
          title: "",
          verdict: "error",
          markerPresent: false,
          alertFired: false,
          controlClean: false,
          note: truncateText(`${stdout}\n${res.stderr || ""}`.trim() || "Browser produced no output.").slice(0, 1200),
          capturedAt: new Date().toISOString(),
        };
      }

      if (params.saveEvidenceTitle && client.isConnected) {
        try {
          await client.addEvidence({
            findingId: params.findingId,
            kind: "browser_probe",
            title: params.saveEvidenceTitle,
            rawRequest: [
            `${entry.toUpperCase()} ${probeUrl}`,
            `control: ${controlUrl}`,
            `payload: ${payload}`,
            `engine: ${result.engine?.engine ?? engine} ${result.engine?.version ?? ""} (spoofed=${result.engine?.spoofed ?? false})`,
            `fingerprint: ${JSON.stringify(result.fingerprint ?? {})}`,
          ].join("\n"),
            rawResponse: JSON.stringify(result, null, 2),
            curlCommand: `riftor_browser url=${probeUrl}`,
          });
        } catch {
          // non-fatal
        }
      }

      const summary = [
        `verdict: ${result.verdict}${result.verdict === "confirmed" ? " (script execution reproduced)" : ""}`,
        `probe: ${probeUrl}`,
        `control: ${controlUrl}`,
        `alert: ${result.alertFired} | payload markup in DOM: ${result.markerPresent} | control clean: ${result.controlClean} | title: ${result.title || "(none)"}`,
        `note: ${result.note}`,
        params.sink ? `sink under test: ${params.sink}` : "",
      ].filter(Boolean).join("\n");

      return {
        content: [{ type: "text", text: wrapUntrusted(summary, nonce, `browser:${host}`) }],
        details: result,
      };
    },
  });

  // 4c. DOM source/sink audit — lead cards from captured JavaScript
  pi.registerTool({
    name: "riftor_dom_audit",
    label: "DOM Audit",
    description: "Scan captured JavaScript (jxscout artifact, file, or the target's own script tags) for DOM XSS sources and sinks, emit prioritized source->sink lead cards, and optionally confirm leads with riftor_browser.",
    promptGuidelines: [
      "Feed leads to riftor_browser or delegated testers; only verdict=confirmed leads are findings.",
      "Prefer a jxscout capture of the authenticated and unauthenticated walk over a single script-tag harvest.",
    ],
    parameters: objSchema({
      target: strSchema("In-scope base URL to audit"),
      artifactPath: strSchema("jxscout export directory or JSON file (default: scrape the target's own script tags)", true),
      limit: numSchema("Max lead cards to probe or report (default 20, max 100)", true),
      confirm: boolSchema("Confirm executable leads with a real browser (default false)", true),
      engine: enumSchema(["camoufox", "chromium"], "Browser engine for confirmations (default camoufox)", true),
      proxy: strSchema("Proxy URL applied to every confirmation", true),
      entry: enumSchema(["hash", "path", "query", "postmessage", "none"], "Force one entry point for every probe", true),
      saveEvidenceTitle: strSchema("If set, store the audit report in the evidence vault", true),
      findingId: strSchema("Optional finding ID to link saved evidence", true),
    }),
    async execute(_id, params, signal) {
      await refreshSnapshot();
      let host: string;
      try {
        host = new URL(params.target).hostname;
      } catch {
        throw new Error(`Invalid target URL: ${params.target}`);
      }
      assertScopeForHost(host);

      const limit = Math.min(100, Math.max(1, Number(params.limit ?? 20) || 20));
      const corpus = await readJxscoutCorpus(pi, params.artifactPath ?? "", params.target);

      let texts = corpus.texts;
      if (texts.length === 0) {
        const origin = new URL(params.target).origin;
        const listed = await pi.exec("bash", ["-lc", `curl -s --max-time 15 -L '${shq(params.target)}' | grep -Eo 'src="[^"]+\\.js[^"]*"' | sed 's/src="//;s/"$//' | head -50`], {
          signal,
          timeout: 30_000,
        });
        const urls = listed.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 50)
          .map((u) => (u.startsWith("http") ? u : u.startsWith("/") ? `${origin}${u}` : `${origin}/${u}`));
        if (urls.length > 0) {
          const fetched = await pi.exec(
            "bash",
            ["-lc", urls.map((u) => `curl -s --max-time 20 -L '${shq(u)}'`).join("\n")],
            { signal, timeout: 120_000 },
          );
          if (fetched.stdout.trim()) texts = [fetched.stdout];
        }
      }

      const report = domAuditReport(params.target, texts, corpus.warnings);
      const forcedEntry = (params.entry as DomEntry | undefined) ?? undefined;

      const chosen = report.probes.slice(0, limit).map((probe) => {
        const natural = firstEntryForSource(probe.src);
        const entryToUse = forcedEntry && forcedEntry !== "none" ? forcedEntry : natural === "none" ? "hash" : natural;
        const entrySource = natural === "none" || natural === entryToUse ? probe.src : `hash->${probe.sink}`;
        return {
          ...probe,
          entrySource,
          url: urlWithEntry(params.target, entryToUse, probe.payload),
        };
      });
      for (const probe of chosen) {
        try {
          assertScopeForHost(new URL(probe.url ?? params.target).hostname);
        } catch {
          probe.verdict = "blocked";
          probe.note = "Probe URL fell outside engagement scope.";
        }
      }

      if (params.confirm) {
        const engine: BrowserEngine = (params.engine as BrowserEngine) ?? "camoufox";
        if (params.proxy) assertSafeTarget(new URL(params.proxy.replace(/^[a-z]+:\/\//i, "")).hostname);
        const browserPath = engine === "chromium" ? await resolveBrowserPath(pi) : null;
        const runtimeDir = browserRuntimeDir();
        const profileDir = engagementProfileDir();
        for (const probe of chosen) {
          if (probe.verdict === "blocked" || !probe.executable || !probe.url) continue;
          const scriptPath = join(runtimeDir, `audit-${randomBytes(6).toString("hex")}.mjs`);
          const entry = forcedEntry && forcedEntry !== "none" ? forcedEntry : firstEntryForSource(probe.entrySource);
          await writeFile(
            scriptPath,
            confirmScript({
              probeUrl: probe.url,
              payload: probe.payload,
              entry,
              controlUrl: urlParts(params.target).base,
              timeoutMs: 15_000,
              engine,
              proxy: params.proxy,
              profileDir,
            }),
            "utf8",
          );
          const res = await pi.exec(
            "bash",
            ["-lc", profileLockCommand(profileDir, `cd '${shq(runtimeDir)}' && ${browserEnvPrefix(browserPath, profileDir)}bun '${shq(scriptPath)}'`)],
            { signal, timeout: 180_000 },
          );
          await rm(scriptPath, { force: true }).catch(() => {});
          const last = (res.stdout || "").trim().split("\n").filter(Boolean).pop();
          try {
            const parsed = JSON.parse(last ?? "{}") as Partial<BrowserProbeResult>;
            probe.verdict = (parsed.verdict as DomSinkProbe["verdict"]) ?? "error";
            probe.note = parsed.note;
            probe.title = parsed.title;
            if (parsed.engine) report.engine = parsed.engine;
            if (probe.verdict === "confirmed") report.confirmed++;
          } catch {
            probe.verdict = "error";
            probe.note = truncateText((res.stderr || res.stdout || "no output").trim()).slice(0, 400);
          }
        }
      }

      report.pairs = chosen.length;
      report.probes = chosen;

      if (params.saveEvidenceTitle && client.isConnected) {
        try {
          await client.addEvidence({
            findingId: params.findingId,
            kind: "dom_audit",
            title: params.saveEvidenceTitle,
            rawRequest: `DOM audit ${params.target}${params.artifactPath ? ` from ${params.artifactPath}` : ""}`,
            rawResponse: JSON.stringify(report, null, 2),
            curlCommand: `riftor_dom_audit target=${params.target}`,
          });
        } catch {
          // non-fatal
        }
      }

      const summary = [
        `DOM audit ${report.target}: ${report.scripts} script bodies, ${report.sources.length} sources, ${report.sinks.length} sinks, ${report.pairs} lead cards, ${report.confirmed} confirmed`,
        report.sources.length ? `sources: ${report.sources.map((s) => `${s.id}(${s.count})`).join(", ")}` : "sources: none",
        report.sinks.length ? `sinks: ${report.sinks.map((s) => `${s.id}(${s.count})`).join(", ")}` : "sinks: none",
        ...report.warnings.map((w) => `warning: ${w}`),
        "",
        ...report.probes.map(
          (p) => `#${p.index} [${p.verdict}] ${p.src} -> ${p.sink}${p.executable ? "" : " (non-executable sink)"}\n    ${p.url}\n    ${p.note ?? ""}`,
        ),
      ].join("\n");

      return {
        content: [{ type: "text", text: wrapUntrusted(summary, nonce, `dom-audit:${host}`) }],
        details: report,
      };
    },
  });

  // 4d. Injection probe — SQL, NoSQL, LFI, SSRF, command, SSTI, CRLF
  pi.registerTool({
    name: "riftor_probe",
    label: "Probe",
    description: "Test one parameter for SQL injection, NoSQL injection, LFI/path traversal, SSRF, command injection, SSTI or CRLF injection. Each class is confirmed by its own oracle (database error, known file content, metadata keys, command output) with a negative control, never by response length alone.",
    promptGuidelines: [
      "A confirmed verdict means the class-specific oracle fired on the payload and stayed silent on the control value; report only those.",
      "verdict=likely is a differential, not a vulnerability: inspect the response before claiming impact.",
      "Time-based payloads (sqli_blind, command_injection_blind) only run with intrusive=true; ask before enabling them.",
    ],
    parameters: objSchema({
      url: strSchema("In-scope URL accepting the parameter"),
      vulnClass: enumSchema(["sqli", "nosql", "lfi", "ssrf", "cmd", "ssti", "crlf"], "Injection class to test"),
      param: strSchema("Parameter/header/cookie name to inject into"),
      location: enumSchema(["query", "body", "json", "header", "cookie"], "Where the parameter lives (default query)", true),
      method: enumSchema(["GET", "POST"], "HTTP method (defaults to POST for body/json, GET otherwise)", true),
      value: strSchema("Benign baseline value (class-dependent default)", true),
      payloads: arrSchema(strSchema(), "Custom payloads; defaults come from the class pack", true),
      intrusive: boolSchema("Also run time-based payloads (default false)", true),
      maxPayloads: numSchema("Cap payloads per run (default 12, max 40)", true),
      saveEvidenceTitle: strSchema("If set, store the confirmed exchange in the evidence vault", true),
      findingId: strSchema("Optional finding ID to link saved evidence", true),
    }),
    async execute(_id, params, signal) {
      await refreshSnapshot();
      let host: string;
      try {
        host = new URL(params.url).hostname;
      } catch {
        throw new Error(`Invalid URL: ${params.url}`);
      }
      assertScopeForHost(host);

      const probeClass = params.vulnClass as ProbeClass;
      if (!PROBE_CLASSES.includes(probeClass)) throw new Error(`Unsupported vulnClass: ${params.vulnClass}`);
      const location = ((params.location as ProbeLocation) ?? "query") satisfies ProbeLocation;
      if (!PROBE_LOCATIONS.includes(location)) throw new Error(`Unsupported location: ${params.location}`);
      const param = String(params.param || "").trim();
      if (!param) throw new Error("param is required");
      const method = (params.method as "GET" | "POST") ?? (location === "body" || location === "json" ? "POST" : "GET");
      const limit = Math.min(40, Math.max(1, Number(params.maxPayloads ?? 12) || 12));

      const pack = probeClass === "cmd" ? (params.intrusive ? "command_injection_blind" : "command_injection") : probeClass === "sqli" ? (params.intrusive ? "sqli_blind" : "sqli") : probeClass === "lfi" ? "path_traversal" : probeClass === "ssrf" ? "ssrf" : probeClass === "nosql" ? "nosql" : probeClass === "ssti" ? "ssti" : "crlf";
      const supplied = Array.isArray(params.payloads) && params.payloads.length > 0 ? params.payloads : payloadsFor(pack);
      const chosenPayloads = supplied.slice(0, limit);
      if (chosenPayloads.length === 0) throw new Error(`No payloads available for ${probeClass} (${pack}).`);

      const jsonValue = (raw: string) => (raw.trim().startsWith("{") || raw.trim().startsWith("[") ? raw : JSON.stringify(raw));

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
          parts.push("-X", method, "-H", "'Content-Type: application/json'", `--data '${shq(`{"${param}":${jsonValue(value)}}`)}'`);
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
      const controlValue = probeClass === "lfi" ? `riftor-control-${randomBytes(4).toString("hex")}.txt` : `riftor_control_${randomBytes(4).toString("hex")}`;
      const control = await run(controlValue, probeClass === "crlf");

      const baselineObs = { status: baseline.status, bodyLength: baseline.body.length, elapsedMs: baseline.elapsedMs };
      const controlObs = asObservation(control);

      const results: Array<{ payload: string; verdict: string; reason: string; signal?: string; status: number; length: number; elapsedMs: number; body: string }> = [];
      for (const payload of chosenPayloads) {
        const res = await run(payload, probeClass === "crlf");
        const obs = asObservation(res);
        const verdict = classifyProbeResult(probeClass, obs, baselineObs, controlObs, {
          requestedPath: payload,
          intrusive: Boolean(params.intrusive),
        });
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
        if (verdict.verdict === "confirmed" && params.saveEvidenceTitle && client.isConnected) {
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
          break;
        }
      }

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

  // 4e. Burp MCP bridge — use the operator's Burp project (proxy history, Repeater, scanner)
  pi.registerTool({
    name: "riftor_burp",
    label: "Burp MCP",
    description: "Bridge to the operator's Burp Suite MCP server: inspect proxy history and scanner issues, send requests through Burp, and create Repeater tabs. Works against a local Burp or one running on a remote worker reached through a tunnel.",
    promptGuidelines: [
      "Use riftor_burp when the operator has Burp open: its proxy history is authenticated traffic and its scanner issues are already triaged by Burp.",
      "Every call is scope-checked against the engagement; a destination in the tool arguments must be in scope.",
    ],
    parameters: objSchema({
      action: enumSchema(["status", "tools", "call"], "status = connectivity, tools = list Burp tools, call = invoke one"),
      toolName: strSchema("Burp tool name for action=call", true),
      argsJson: strSchema("JSON object of tool arguments, or @/path/to/args.json", true),
    }),
    async execute(_id, params) {
      if (!client.isConnected) throw new Error("riftor_burp requires an active Riftor Control Plane connection.");

      if (params.action === "status") {
        const status = await client.burpStatus();
        return {
          content: [{ type: "text", text: status.configured ? JSON.stringify(status, null, 2) : "Burp MCP is not configured. Set BURP_MCP_URL (e.g. http://127.0.0.1:9876) in the control plane environment or secrets.json." }],
          details: status,
        };
      }

      if (params.action === "tools") {
        const { tools } = await client.burpTools();
        const text = tools.length === 0 ? "Burp MCP returned no tools." : tools.map((t) => `- ${t.name}${t.description ? ` — ${t.description}` : ""}`).join("\n");
        return { content: [{ type: "text", text }], details: { count: tools.length } };
      }

      if (params.action === "call") {
        if (!params.toolName) throw new Error("toolName is required for action=call");
        let args: Record<string, unknown> = {};
        if (typeof params.argsJson === "string" && params.argsJson.trim()) {
          const raw = params.argsJson.trim();
          const jsonText = raw.startsWith("@") ? await readFile(raw.slice(1), "utf8") : raw;
          const parsed = JSON.parse(jsonText) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("argsJson must be a JSON object");
          args = parsed as Record<string, unknown>;
        }
        // Local pre-check so an out-of-scope destination never leaves this machine.
        for (const target of probeValueTargets(args)) assertScopeForHost(target);
        const res = await client.burpCall(params.toolName, args);
        return {
          content: [{ type: "text", text: wrapUntrusted(truncateText(JSON.stringify(res.result, null, 2)), nonce, `burp:${params.toolName}`) }],
          details: { tool: params.toolName },
        };
      }

      throw new Error(`Unknown action: ${params.action}`);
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
    description: "Store hash-chained PoC scripts, raw HTTP dumps, Caido request references, or existing files as tamper-evident evidence.",
    parameters: objSchema({
      action: enumSchema(["save", "attach", "list", "from_caido"]),
      findingId: strSchema("Finding ID to link evidence to", true),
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
        return { content: [{ type: "text", text: `Chain valid: ${res.chainValid}\n${JSON.stringify(res.evidence, null, 2)}` }] };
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
      const rel = String(params.outputPath || `reports/report-${format}.${ext}`).replace(/^\/+/, "").replace(/\.\.(\/|$)/g, "");
      const cwd = ctx.cwd || process.cwd();
      const full = join(cwd, rel);
      const dir = full.slice(0, full.lastIndexOf("/"));
      if (dir) await mkdir(dir, { recursive: true });
      await writeFile(full, bytes);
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
