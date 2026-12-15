export type NoiseProfile = "quiet" | "balanced" | "aggressive";

export type ScopeMode = "strict" | "flexible";

export interface Scope {
  target: string;
  platform?: string;
  bountyRange?: string;
  inScope: string[];
  outOfScope: string[];
  mode: ScopeMode;
  notes?: string;
}

export type EngagementStatus = "active" | "paused" | "archived";

export interface Engagement {
  id: string;
  name: string;
  slug: string;
  workdir: string;
  scope: Scope;
  noiseProfile: NoiseProfile;
  budgetUsd?: number;
  status: EngagementStatus;
  createdAt: string;
  updatedAt: string;
}

export type AssetKind =
  | "root_domain"
  | "subdomain"
  | "ip"
  | "cidr"
  | "service"
  | "app"
  | "endpoint"
  | "parameter";

export type AssetCoverageStatus =
  | "untested"
  | "in_progress"
  | "tested"
  | "out_of_scope";

export interface Asset {
  id: string;
  engagementId: string;
  kind: AssetKind;
  value: string;
  normalizedValue: string;
  parentAssetId?: string;
  coverageStatus: AssetCoverageStatus;
  tags: string[];
  metadata: Record<string, unknown>;
  discoveredBySessionId?: string;
  machineId?: string;
  createdAt: string;
  updatedAt: string;
}

export type ExplorationNodeKind =
  | "goal"
  | "intent"
  | "fact"
  | "finding"
  | "hint";

export type ExplorationNodeStatus =
  | "open"
  | "in_progress"
  | "completed"
  | "proven"
  | "blocked";

export interface ExplorationNode {
  id: string;
  engagementId: string;
  kind: ExplorationNodeKind;
  title: string;
  detail: string;
  status: ExplorationNodeStatus;
  parentId?: string;
  assignedSessionId?: string;
  anchorAssetIds: string[];
  createdAt: string;
  updatedAt: string;
}

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingConfidence = "high" | "medium" | "low";
export type FindingStatus =
  | "open"
  | "confirmed"
  | "duplicate"
  | "wontfix"
  | "fixed"
  | "accepted";
export type FindingReviewState = "needs_review" | "approved" | "rejected" | "needs_more_evidence";

export interface Finding {
  id: string;
  engagementId: string;
  number: number;
  title: string;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  status: FindingStatus;
  description: string;
  endpoint?: string;
  steps: string[];
  impact: string;
  remediation?: string;
  cvss?: string;
  cwe?: string;
  references: string[];
  tags: string[];
  assetIds: string[];
  evidenceIds: string[];
  reviewState?: FindingReviewState;
  reviewRationale?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdBySessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export type EvidenceKind =
  | "http_exchange"
  | "caido_request"
  | "poc_script"
  | "command_output"
  | "screenshot"
  | "file";

export type EvidenceSource = "caido" | "http" | "agent" | "manual";

export interface Evidence {
  id: string;
  engagementId: string;
  findingId?: string;
  assetId?: string;
  kind: EvidenceKind;
  title: string;
  filename?: string;
  filePath?: string;
  caidoRequestId?: string;
  rawRequest?: string;
  rawResponse?: string;
  curlCommand?: string;
  createdBySessionId?: string;
  machineId?: string;
  source?: EvidenceSource;
  hashVersion?: 1 | 2;
  sha256: string;
  prevHash: string;
  createdAt: string;
}

/**
 * A receipt without what it captured, as lists and live events carry it.
 * One captured response can be megabytes, so those are fetched by ID.
 */
export type EvidenceSummary = Omit<Evidence, "rawRequest" | "rawResponse" | "curlCommand">;

export interface MethodologyItem {
  id: string;
  engagementId: string;
  category: string;
  name: string;
  checked: boolean;
  notes?: string;
  updatedAt: string;
}

export interface EngagementNote {
  id: string;
  engagementId: string;
  text: string;
  author: string;
  createdAt: string;
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export function severityRank(severity: string): number {
  return SEVERITY_ORDER[severity as FindingSeverity] ?? 5;
}
