import type {
  BrokenToolInfo,
  Machine,
  MachineReadiness,
  MachineReadinessStatus,
  ProviderReadiness,
  ReadinessIssue,
  SessionProviderBinary,
} from "@riftor/contracts";

export const SESSION_PROVIDERS: readonly SessionProviderBinary[] = ["omp", "pi"];

/** Result of asking one provider for its authenticated model list. */
export interface ProviderModelCheck {
  /** Number of usable models; 0 means the provider started but has no working credentials. */
  modelCount: number;
  /** Set when the check itself failed (spawn error, timeout, node disconnected). */
  error?: string;
}

export interface ReadinessInput {
  /** The machine with its latest probed capabilities. */
  machine: Machine;
  /** Whether the probe reached the machine just now. */
  online: boolean;
  /** Probe / connectivity error, if any. */
  probeError?: string;
  /** Auth checks per installed provider. Providers absent here are reported as `not_checked`. */
  authChecks?: Partial<Record<SessionProviderBinary, ProviderModelCheck>>;
  now?: () => string;
}

function onMachine(machine: Machine): string {
  return machine.kind === "local" ? "on the control-plane host" : `on ${machine.name}`;
}

function sshCommandFor(machine: Machine): string {
  const parts = ["ssh", "-o BatchMode=yes"];
  if (machine.sshPort && machine.sshPort !== 22) parts.push(`-p ${machine.sshPort}`);
  if (machine.sshIdentityFile) parts.push(`-i ${machine.sshIdentityFile}`);
  parts.push(machine.sshTarget ?? "<user@host>", "true");
  return parts.join(" ");
}

function offlineIssue(machine: Machine, probeError?: string): ReadinessIssue {
  if (machine.kind === "ssh") {
    return {
      code: "ssh_unreachable",
      severity: "blocker",
      title: `Cannot reach ${machine.name} over SSH`,
      detail: probeError,
      remediation: [
        `Confirm key-based SSH works without prompts: \`${sshCommandFor(machine)}\``,
        "Check the host is up and reachable from the control plane (Tailscale / VPN), and that the configured port and identity file are correct.",
        "Riftor never prompts for SSH passwords; install your key with `ssh-copy-id` or set an identity file on this machine.",
        `Re-run the check: \`riftor machines probe ${machine.id}\``,
      ],
    };
  }
  return {
    code: "node_offline",
    severity: "blocker",
    title: `Node ${machine.name} is offline`,
    detail: probeError,
    remediation: [
      `On ${machine.name}, start the node daemon: \`riftor node join <control-plane-url> --token <rfn_token> --name ${machine.name}\``,
      "Check the node can reach the control plane (`tailscale status`, `tailscale ping <control-plane-host>`).",
      `If the join token was revoked or expired, mint a new one: \`riftor node token create ${machine.name}\``,
    ],
  };
}

function brokenToolIssue(machine: Machine, tool: BrokenToolInfo): ReadinessIssue {
  const where = onMachine(machine);
  const reason = tool.reason.toLowerCase();
  let remediation: string[];
  if (reason.includes("python httpx")) {
    remediation = [
      `Install ProjectDiscovery httpx ${where}: \`go install -v github.com/projectdiscovery/httpx/cmd/httpx@latest\``,
      "Put it ahead of the Python `httpx` CLI on PATH (e.g. `~/go/bin` first), or remove the Python CLI (`pipx uninstall httpx`).",
    ];
  } else if (reason.includes("interpreter")) {
    remediation = [
      `Reinstall ${tool.name} ${where}; its launcher script points at an interpreter that no longer exists.`,
    ];
  } else {
    remediation = [
      `Run \`${tool.path ?? tool.name} --version\` ${where} to see the failure, then reinstall ${tool.name}.`,
    ];
  }
  remediation.push("Riftor hides broken tools from agents until they pass verification on the next probe.");
  return {
    code: "tool_broken",
    severity: "warning",
    title: `${tool.name} is installed but broken`,
    detail: tool.path ? `${tool.reason} (${tool.path})` : tool.reason,
    remediation,
    tool: tool.name,
  };
}

function rollUp(issues: ReadinessIssue[]): MachineReadinessStatus {
  if (issues.some((i) => i.severity === "blocker")) return "blocked";
  if (issues.length > 0) return "degraded";
  return "ready";
}

/**
 * Turn raw probe + provider auth results into structured pre-launch readiness
 * diagnostics. Pure: no I/O, so the rules are unit-testable.
 */
export function assessMachineReadiness(input: ReadinessInput): MachineReadiness {
  const { machine, online, probeError, authChecks = {} } = input;
  const caps = machine.capabilities;
  const issues: ReadinessIssue[] = [];

  const providers: ProviderReadiness[] = SESSION_PROVIDERS.map((provider) => {
    const binary = caps.providers[provider];
    const base: ProviderReadiness = { provider, installed: Boolean(binary), auth: "not_checked" };
    if (binary) base.binary = binary;
    if (!online || !binary) return base;
    const check = authChecks[provider];
    if (!check) return base;
    if (check.error) return { ...base, auth: "unknown", detail: check.error };
    return { ...base, auth: check.modelCount > 0 ? "ok" : "missing", modelCount: check.modelCount };
  });

  if (!online) {
    issues.push(offlineIssue(machine, probeError));
    // Capabilities are stale while offline; don't stack tool/provider issues on top.
    return finish(input, providers, [], [], issues);
  }

  const installed = providers.filter((p) => p.installed);
  if (installed.length === 0) {
    issues.push({
      code: "provider_missing",
      severity: "blocker",
      title: "No agent runtime installed",
      detail: "Neither `omp` nor `pi` was found on PATH (also checked ~/.bun/bin, ~/go/bin, /opt/homebrew/bin, /usr/local/bin).",
      remediation: [
        `Install \`omp\` or \`pi\` ${onMachine(machine)} and make sure it is on PATH.`,
        `Re-run the check: \`riftor machines probe ${machine.id}\``,
      ],
    });
  } else {
    const anyAuthOk = installed.some((p) => p.auth === "ok");
    for (const p of installed) {
      if (p.auth === "missing") {
        issues.push({
          code: "provider_auth_missing",
          // Only blocks a launch when no other installed runtime is signed in.
          severity: anyAuthOk ? "warning" : "blocker",
          title: `${p.provider} has no working model credentials`,
          detail: `\`${p.provider}\` started but reported 0 usable models — it was never signed in, or its credentials expired.`,
          remediation: [
            `Run \`${p.provider}\` interactively ${onMachine(machine)} and sign in with \`/login\`, or export a provider API key in the environment the agent runs under.`,
            "If it worked before, the stored credential has likely expired — sign in again.",
            `Re-run the check: \`riftor machines probe ${machine.id}\``,
          ],
          provider: p.provider,
        });
      } else if (p.auth === "unknown") {
        issues.push({
          code: "provider_auth_unknown",
          severity: "warning",
          title: `Could not verify ${p.provider} credentials`,
          detail: p.detail,
          remediation: [
            `Run \`${p.binary ?? p.provider}\` ${onMachine(machine)} to confirm it starts cleanly and is signed in.`,
            `Re-run the check: \`riftor machines probe ${machine.id}\``,
          ],
          provider: p.provider,
        });
      }
    }
  }

  const broken = caps.brokenTools ?? [];
  for (const tool of broken) issues.push(brokenToolIssue(machine, tool));

  if (caps.tools.length === 0) {
    issues.push({
      code: "no_security_tools",
      severity: "warning",
      title: "No verified security tools found",
      detail: "Agents can still use curl-style HTTP via Riftor tools, but recon and scanning tools are unavailable.",
      remediation: [
        `Install the tools you plan to use ${onMachine(machine)} (e.g. nmap, subfinder, httpx, nuclei, ffuf) — Kali ships most of them.`,
        `Re-run the check: \`riftor machines probe ${machine.id}\``,
      ],
    });
  }

  return finish(input, providers, caps.tools, broken, issues);
}

function finish(
  input: ReadinessInput,
  providers: ProviderReadiness[],
  okTools: string[],
  broken: BrokenToolInfo[],
  issues: ReadinessIssue[],
): MachineReadiness {
  const { machine } = input;
  return {
    machineId: machine.id,
    machineName: machine.name,
    kind: machine.kind,
    status: rollUp(issues),
    online: input.online,
    checkedAt: (input.now ?? (() => new Date().toISOString()))(),
    providers,
    tools: { ok: [...okTools], broken: [...broken] },
    issues,
  };
}
