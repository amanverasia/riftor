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
export const LFI_FILE_SIGNATURES: ReadonlyArray<{ path: string; platform: string; signatures: string[] }> = [
  { path: "/etc/passwd", platform: "linux", signatures: ["root:x:0:0:", "root:*:0:0:", "daemon:x:1:1:"] },
  { path: "win.ini", platform: "windows", signatures: ["[fonts]", "[extensions]", "for 16-bit app support"] },
  { path: "C:\\Windows\\win.ini", platform: "windows", signatures: ["[fonts]", "[extensions]"] },
  { path: "/proc/self/environ", platform: "linux", signatures: ["PATH=", "HOME="] },
  { path: "/etc/hostname", platform: "linux", signatures: [] },
  { path: "web.config", platform: "windows", signatures: ["<configuration>", "<system.web>"] },
];

/** Keys that only a reachable internal service or cloud metadata endpoint returns. */
export const SSRF_SIGNATURES: ReadonlyArray<{ target: string; signatures: string[] }> = [
  { target: "AWS IMDS", signatures: ["ami-id", "instance-id", "instance-type", "iam/security-credentials"] },
  { target: "GCP metadata", signatures: ["computemetadata", "metadata-flavor", "project/project-id"] },
  { target: "Azure IMDS", signatures: ["vmname", "azenvironment", "managedidentity"] },
  { target: "Alibaba metadata", signatures: ["instance-id", "region-id"] },
  { target: "Docker API", signatures: ["apiversion", "\"containers\"", "docker"] },
  { target: "Redis", signatures: ["redis_version", "-err unknown command"] },
  { target: "Elasticsearch", signatures: ["\"cluster_name\"", "you know, for search"] },
  { target: "Consul", signatures: ["consul", "\"raft\"", "uptime_in_seconds"] },
];

/** Command-execution output. */
export const CMD_SIGNATURES: ReadonlyArray<{ signature: string; note: string }> = [
  { signature: "uid=0(root)", note: "root shell output" },
  { signature: "uid=", note: "id(1) output" },
  { signature: "gid=", note: "id(1) output" },
  { signature: "volume serial number", note: "Windows dir output" },
  { signature: "root:x:0", note: "file read via command execution" },
];

/** Template engines evaluate arithmetic; 7*7 renders as 49 only when evaluated. */
export const SSTI_EVALUATION_SIGNATURE = "49";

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
  const entry = LFI_FILE_SIGNATURES.find((file) => requestedPath.toLowerCase().includes(file.path.toLowerCase().split("/").pop() ?? ""));
  const candidates = entry ? entry.signatures : LFI_FILE_SIGNATURES.flatMap((file) => file.signatures);
  return containsAny(body, candidates);
}

export function matchSsrfSignature(body: string): string | null {
  for (const entry of SSRF_SIGNATURES) {
    const hit = containsAny(body, entry.signatures);
    if (hit) return `${entry.target}: ${hit}`;
  }
  return null;
}

export function matchCmdSignature(body: string): string | null {
  const lower = body.toLowerCase();
  for (const entry of CMD_SIGNATURES) {
    if (lower.includes(entry.signature)) return entry.signature;
  }
  return null;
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
 * same shape; if the control already produces the signal, the signal belongs to
 * the page, not the payload, so the verdict is `blocked`.
 */
export function classifyProbeResult(
  probeClass: ProbeClass,
  obs: ProbeObservation,
  baseline: ProbeBaseline,
  control: ProbeObservation | null,
  options: { requestedPath?: string; intrusive?: boolean; timingThresholdMs?: number } = {},
): ProbeClassification {
  const controlSignal =
    probeClass === "sqli"
      ? matchSqlError(control?.body ?? "")?.signature ?? null
      : probeClass === "lfi"
        ? matchLfiSignature(control?.body ?? "", options.requestedPath ?? "")
        : probeClass === "ssrf"
          ? matchSsrfSignature(control?.body ?? "")
          : probeClass === "cmd"
            ? matchCmdSignature(control?.body ?? "")
            : null;

  const guard = (signal: string | null): ProbeClassification | null => {
    if (signal && controlSignal && controlSignal === signal) {
      return { verdict: "blocked", reason: `Negative control also produced "${signal}"; the signal is page-wide, not payload-specific.`, signal, basis: "none" };
    }
    return null;
  };

  if (probeClass === "sqli") {
    const hit = matchSqlError(obs.body);
    if (hit) {
      return guard(hit.signature) ?? { verdict: "confirmed", reason: `${hit.engine} error message returned for the injected parameter.`, signal: hit.signature, basis: "oracle" };
    }
    const threshold = options.timingThresholdMs ?? 4000;
    if (options.intrusive && obs.elapsedMs - baseline.elapsedMs >= threshold) {
      return { verdict: "confirmed", reason: `Response delayed ${Math.round(obs.elapsedMs - baseline.elapsedMs)}ms versus baseline (time-based SQL injection).`, signal: "time delay", basis: "timing" };
    }
  }

  if (probeClass === "lfi") {
    const hit = matchLfiSignature(obs.body, options.requestedPath ?? "");
    if (hit) {
      return guard(hit) ?? { verdict: "confirmed", reason: `Known file content returned for the requested path ("${hit}").`, signal: hit, basis: "oracle" };
    }
  }

  if (probeClass === "ssrf") {
    const hit = matchSsrfSignature(obs.body);
    if (hit) {
      return guard(hit) ?? { verdict: "confirmed", reason: `Internal service response returned ("${hit}").`, signal: hit, basis: "oracle" };
    }
  }

  if (probeClass === "cmd") {
    const hit = matchCmdSignature(obs.body);
    if (hit) {
      return guard(hit) ?? { verdict: "confirmed", reason: `Command output returned ("${hit}").`, signal: hit, basis: "oracle" };
    }
    const threshold = options.timingThresholdMs ?? 4000;
    if (options.intrusive && obs.elapsedMs - baseline.elapsedMs >= threshold) {
      return { verdict: "confirmed", reason: `Response delayed ${Math.round(obs.elapsedMs - baseline.elapsedMs)}ms versus baseline (time-based command injection).`, signal: "time delay", basis: "timing" };
    }
  }

  if (probeClass === "ssti") {
    const controlHas49 = (control?.body ?? "").includes(SSTI_EVALUATION_SIGNATURE);
    const baselineHas49 = baseline.bodyLength > 0 && (control?.body ?? "").includes(SSTI_EVALUATION_SIGNATURE);
    if (obs.body.includes(SSTI_EVALUATION_SIGNATURE) && !controlHas49 && !baselineHas49) {
      return { verdict: "confirmed", reason: "Template arithmetic evaluated: 7*7 rendered as 49 and the control value did not.", signal: SSTI_EVALUATION_SIGNATURE, basis: "oracle" };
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

/** Values that make a probe land in a syntactically valid place before payloads are applied. */
export function probeBaseValue(probeClass: ProbeClass): string {
  switch (probeClass) {
    case "sqli":
      return "1";
    case "nosql":
      return "1";
    case "lfi":
      return "index";
    case "ssrf":
      return "http://127.0.0.1/";
    case "cmd":
      return "1";
    default:
      return "1";
  }
}
