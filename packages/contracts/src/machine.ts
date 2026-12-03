export type MachineKind = "local" | "ssh" | "remote_daemon";
export type MachineStatus = "online" | "offline" | "degraded" | "unknown";

export interface MachineProviders {
  omp?: string;
  pi?: string;
  claude?: string;
  codex?: string;
}

export interface MachineCapabilities {
  hostname: string;
  os: string;
  isKali: boolean;
  providers: MachineProviders;
  tools: string[];
  wordlists: string[];
  caidoDetected: boolean;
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
