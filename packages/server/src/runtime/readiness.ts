import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentSession,
  BrokenToolInfo,
  Machine,
  MachineReadiness,
  MachineReadinessStatus,
  ProviderReadiness,
  ReadinessIssue,
  SessionProviderBinary,
} from "@riftor/contracts";
import { omitUndefined } from "@riftor/contracts";
import { classifySessionError } from "./errorClassifier.ts";

export const SESSION_PROVIDERS: readonly SessionProviderBinary[] = ["omp", "pi"];

/** Result of asking one provider for its authenticated model list. */
export interface ProviderModelCheck {
  /** Number of usable models; 0 means the provider started but has no working credentials. */
  modelCount: number;
  /** Set when the check itself failed (spawn error, timeout, node disconnected). */
  error?: string;
  /** Set when stored credentials or recent runtime diagnostics indicate auth expiration. */
  expiredDetail?: string;
  /** Source of expiration detection (`recent_session` warns rather than hard-blocking launch). */
  expiredSource?: "probe" | "stored_token" | "recent_session";
}

const LLM_API_KEY_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

/**
 * Inspect recent session history on the target machine to surface recent
 * `provider_auth` failures before launching a new session.
 */
export function findRecentProviderAuthError(
  sessions: readonly AgentSession[],
  machineId: string,
  provider: SessionProviderBinary,
  nowMs = Date.now(),
  maxAgeMs = 24 * 60 * 60 * 1000,
): { detail: string; updatedAt: string; sessionId: string } | undefined {
  const matching = sessions
    .filter((s) => s.machineId === machineId && s.provider === provider)
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));

  for (const s of matching) {
    if (s.status === "error") {
      if (s.errorCategory !== "provider_auth") return undefined;
      const ts = Date.parse(s.updatedAt || s.createdAt);
      if (!Number.isFinite(ts) || nowMs - ts > maxAgeMs) return undefined;
      return {
        detail: s.statusDetail || "Provider authentication failed",
        updatedAt: s.updatedAt || s.createdAt,
        sessionId: s.id,
      };
    }
    if (
      s.status === "idle" ||
      s.status === "working" ||
      s.status === "settled" ||
      ((s.status === "stopped" || s.status === "archived") && s.errorCategory !== "provider_auth")
    ) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Inspect parsed `pi/agent/auth.json` contents for expired OAuth credentials
 * without a refresh token. Never returns or logs raw secrets.
 */
export function inspectPiAuthJsonExpiry(
  rawJson: string,
  env: Record<string, string | undefined> = {},
  nowMs = Date.now(),
): { expired: boolean; expiredProviders: string[]; detail?: string } {
  for (const key of LLM_API_KEY_ENV_VARS) {
    if (typeof env[key] === "string" && env[key]!.trim().length > 0) {
      return { expired: false, expiredProviders: [] };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { expired: false, expiredProviders: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { expired: false, expiredProviders: [] };
  }

  const expiredProviders: string[] = [];
  let validCount = 0;

  for (const [providerName, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (rec.type === "api_key" && typeof rec.key === "string" && rec.key.trim().length > 0) {
      validCount++;
      continue;
    }
    if (rec.type === "oauth") {
      const rawExp = typeof rec.expires === "number" && Number.isFinite(rec.expires) ? rec.expires : undefined;
      const expiresMs = rawExp !== undefined ? (rawExp < 1e12 ? rawExp * 1000 : rawExp) : undefined;
      const hasRefresh = typeof rec.refresh === "string" && rec.refresh.trim().length > 0;
      if (expiresMs !== undefined && expiresMs <= nowMs && !hasRefresh) {
        expiredProviders.push(providerName);
      } else {
        validCount++;
      }
    }
  }

  if (expiredProviders.length > 0 && validCount === 0) {
    return {
      expired: true,
      expiredProviders,
      detail: `Stored pi OAuth credential expired (${expiredProviders.join(", ")}) with no refresh token.`,
    };
  }
  return { expired: false, expiredProviders };
}

/**
 * Read local `auth.json` for `pi` and report expired OAuth credentials if all
 * stored entries are expired without refresh tokens or active env API keys.
 */
export function checkLocalPiCredentialExpiry(
  agentDir?: string,
  env: Record<string, string | undefined> = process.env,
  nowMs = Date.now(),
): { expired: boolean; expiredProviders: string[]; detail?: string } {
  const dir = agentDir || env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const authPath = join(dir, "auth.json");
  if (!existsSync(authPath)) return { expired: false, expiredProviders: [] };
  try {
    const raw = readFileSync(authPath, "utf8");
    return inspectPiAuthJsonExpiry(raw, env, nowMs);
  } catch {
    return { expired: false, expiredProviders: [] };
  }
}

export interface ReadinessInput {
  /** The machine with its latest probed capabilities. */
  machine: Machine;
  /** Whether the probe reached the machine just now. */
  online: boolean;
  /** Probe / connectivity error, if any. */
  probeError?: string | undefined;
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
    return omitUndefined<ReadinessIssue>({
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
    });
  }
  return omitUndefined<ReadinessIssue>({
    code: "node_offline",
    severity: "blocker",
    title: `Node ${machine.name} is offline`,
    detail: probeError,
    remediation: [
      `On ${machine.name}, start the node daemon: \`RIFTOR_NODE_TOKEN=<rfn_token> riftor node join <control-plane-url> --name ${machine.name}\` (or pipe it via \`--token-stdin\`),`,
      "Check the node can reach the control plane (`tailscale status`, `tailscale ping <control-plane-host>`).",
      `If the join token was revoked or expired, mint a new one: \`riftor node token create ${machine.name}\``,
    ],
  });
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
    if (check.error) {
      if (classifySessionError(check.error) === "provider_auth") {
        return { ...base, auth: "expired", detail: check.error };
      }
      return { ...base, auth: "unknown", detail: check.error };
    }
    if (check.expiredDetail) {
      return { ...base, auth: "expired", modelCount: check.modelCount, detail: check.expiredDetail };
    }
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
    // Block only when every installed runtime definitively lacks usable credentials; an
    // unverified (`unknown`), unchecked, or warning-only (`recent_session`) runtime might still launch.
    const isDefinitiveFailure = (p: ProviderReadiness) =>
      p.auth === "missing" ||
      (p.auth === "expired" && authChecks[p.provider]?.expiredSource !== "recent_session");
    const allDefinitivelyUnusable = installed.every(isDefinitiveFailure);
    for (const p of installed) {
      if (p.auth === "missing") {
        issues.push({
          code: "provider_auth_missing",
          severity: allDefinitivelyUnusable ? "blocker" : "warning",
          title: `${p.provider} has no working model credentials`,
          detail: `\`${p.provider}\` started but reported 0 usable models, so it has no stored credentials or API key.`,
          remediation: [
            `Run \`${p.provider}\` interactively ${onMachine(machine)} and sign in with \`/login\`, or export a provider API key in the environment the agent runs under.`,
            `Re-run the check: \`riftor machines probe ${machine.id}\``,
          ],
          provider: p.provider,
        });
      } else if (p.auth === "expired") {
        const isRecentOnly = authChecks[p.provider]?.expiredSource === "recent_session";
        issues.push(omitUndefined<ReadinessIssue>({
          code: "provider_auth_expired",
          severity: !isRecentOnly && allDefinitivelyUnusable ? "blocker" : "warning",
          title: isRecentOnly
            ? `${p.provider} credentials may have expired`
            : `${p.provider} credentials have expired`,
          detail: p.detail,
          remediation: [
            `Run \`${p.provider}\` interactively ${onMachine(machine)} and re-authenticate with \`/login\`, or update the exported provider API key.`,
            `Re-run the check: \`riftor machines probe ${machine.id} --refresh\``,
          ],
          provider: p.provider,
        }));
      } else if (p.auth === "unknown") {
        issues.push(omitUndefined<ReadinessIssue>({
          code: "provider_auth_unknown",
          severity: "warning",
          title: `Could not verify ${p.provider} credentials`,
          detail: p.detail,
          remediation: [
            `Run \`${p.binary ?? p.provider}\` ${onMachine(machine)} to confirm it starts cleanly and is signed in.`,
            `Re-run the check: \`riftor machines probe ${machine.id}\``,
          ],
          provider: p.provider,
        }));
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
