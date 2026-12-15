export const NOISE_PROFILES = ["quiet", "balanced", "aggressive"] as const;
export type NoiseProfile = (typeof NOISE_PROFILES)[number];

export const SCOPE_MODES = ["strict", "flexible"] as const;
export type ScopeMode = (typeof SCOPE_MODES)[number];

export interface Scope {
  target: string;
  platform?: string;
  bountyRange?: string;
  inScope: string[];
  outOfScope: string[];
  mode: ScopeMode;
  notes?: string;
}

export const ENGAGEMENT_STATUSES = ["active", "paused", "archived"] as const;
export type EngagementStatus = (typeof ENGAGEMENT_STATUSES)[number];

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

export const ASSET_KINDS = [
  "root_domain",
  "subdomain",
  "ip",
  "cidr",
  "service",
  "app",
  "endpoint",
  "parameter",
] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const ASSET_COVERAGE_STATUSES = ["untested", "in_progress", "tested", "out_of_scope"] as const;
export type AssetCoverageStatus = (typeof ASSET_COVERAGE_STATUSES)[number];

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

export const EXPLORATION_NODE_KINDS = ["goal", "intent", "fact", "finding", "hint"] as const;
export type ExplorationNodeKind = (typeof EXPLORATION_NODE_KINDS)[number];

export const EXPLORATION_NODE_STATUSES = ["open", "in_progress", "completed", "proven", "blocked"] as const;
export type ExplorationNodeStatus = (typeof EXPLORATION_NODE_STATUSES)[number];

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

export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export const FINDING_CONFIDENCES = ["high", "medium", "low"] as const;
export type FindingConfidence = (typeof FINDING_CONFIDENCES)[number];
export const FINDING_STATUSES = ["open", "confirmed", "duplicate", "wontfix", "fixed", "accepted"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];
export const FINDING_REVIEW_STATES = ["needs_review", "approved", "rejected", "needs_more_evidence"] as const;
export type FindingReviewState = (typeof FINDING_REVIEW_STATES)[number];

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

export const EVIDENCE_KINDS = [
  "http_exchange",
  "caido_request",
  "poc_script",
  "command_output",
  "screenshot",
  "file",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_SOURCES = ["caido", "http", "agent", "manual"] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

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
