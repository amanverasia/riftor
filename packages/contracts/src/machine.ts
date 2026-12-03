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
