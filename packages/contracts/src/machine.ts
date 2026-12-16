export type MachineKind = "local" | "ssh" | "remote_daemon";
export type MachineStatus = "online" | "offline" | "degraded" | "unknown";

export interface MachineProviders {
  omp?: string;
  pi?: string;
  claude?: string;
  codex?: string;
}

export interface BrokenToolInfo {
  name: string;
  path?: string;
  reason: string;
}

export interface ProviderAuthExpiryStatus {
  expired: boolean;
  expiredProviders: string[];
  detail?: string;
}

export interface MachineCapabilities {
  hostname: string;
  os: string;
  isKali: boolean;
  providers: MachineProviders;
  tools: string[];
  brokenTools?: BrokenToolInfo[];
  wordlists: string[];
  caidoDetected: boolean;
  tailscaleIp?: string;
  nodeVersion?: string;
  providerAuthStatus?: Partial<Record<SessionProviderBinary, ProviderAuthExpiryStatus>>;
}

export interface NodeJoinTokenRecord {
  id: string;
  label: string;
  tokenPrefix: string;
  machineId?: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface Machine {
  id: string;
  name: string;
  kind: MachineKind;
  sshTarget?: string;
  sshPort?: number;
  sshIdentityFile?: string;
  remoteWorkdir?: string;
  daemonUrl?: string;
  status: MachineStatus;
  capabilities: MachineCapabilities;
  lastProbedAt?: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Pre-launch readiness diagnostics ──────────────────────────────────────

/** Providers that can host a Riftor session (ACP sessions also run through omp/pi). */
export type SessionProviderBinary = "omp" | "pi";

export type ReadinessIssueCode =
  | "node_offline"
  | "ssh_unreachable"
  | "provider_missing"
  | "provider_auth_missing"
  | "provider_auth_expired"
  | "provider_auth_unknown"
  | "tool_broken"
  | "no_security_tools";

/** `blocker` prevents a session from launching; `warning` degrades it. */
export type ReadinessSeverity = "blocker" | "warning";

export interface ReadinessIssue {
  code: ReadinessIssueCode;
  severity: ReadinessSeverity;
  title: string;
  detail?: string;
  /** Concrete, ordered steps the operator can take to clear the issue. */
  remediation: string[];
  provider?: SessionProviderBinary;
  tool?: string;
}

/**
 * `ok` — the provider lists at least one model with stored credentials;
 * `expired` — stored credentials or recent runtime diagnostics indicate the
 * token/login has expired and needs re-authentication; `missing` — it started
 * but listed no models with credentials; `unknown` — the check itself failed
 * (some runtimes exit instead of listing nothing when unconfigured);
 * `not_checked` — skipped (offline or opted out).
 */
export type ProviderAuthState = "ok" | "expired" | "missing" | "unknown" | "not_checked";

export interface ProviderReadiness {
  provider: SessionProviderBinary;
  installed: boolean;
  binary?: string;
  auth: ProviderAuthState;
  modelCount?: number;
  detail?: string;
}

export type MachineReadinessStatus = "ready" | "degraded" | "blocked";

export interface MachineReadiness {
  machineId: string;
  machineName: string;
  kind: MachineKind;
  status: MachineReadinessStatus;
  online: boolean;
  checkedAt: string;
  providers: ProviderReadiness[];
  tools: { ok: string[]; broken: BrokenToolInfo[] };
  issues: ReadinessIssue[];
}

/** The agent for a session if nobody chose one: omp, unless only pi is installed there. */
export function defaultProvider(machine: Pick<Machine, "capabilities"> | undefined): "omp" | "pi" {
  const { omp, pi } = machine?.capabilities.providers ?? {};
  return pi && !omp ? "pi" : "omp";
}
