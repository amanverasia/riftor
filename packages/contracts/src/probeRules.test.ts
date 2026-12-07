import { describe, expect, test } from "bun:test";
import {
  classifyProbeResult,
  isDifferential,
  matchCmdSignature,
  matchLfiSignature,
  matchSqlError,
  matchSsrfSignature,
  PROBE_CLASS_CHECKS,
  PROBE_CLASSES,
  probeBaseValue,
  type ProbeBaseline,
} from "./probeRules.ts";

const baseline: ProbeBaseline = { status: 200, bodyLength: 1000, elapsedMs: 40 };

function obs(body: string, extra: Partial<{ status: number; bodyLength: number; elapsedMs: number; headers: string }> = {}) {
  return {
    status: extra.status ?? 200,
    body,
    bodyLength: extra.bodyLength ?? body.length,
    elapsedMs: extra.elapsedMs ?? 45,
    headers: extra.headers,
  };
}

describe("class oracles", () => {
  test("recognise database error strings across engines", () => {
    expect(matchSqlError("You have an error in your SQL syntax; check the manual")?.engine).toBe("MySQL");
    expect(matchSqlError("pg_query(): syntax error at or near")?.engine).toBe("PostgreSQL");
    expect(matchSqlError("Unclosed quotation mark after the character string")?.engine).toBe("MSSQL");
    expect(matchSqlError("ORA-01756: quoted string not properly terminated")?.engine).toBe("Oracle");
    expect(matchSqlError("nothing interesting here")).toBeNull();
  });

  test("recognise real file contents only", () => {
    expect(matchLfiSignature("root:x:0:0:root:/root:/bin/bash", "/etc/passwd")).toBe("root:x:0:0:");
    expect(matchLfiSignature("[fonts]\n[extensions]", "win.ini")).toBe("[fonts]");
    expect(matchLfiSignature("File not found", "/etc/passwd")).toBeNull();
  });

  test("recognise cloud metadata and internal services", () => {
    expect(matchSsrfSignature('{"ami-id":"i-123"}')).toContain("AWS IMDS");
    expect(matchSsrfSignature("# Server\nredis_version:7.0")).toContain("Redis");
    expect(matchSsrfSignature("404 Not Found")).toBeNull();
  });

  test("recognise command output", () => {
    expect(matchCmdSignature("uid=0(root) gid=0(root) groups=0(root)")).toBe("uid=0(root)");
    expect(matchCmdSignature("invalid input")).toBeNull();
  });

  test("every class maps to a methodology item", () => {
    for (const cls of PROBE_CLASSES) {
      expect(PROBE_CLASS_CHECKS[cls].length).toBeGreaterThan(0);
    }
  });

  test("baseline values are inert, never payload-shaped", () => {
    for (const cls of PROBE_CLASSES) {
      const value = probeBaseValue(cls);
      expect(value).not.toContain("'");
      expect(value).not.toContain("..");
    }
  });
});

describe("classification", () => {
  test("SQL error on the payload confirms, and the control keeps it honest", () => {
    const payload = obs("You have an error in your SQL syntax near '1''");
    const confirmed = classifyProbeResult("sqli", payload, baseline, null);
    expect(confirmed.verdict).toBe("confirmed");
    expect(confirmed.basis).toBe("oracle");

    const pageWide = obs("You have an error in your SQL syntax");
    const blocked = classifyProbeResult("sqli", payload, baseline, pageWide);
    expect(blocked.verdict).toBe("blocked");
  });

  test("LFI requires a known file signature, not a size change", () => {
    const hit = classifyProbeResult("lfi", obs("root:x:0:0:root:/root:/bin/bash"), baseline, obs("not found"), {
      requestedPath: "../../../etc/passwd",
    });
    expect(hit.verdict).toBe("confirmed");
    expect(hit.signal).toBe("root:x:0:0:");

    const miss = classifyProbeResult("lfi", obs("not found", { bodyLength: 1000 }), baseline, obs("not found", { bodyLength: 1000 }), { requestedPath: "../../../etc/passwd" });
    expect(miss.verdict).toBe("no-signal");
  });

  test("SSRF confirms on metadata keys and reports blind response differences as likely", () => {
    expect(classifyProbeResult("ssrf", obs("instance-id: i-123"), baseline, obs("blocked")).verdict).toBe("confirmed");
    const differential = classifyProbeResult("ssrf", obs("something else entirely", { bodyLength: 5000 }), baseline, obs("x"));
    expect(differential.verdict).toBe("likely");
  });

  test("command injection confirms on output, and time-based only when intrusive", () => {
    expect(classifyProbeResult("cmd", obs("uid=0(root) gid=0(root)"), baseline, obs("1")).verdict).toBe("confirmed");

    const slow = obs("1", { elapsedMs: 5200, bodyLength: 1000 });
    expect(classifyProbeResult("cmd", slow, baseline, obs("1", { bodyLength: 1000 })).verdict).toBe("no-signal");
    expect(classifyProbeResult("cmd", slow, baseline, obs("1", { bodyLength: 1000 }), { intrusive: true }).verdict).toBe("confirmed");
  });

  test("time-based SQL injection needs the intrusive flag", () => {
    const slow = obs("1", { elapsedMs: 5300, bodyLength: 1000 });
    expect(classifyProbeResult("sqli", slow, baseline, obs("1", { bodyLength: 1000 })).verdict).toBe("no-signal");
    expect(classifyProbeResult("sqli", slow, baseline, obs("1", { bodyLength: 1000 }), { intrusive: true }).verdict).toBe("confirmed");
  });

  test("SSTI confirms when 7*7 evaluates and the control does not", () => {
    expect(classifyProbeResult("ssti", obs("result: 49", { bodyLength: 1000 }), baseline, obs("result: 1", { bodyLength: 1000 })).verdict).toBe("confirmed");
    expect(classifyProbeResult("ssti", obs("result: 1", { bodyLength: 1000 }), baseline, obs("result: 1", { bodyLength: 1000 })).verdict).toBe("no-signal");
  });

  test("NoSQL confirms when an operator flips a rejected login to success", () => {
    const rejected: ProbeBaseline = { status: 401, bodyLength: 40, elapsedMs: 10 };
    const payload = obs('{"token":"abc"}', { status: 200, bodyLength: 40 });
    const control = obs("bad", { status: 401, bodyLength: 40 });
    expect(classifyProbeResult("nosql", payload, rejected, control).verdict).toBe("confirmed");
    expect(classifyProbeResult("nosql", payload, rejected, obs('{"token":"abc"}', { status: 200 })).verdict).toBe("likely");
  });

  test("CRLF confirms on the injected header and blocks when the control also injects", () => {
    const injected = obs("<html>", { headers: "HTTP/1.1 200 OK\r\nX-Riftor-Injected: 1" });
    expect(classifyProbeResult("crlf", injected, baseline, obs("<html>", { headers: "" })).verdict).toBe("confirmed");
    const controlAlso = obs("<html>", { headers: "X-Riftor-Injected: 1" });
    expect(classifyProbeResult("crlf", injected, baseline, controlAlso).verdict).toBe("blocked");
  });

  test("differential detection is bounded so small markup shifts do not count", () => {
    expect(isDifferential(obs("x", { bodyLength: 1030 }), baseline)).toBe(false);
    expect(isDifferential(obs("x", { bodyLength: 1400 }), baseline)).toBe(true);
    expect(isDifferential(obs("x", { bodyLength: 3000 }), baseline)).toBe(true);
    expect(isDifferential(obs("x", { status: 401 }), baseline)).toBe(true);
  });
});
