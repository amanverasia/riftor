import { describe, expect, test } from "bun:test";
import type { Machine, MachineCapabilities } from "@riftor/contracts";
import { assessMachineReadiness } from "./readiness.ts";

function makeMachine(overrides: Partial<Machine> = {}, caps: Partial<MachineCapabilities> = {}): Machine {
  return {
    id: "mch_test",
    name: "office-kali",
    kind: "remote_daemon",
    status: "online",
    capabilities: {
      hostname: "kali",
      os: "linux/x64",
      isKali: true,
      providers: { omp: "/home/op/.bun/bin/omp" },
      tools: ["nmap", "nuclei"],
      wordlists: [],
      caidoDetected: false,
      ...caps,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const NOW = () => "2026-01-01T00:00:00.000Z";

describe("assessMachineReadiness", () => {
  test("ready when online, a provider is signed in, and tools verify", () => {
    const r = assessMachineReadiness({
      machine: makeMachine(),
      online: true,
      authChecks: { omp: { modelCount: 3 } },
      now: NOW,
    });
    expect(r.status).toBe("ready");
    expect(r.issues).toEqual([]);
    expect(r.providers).toEqual([
      { provider: "omp", installed: true, binary: "/home/op/.bun/bin/omp", auth: "ok", modelCount: 3 },
      { provider: "pi", installed: false, auth: "not_checked" },
    ]);
    expect(r.tools.ok).toEqual(["nmap", "nuclei"]);
    expect(r.checkedAt).toBe(NOW());
  });

  test("offline node is a single node_offline blocker with join guidance", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { brokenTools: [{ name: "httpx", reason: "x" }], tools: [] }),
      online: false,
      probeError: "Node daemon is offline",
      authChecks: { omp: { modelCount: 0 } },
    });
    expect(r.status).toBe("blocked");
    expect(r.issues.map((i) => i.code)).toEqual(["node_offline"]);
    expect(r.issues[0]!.detail).toBe("Node daemon is offline");
    expect(r.issues[0]!.remediation.join("\n")).toContain("riftor node join");
    // Stale capabilities are not re-reported while offline.
    expect(r.providers.every((p) => p.auth === "not_checked")).toBe(true);
    expect(r.tools).toEqual({ ok: [], broken: [] });
  });

  test("unreachable SSH host is ssh_unreachable with a reproducible ssh command", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({ kind: "ssh", sshTarget: "op@10.0.0.5", sshPort: 2222, sshIdentityFile: "~/.ssh/id_test" }),
      online: false,
      probeError: "Permission denied (publickey).",
    });
    expect(r.issues.map((i) => i.code)).toEqual(["ssh_unreachable"]);
    expect(r.issues[0]!.remediation[0]).toContain("ssh -o BatchMode=yes -p 2222 -i ~/.ssh/id_test op@10.0.0.5 true");
  });

  test("no omp or pi installed is a provider_missing blocker", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { providers: { claude: "/usr/bin/claude" } }),
      online: true,
    });
    expect(r.status).toBe("blocked");
    expect(r.issues.map((i) => i.code)).toEqual(["provider_missing"]);
  });

  test("zero models from the only provider blocks as provider_auth_missing", () => {
    const r = assessMachineReadiness({
      machine: makeMachine(),
      online: true,
      authChecks: { omp: { modelCount: 0 } },
    });
    expect(r.status).toBe("blocked");
    expect(r.providers[0]!.auth).toBe("missing");
    const issue = r.issues.find((i) => i.code === "provider_auth_missing")!;
    expect(issue.severity).toBe("blocker");
    expect(issue.provider).toBe("omp");
    expect(issue.remediation.join("\n")).toContain("/login");
  });

  test("missing auth on one provider only warns when another is signed in", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { providers: { omp: "/bin/omp", pi: "/bin/pi" } }),
      online: true,
      authChecks: { omp: { modelCount: 2 }, pi: { modelCount: 0 } },
    });
    expect(r.status).toBe("degraded");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ code: "provider_auth_missing", severity: "warning", provider: "pi" });
  });

  test("missing auth only warns when the other runtime is unverified", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { providers: { omp: "/bin/omp", pi: "/bin/pi" } }),
      online: true,
      authChecks: { omp: { modelCount: 0, error: "RPC process exited (1)" }, pi: { modelCount: 0 } },
    });
    expect(r.status).toBe("degraded");
    expect(r.issues.map((i) => [i.code, i.severity])).toEqual([
      ["provider_auth_unknown", "warning"],
      ["provider_auth_missing", "warning"],
    ]);
  });

  test("blocks when every installed runtime is definitively missing auth", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { providers: { omp: "/bin/omp", pi: "/bin/pi" } }),
      online: true,
      authChecks: { omp: { modelCount: 0 }, pi: { modelCount: 0 } },
    });
    expect(r.status).toBe("blocked");
    expect(r.issues.every((i) => i.code === "provider_auth_missing" && i.severity === "blocker")).toBe(true);
  });

  test("a failed auth check is provider_auth_unknown, not missing", () => {
    const r = assessMachineReadiness({
      machine: makeMachine(),
      online: true,
      authChecks: { omp: { modelCount: 0, error: "Timed out after 10000ms" } },
    });
    expect(r.status).toBe("degraded");
    expect(r.providers[0]).toMatchObject({ auth: "unknown", detail: "Timed out after 10000ms" });
    expect(r.issues.map((i) => i.code)).toEqual(["provider_auth_unknown"]);
  });

  test("unchecked auth raises no provider issue", () => {
    const r = assessMachineReadiness({ machine: makeMachine(), online: true });
    expect(r.status).toBe("ready");
    expect(r.providers[0]!.auth).toBe("not_checked");
  });

  test("broken tools warn with tool-specific remediation", () => {
    const r = assessMachineReadiness({
      machine: makeMachine(
        { kind: "local", name: "local" },
        {
          brokenTools: [
            { name: "httpx", path: "/usr/bin/httpx", reason: "Python httpx CLI found instead of ProjectDiscovery httpx" },
            { name: "sqlmap", path: "/usr/bin/sqlmap", reason: "Missing interpreter: /usr/bin/python2" },
          ],
        },
      ),
      online: true,
      authChecks: { omp: { modelCount: 1 } },
    });
    expect(r.status).toBe("degraded");
    const [httpx, sqlmap] = r.issues;
    expect(httpx).toMatchObject({ code: "tool_broken", tool: "httpx", severity: "warning" });
    expect(httpx!.remediation[0]).toContain("projectdiscovery/httpx");
    expect(httpx!.remediation[0]).toContain("on the control-plane host");
    expect(sqlmap!.remediation[0]).toContain("interpreter");
    expect(r.tools.broken).toHaveLength(2);
  });

  test("no verified tools warns", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { tools: [] }),
      online: true,
      authChecks: { omp: { modelCount: 1 } },
    });
    expect(r.status).toBe("degraded");
    expect(r.issues.map((i) => i.code)).toEqual(["no_security_tools"]);
  });
});
