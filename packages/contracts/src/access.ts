export const ACCESS_ROLES = ["admin", "operator", "viewer"] as const;
export type AccessRole = (typeof ACCESS_ROLES)[number];

export type BindMode = "loopback" | "tailscale" | "all";

export interface AccessTokenRecord {
  id: string;
  label: string;
  role: AccessRole;
  engagementId?: string;
  tokenPrefix: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface AuthPrincipal {
  isMaster: boolean;
  role: AccessRole;
  label: string;
  engagementId?: string;
  tokenId?: string;
  /** ISO expiry of the access token backing this principal, when it has one. */
  expiresAt?: string;
}

export interface TailscalePeer {
  id: string;
  hostName: string;
  dnsName: string;
  os: string;
  ips: string[];
  online: boolean;
  tags: string[];
}

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  backendState: string;
  bindMode: BindMode;
  self?: {
    hostName: string;
    dnsName: string;
    ips: string[];
    os: string;
    httpsCapable: boolean;
  };
  peers: TailscalePeer[];
  serveUrl?: string;
  reachableUrls: {
    local: string;
    tailscaleIp?: string;
    tailscaleDns?: string;
    serve?: string;
  };
  error?: string;
}
