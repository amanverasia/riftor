/**
 * Injection-probe knowledge shared by the Riftor `riftor_probe` tool.
 *
 * Every probe class is confirmed by an oracle that is specific to what the
 * class leaks — a database error string, a known file's contents, cloud
 * metadata keys, command output — and never by response length alone. A
 * negative control (a benign value of the same shape) must stay silent,
 * which is what separates a real finding from a page that always prints that
 * string.
 */

export type ProbeClass = "sqli" | "nosql" | "lfi" | "ssrf" | "cmd" | "ssti" | "crlf";

export const PROBE_CLASSES: ReadonlyArray<ProbeClass> = ["sqli", "nosql", "lfi", "ssrf", "cmd", "ssti", "crlf"];

export type ProbeLocation = "query" | "body" | "json" | "header" | "cookie";

export const PROBE_LOCATIONS: ReadonlyArray<ProbeLocation> = ["query", "body", "json", "header", "cookie"];

/** A database/client error leaked by an unfiltered injection point. */
export const SQL_ERROR_SIGNATURES: ReadonlyArray<{ engine: string; signature: string }> = [
  { engine: "MySQL", signature: "you have an error in your sql syntax" },
  { engine: "MySQL", signature: "warning: mysql" },
  { engine: "MySQL", signature: "check the manual that corresponds to your mariadb" },
  { engine: "PostgreSQL", signature: "pg_query()" },
  { engine: "PostgreSQL", signature: "pg::syntaxerror" },
  { engine: "PostgreSQL", signature: "syntax error at or near" },
  { engine: "PostgreSQL", signature: "unterminated quoted string" },
  { engine: "MSSQL", signature: "unclosed quotation mark after the character string" },
  { engine: "MSSQL", signature: "incorrect syntax near" },
  { engine: "MSSQL", signature: "microsoft ole db provider for sql server" },
  { engine: "MSSQL", signature: "odbc sql server driver" },
  { engine: "Oracle", signature: "ora-01756" },
  { engine: "Oracle", signature: "ora-00933" },
  { engine: "Oracle", signature: "ora-00936" },
  { engine: "SQLite", signature: "sqlite_error" },
  { engine: "SQLite", signature: "sqlite3.operationalerror" },
  { engine: "Generic", signature: "sqlstate[" },
  { engine: "Generic", signature: "jdbc.sqlexception" },
];

/** Contents that only a real file read produces. */
export const LFI_FILE_SIGNATURES: ReadonlyArray<{ path: string; platform: string; signatures: string[]; allOf?: boolean }> = [
  { path: "/etc/passwd", platform: "linux", signatures: ["root:x:0:0:", "root:*:0:0:", "daemon:x:1:1:"] },
  { path: "win.ini", platform: "windows", signatures: ["[fonts]", "[extensions]", "for 16-bit app support"] },
  { path: "C:\\Windows\\win.ini", platform: "windows", signatures: ["[fonts]", "[extensions]"] },
  // Both keys are required: either alone is ordinary HTML/query-string text.
  { path: "/proc/self/environ", platform: "linux", signatures: ["PATH=/", "HOME=/"], allOf: true },
  { path: "/etc/hostname", platform: "linux", signatures: [] },
  { path: "web.config", platform: "windows", signatures: ["<configuration>", "<system.web>"] },
];

/** Keys that only a reachable internal service or cloud metadata endpoint returns. */
export const SSRF_SIGNATURES: ReadonlyArray<{ target: string; signatures: string[] }> = [
  { target: "AWS IMDS", signatures: ["ami-id", "instance-id", "instance-type", "iam/security-credentials"] },
  { target: "GCP metadata", signatures: ["numeric-project-id", "\"access_token\""] },
  { target: "Azure IMDS", signatures: ["\"vmid\"", "azenvironment", "\"subscriptionid\""] },
  { target: "Alibaba metadata", signatures: ["region-id", "ram/security-credentials"] },
  { target: "Docker API", signatures: ["\"apiversion\"", "\"kernelversion\""] },
  { target: "Redis", signatures: ["redis_version", "-err unknown command"] },
  { target: "Elasticsearch", signatures: ["\"cluster_name\"", "you know, for search"] },
  { target: "Consul", signatures: ["\"datacenter\"", "\"raft\""] },
];

/** Command-execution output. Anchored patterns: a bare `uid=` also appears in ordinary URLs. */
export const CMD_PATTERNS: ReadonlyArray<{ pattern: RegExp; note: string }> = [
  { pattern: /uid=\d+\([a-z_][\w-]*\)\s+gid=\d+\(/i, note: "id(1) output" },
  { pattern: /volume serial number is/i, note: "Windows dir output" },
  { pattern: /root:[x*]:0:0:/, note: "file read via command execution" },
];

/**
 * Template engines evaluate arithmetic. A large, unusual product is used instead of 7*7:
 * "49" appears in prices, years and ids on ordinary pages, 9801547 essentially never does.
 */
export const SSTI_EXPRESSION = "1337*7331";
export const SSTI_EVALUATION_SIGNATURE = "9801547";

export type ProbeVerdict = "confirmed" | "likely" | "no-signal" | "blocked" | "error";

export interface ProbeObservation {
  status: number;
  bodyLength: number;
  elapsedMs: number;
  body: string;
  headers?: string;
}

export interface ProbeBaseline {
  status: number;
  bodyLength: number;
  elapsedMs: number;
  /** Baseline body, used to reject signals the page produces on its own. */
  body?: string;
}

export interface ProbeClassification {
  verdict: ProbeVerdict;
  reason: string;
  /** The matched signature, engine, or file — the evidence a report cites. */
  signal?: string;
  /** How the conclusion was reached: an oracle, a differential, or timing. */
  basis: "oracle" | "differential" | "timing" | "none";
}

function containsAny(haystack: string, needles: ReadonlyArray<string>): string | null {
  const lower = haystack.toLowerCase();
  for (const needle of needles) {
    if (lower.includes(needle.toLowerCase())) return needle;
  }
  return null;
}

export function matchSqlError(body: string): { engine: string; signature: string } | null {
  const lower = body.toLowerCase();
  for (const entry of SQL_ERROR_SIGNATURES) {
    if (lower.includes(entry.signature)) return entry;
  }
  return null;
}

export function matchLfiSignature(body: string, requestedPath: string): string | null {
  const wanted = requestedPath.toLowerCase();
  const entry = LFI_FILE_SIGNATURES.find((file) => {
    const base = file.path.toLowerCase().split(/[\\/]/).pop() ?? "";
    return base !== "" && wanted.includes(base);
  });
  const entries = entry ? [entry] : LFI_FILE_SIGNATURES.filter((file) => !file.allOf);
  for (const file of entries) {
    if (file.allOf) {
      const lower = body.toLowerCase();
      if (file.signatures.length > 0 && file.signatures.every((sig) => lower.includes(sig.toLowerCase()))) return file.signatures.join(" + ");
      continue;
    }
    const hit = containsAny(body, file.signatures);
    if (hit) return hit;
  }
  return null;
}

export function matchSsrfSignature(body: string): string | null {
  for (const entry of SSRF_SIGNATURES) {
    const hit = containsAny(body, entry.signatures);
    if (hit) return `${entry.target}: ${hit}`;
  }
  return null;
}

export function matchCmdSignature(body: string): string | null {
  for (const entry of CMD_PATTERNS) {
    const m = entry.pattern.exec(body);
    if (m) return m[0];
  }
  return null;
}

/**
 * Remove the payload as the server may have echoed it back, so an error page that
 * merely reflects the request cannot satisfy an oracle.
 */
export function stripReflection(body: string, payload: string | undefined): string {
  if (!payload) return body;
  const forms = new Set<string>([payload]);
  try {
    forms.add(decodeURIComponent(payload));
  } catch {
    // not URL-encoded
  }
  forms.add(JSON.stringify(payload).slice(1, -1));
  let out = body;
  for (const form of forms) {
    if (form) out = out.split(form).join("");
  }
  return out;
}

/** A response that differs materially from the benign baseline. */
export function isDifferential(obs: ProbeObservation, baseline: ProbeBaseline): boolean {
  const statusChanged = obs.status !== baseline.status && (obs.status < 400 || baseline.status < 400);
  const lengthDelta = Math.abs(obs.bodyLength - baseline.bodyLength);
  // Require both a ratio and an absolute delta: a 5-byte body versus a 20-byte one
  // is a 75% change that means nothing, while 100 bytes is a real structural shift.
  const lengthChanged = baseline.bodyLength > 0 && lengthDelta >= 50 && lengthDelta / baseline.bodyLength > 0.2;
  return statusChanged || lengthChanged;
}

/**
 * Decide a probe result. `control` is the observation for a benign value of the
 * same shape; if the control (or the baseline page) already produces the signal,
 * the signal belongs to the page, not the payload, so the verdict is `blocked`.
 */
export function classifyProbeResult(
  probeClass: ProbeClass,
  obs: ProbeObservation,
  baseline: ProbeBaseline,
  control: ProbeObservation | null,
  options: { requestedPath?: string; payload?: string; intrusive?: boolean; timingThresholdMs?: number } = {},
): ProbeClassification {
  const requestedPath = options.requestedPath ?? options.payload ?? "";
  const matcher: ((body: string) => string | null) | null =
    probeClass === "sqli"
      ? (body) => matchSqlError(body)?.signature ?? null
      : probeClass === "lfi"
        ? (body) => matchLfiSignature(body, requestedPath)
        : probeClass === "ssrf"
          ? matchSsrfSignature
          : probeClass === "cmd"
            ? matchCmdSignature
            : null;

  const body = stripReflection(obs.body, options.payload);
  const inherited = matcher ? matcher(control?.body ?? "") ?? matcher(baseline.body ?? "") : null;

  const oracle = (signal: string | null, reason: (s: string) => string): ProbeClassification | null => {
    if (!signal) return null;
    if (inherited && inherited === signal) {
      return { verdict: "blocked", reason: `Negative control or baseline also produced "${signal}"; the signal is page-wide, not payload-specific.`, signal, basis: "none" };
    }
    return { verdict: "confirmed", reason: reason(signal), signal, basis: "oracle" };
  };

  // Delay must exceed both the baseline and the negative control, so one slow hop is not a finding.
  const delayMs = obs.elapsedMs - Math.max(baseline.elapsedMs, control?.elapsedMs ?? 0);
  const timing = (kind: string): ProbeClassification | null => {
    const threshold = options.timingThresholdMs ?? 4000;
    if (options.intrusive && delayMs >= threshold) {
      return { verdict: "confirmed", reason: `Response delayed ${Math.round(delayMs)}ms beyond baseline and control (time-based ${kind}).`, signal: "time delay", basis: "timing" };
    }
    return null;
  };

  if (probeClass === "sqli") {
    const hit = matchSqlError(body);
    const verdict = oracle(hit?.signature ?? null, () => `${hit?.engine} error message returned for the injected parameter.`);
    if (verdict) return verdict;
    const t = timing("SQL injection");
    if (t) return t;
  }

  if (probeClass === "lfi") {
    const verdict = oracle(matchLfiSignature(body, requestedPath), (s) => `Known file content returned for the requested path ("${s}").`);
    if (verdict) return verdict;
  }

  if (probeClass === "ssrf") {
    const verdict = oracle(matchSsrfSignature(body), (s) => `Internal service response returned ("${s}").`);
    if (verdict) return verdict;
  }

  if (probeClass === "cmd") {
    const verdict = oracle(matchCmdSignature(body), (s) => `Command output returned ("${s}").`);
    if (verdict) return verdict;
    const t = timing("command injection");
    if (t) return t;
  }

  if (probeClass === "ssti") {
    const sig = SSTI_EVALUATION_SIGNATURE;
    const inControl = (control?.body ?? "").includes(sig);
    const inBaseline = (baseline.body ?? "").includes(sig);
    if (body.includes(sig) && !inControl && !inBaseline) {
      return { verdict: "confirmed", reason: `Template arithmetic evaluated: ${SSTI_EXPRESSION} rendered as ${sig}, and neither the control nor the baseline contains it.`, signal: sig, basis: "oracle" };
    }
  }

  if (probeClass === "nosql") {
    const controlRejected = control !== null && control.status >= 400;
    const flipped = obs.status < 300 && baseline.status >= 400;
    if (flipped && controlRejected) {
      return { verdict: "confirmed", reason: `Operator payload turned a rejected request (baseline ${baseline.status}) into success (${obs.status}) while the control stayed rejected.`, signal: `status ${baseline.status} -> ${obs.status}`, basis: "oracle" };
    }
    if (flipped) {
      return { verdict: "likely", reason: `Operator payload returned ${obs.status} where baseline returned ${baseline.status}, but the control was not rejected.`, basis: "differential" };
    }
  }

  if (probeClass === "crlf") {
    const injected = /x-riftor-injected\s*:/i.test(obs.headers ?? "");
    if (injected) {
      const controlInjected = /x-riftor-injected\s*:/i.test(control?.headers ?? "");
      if (!controlInjected) return { verdict: "confirmed", reason: "Injected response header observed.", signal: "x-riftor-injected", basis: "oracle" };
      return { verdict: "blocked", reason: "Negative control also injected the header.", basis: "none" };
    }
  }

  if (isDifferential(obs, baseline)) {
    // If any unexpected value shifts the response the same way, the shift is not payload-specific.
    if (control && isDifferential(control, baseline)) {
      return { verdict: "no-signal", reason: "Response differs from baseline, but the negative control differs the same way.", basis: "none" };
    }
    return { verdict: "likely", reason: `Response differs from baseline (status ${obs.status} vs ${baseline.status}, length ${obs.bodyLength} vs ${baseline.bodyLength}) but no class-specific oracle fired.`, basis: "differential" };
  }

  return { verdict: "no-signal", reason: "No injection signal.", basis: "none" };
}

/** Methodology checklist item each class satisfies once probed. */
export const PROBE_CLASS_CHECKS: Record<ProbeClass, string[]> = {
  sqli: ["SQL injection"],
  nosql: ["NoSQL injection"],
  lfi: ["Path traversal / LFI"],
  ssrf: ["SSRF"],
  cmd: ["Command injection"],
  ssti: ["Server-side template injection (SSTI)"],
  crlf: ["Header injection / CRLF"],
};

/** Inert baseline values. SSRF uses a non-resolving name so the baseline is never itself an internal request. */
export function probeBaseValue(probeClass: ProbeClass): string {
  switch (probeClass) {
    case "lfi":
      return "index";
    case "ssrf":
      return "http://riftor-baseline.invalid/";
    default:
      return "1";
  }
}

/** A benign value with the same shape as the payloads, used as the negative control. */
export function probeControlValue(probeClass: ProbeClass, nonce: string): string {
  switch (probeClass) {
    case "lfi":
      return `riftor-control-${nonce}.txt`;
    case "ssrf":
      return `http://riftor-control-${nonce}.invalid/`;
    default:
      return `riftor_control_${nonce}`;
  }
}

export interface ProbePlan {
  /** Payload pack names to run, in order. Empty when the request is refused. */
  packs: string[];
  /** Why the request was refused; the caller should surface this instead of sending anything. */
  error?: string;
}

/**
 * Safe-by-default planning. Without `intrusive` a probe sends only read-only payloads
 * (error-based SQL, traversal, command output, SSRF reads, arithmetic, header marker)
 * and only over GET/HEAD. Anything that can change server state or hold a worker
 * (boolean `OR 1=1` payloads, time-based sleeps, POST/PUT/PATCH/DELETE) needs `intrusive`.
 */
export function planProbe(input: { probeClass: ProbeClass; location: ProbeLocation; method: string; intrusive: boolean }): ProbePlan {
  const method = input.method.toUpperCase();
  const readOnly = method === "GET" || method === "HEAD";
  if (!readOnly && !input.intrusive) {
    return {
      packs: [],
      error: `${method} probes can modify data on the target. Re-run with intrusive=true only after the operator has approved state-changing requests; otherwise probe a GET parameter.`,
    };
  }
  if (input.probeClass === "nosql" && input.location !== "json") {
    return { packs: [], error: "NoSQL operator payloads are JSON objects; use location=json (and intrusive=true, since that is a POST)." };
  }
  switch (input.probeClass) {
    case "sqli":
      return { packs: input.intrusive ? ["sqli_probe", "sqli_boolean", "sqli_blind"] : ["sqli_probe"] };
    case "cmd":
      return { packs: input.intrusive ? ["command_injection", "command_injection_blind"] : ["command_injection"] };
    case "lfi":
      return { packs: ["path_traversal"] };
    case "ssrf":
      return { packs: ["ssrf_probe"] };
    case "nosql":
      return { packs: ["nosql"] };
    case "ssti":
      return { packs: ["ssti_probe"] };
    case "crlf":
      return { packs: ["crlf"] };
  }
}
