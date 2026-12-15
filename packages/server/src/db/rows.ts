import {
  type AccessRole,
  type AccessTokenRecord,
  type ActivityEvent,
  type ActivityType,
  type AgentRole,
  type AgentSession,
  type ApprovalKind,
  type ApprovalRequest,
  type ApprovalStatus,
  type Asset,
  type AssetCoverageStatus,
  type AssetKind,
  type Engagement,
  type Evidence,
  type EvidenceKind,
  type EvidenceSource,
  type ExplorationNode,
  type ExplorationNodeKind,
  type ExplorationNodeStatus,
  type Finding,
  type FindingConfidence,
  type FindingReviewState,
  type FindingSeverity,
  type FindingStatus,
  type Machine,
  type MachineCapabilities,
  type MachineKind,
  type MachineStatus,
  type NodeJoinTokenRecord,
  type NoiseProfile,
  omitUndefined,
  type ProviderKind,
  type Scope,
  type SessionConnectionWarning,
  type SessionErrorCategory,
  type SessionMessage,
  type SessionMessageKind,
  type SessionMessageRole,
  type SessionStatus,
} from "@riftor/contracts";
import { parseJson, parseList, stringList } from "./util.ts";

// Each function turns a database row into the record that the rest of the server uses.

function parseScope(raw: unknown): Scope {
  const scope = parseJson<Partial<Scope> | null>(String(raw), null) ?? {};
  return {
    ...scope,
    target: String(scope.target ?? ""),
    inScope: stringList(scope.inScope),
    outOfScope: stringList(scope.outOfScope),
    // Anything else comes from a typo. Reading that as flexible would let more hosts through.
    mode: scope.mode === "flexible" ? "flexible" : "strict",
  };
}

export function mapEngagement(r: Record<string, unknown>): Engagement {
  return omitUndefined<Engagement>({
    id: String(r.id),
    name: String(r.name),
    slug: String(r.slug),
    workdir: String(r.workdir),
    scope: parseScope(r.scope_json),
    noiseProfile: String(r.noise_profile) as NoiseProfile,
    budgetUsd: r.budget_usd !== null && r.budget_usd !== undefined ? Number(r.budget_usd) : undefined,
    status: String(r.status) as Engagement["status"],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

export function mapAsset(r: Record<string, unknown>): Asset {
  return omitUndefined<Asset>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    kind: String(r.kind) as AssetKind,
    value: String(r.value),
    normalizedValue: String(r.normalized_value),
    parentAssetId: r.parent_asset_id ? String(r.parent_asset_id) : undefined,
    coverageStatus: String(r.coverage_status) as AssetCoverageStatus,
    tags: parseList(r.tags_json),
    metadata: parseJson<Record<string, unknown>>(String(r.metadata_json), {}),
    discoveredBySessionId: r.discovered_by_session_id ? String(r.discovered_by_session_id) : undefined,
    machineId: r.machine_id ? String(r.machine_id) : undefined,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

export function mapExploration(r: Record<string, unknown>): ExplorationNode {
  return omitUndefined<ExplorationNode>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    kind: String(r.kind) as ExplorationNodeKind,
    title: String(r.title),
    detail: String(r.detail),
    status: String(r.status) as ExplorationNodeStatus,
    parentId: r.parent_id ? String(r.parent_id) : undefined,
    assignedSessionId: r.assigned_session_id ? String(r.assigned_session_id) : undefined,
    anchorAssetIds: parseList(r.anchor_asset_ids_json),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

export function mapFinding(r: Record<string, unknown>): Finding {
  return omitUndefined<Finding>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    number: Number(r.number),
    title: String(r.title),
    severity: String(r.severity) as FindingSeverity,
    confidence: String(r.confidence) as FindingConfidence,
    status: String(r.status) as FindingStatus,
    description: String(r.description),
    endpoint: r.endpoint ? String(r.endpoint) : undefined,
    steps: parseList(r.steps_json),
    impact: String(r.impact),
    remediation: r.remediation ? String(r.remediation) : undefined,
    cvss: r.cvss ? String(r.cvss) : undefined,
    cwe: r.cwe ? String(r.cwe) : undefined,
    references: parseList(r.references_json),
    tags: parseList(r.tags_json),
    assetIds: parseList(r.asset_ids_json),
    evidenceIds: parseList(r.evidence_ids_json),
    reviewState: String(r.review_state ?? "needs_review") as FindingReviewState,
    reviewRationale: r.review_rationale ? String(r.review_rationale) : undefined,
    reviewedBy: r.reviewed_by ? String(r.reviewed_by) : undefined,
    reviewedAt: r.reviewed_at ? String(r.reviewed_at) : undefined,
    createdBySessionId: r.created_by_session_id ? String(r.created_by_session_id) : undefined,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

export function mapEvidence(r: Record<string, unknown>): Evidence {
  return omitUndefined<Evidence>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    findingId: r.finding_id ? String(r.finding_id) : undefined,
    assetId: r.asset_id ? String(r.asset_id) : undefined,
    kind: String(r.kind) as EvidenceKind,
    title: String(r.title),
    filename: r.filename ? String(r.filename) : undefined,
    filePath: r.file_path ? String(r.file_path) : undefined,
    caidoRequestId: r.caido_request_id ? String(r.caido_request_id) : undefined,
    rawRequest: r.raw_request ? String(r.raw_request) : undefined,
    rawResponse: r.raw_response ? String(r.raw_response) : undefined,
    curlCommand: r.curl_command ? String(r.curl_command) : undefined,
    createdBySessionId: r.created_by_session_id == null ? undefined : String(r.created_by_session_id),
    machineId: r.machine_id == null ? undefined : String(r.machine_id),
    source: r.source == null ? undefined : String(r.source) as EvidenceSource,
    hashVersion: r.hash_version == null ? undefined : Number(r.hash_version) as 1 | 2,
    sha256: String(r.sha256),
    prevHash: String(r.prev_hash),
    createdAt: String(r.created_at),
  });
}

export function mapMachine(r: Record<string, unknown>): Machine {
  return omitUndefined<Machine>({
    id: String(r.id),
    name: String(r.name),
    kind: String(r.kind) as MachineKind,
    sshTarget: r.ssh_target ? String(r.ssh_target) : undefined,
    sshPort: r.ssh_port ? Number(r.ssh_port) : undefined,
    sshIdentityFile: r.ssh_identity_file ? String(r.ssh_identity_file) : undefined,
    remoteWorkdir: r.remote_workdir ? String(r.remote_workdir) : undefined,
    daemonUrl: r.daemon_url ? String(r.daemon_url) : undefined,
    status: String(r.status) as MachineStatus,
    capabilities: parseJson<MachineCapabilities>(String(r.capabilities_json), {
      hostname: "unknown",
      os: "unknown",
      isKali: false,
      providers: {},
      tools: [],
      wordlists: [],
      caidoDetected: false,
    }),
    lastProbedAt: r.last_probed_at ? String(r.last_probed_at) : undefined,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

export function mapSessionMessage(r: Record<string, unknown>): SessionMessage {
  return omitUndefined<SessionMessage>({
    id: String(r.id),
    sessionId: String(r.session_id),
    seq: Number(r.seq),
    role: String(r.role) as SessionMessageRole,
    kind: String(r.kind) as SessionMessageKind,
    content: String(r.content),
    toolName: r.tool_name ? String(r.tool_name) : undefined,
    toolCallId: r.tool_call_id ? String(r.tool_call_id) : undefined,
    toolInput: r.tool_input_json ? parseJson<Record<string, unknown>>(String(r.tool_input_json), {}) : undefined,
    isError: Number(r.is_error) === 1,
    createdAt: String(r.created_at),
  });
}

export function mapActivity(r: Record<string, unknown>): ActivityEvent {
  return omitUndefined<ActivityEvent>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    type: String(r.type) as ActivityType,
    actor: String(r.actor),
    actorKind: String(r.actor_kind) as ActivityEvent["actorKind"],
    ...(r.session_id ? { sessionId: String(r.session_id) } : {}),
    ...(r.machine_id ? { machineId: String(r.machine_id) } : {}),
    ...(r.target_id ? { targetId: String(r.target_id) } : {}),
    ...(r.target_kind ? { targetKind: String(r.target_kind) as ActivityEvent["targetKind"] } : {}),
    summary: String(r.summary),
    ...(r.detail_json ? { detail: parseJson<Record<string, unknown>>(String(r.detail_json), {}) } : {}),
    createdAt: String(r.created_at),
  });
}

export function mapSession(r: Record<string, unknown>): AgentSession {
  return omitUndefined<AgentSession>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    machineId: String(r.machine_id),
    provider: String(r.provider) as ProviderKind,
    role: String(r.role) as AgentRole,
    title: String(r.title),
    model: r.model ? String(r.model) : undefined,
    thinkingLevel: r.thinking_level ? String(r.thinking_level) : undefined,
    workdir: String(r.workdir),
    sessionDir: r.session_dir ? String(r.session_dir) : undefined,
    status: String(r.status) as SessionStatus,
    statusDetail: r.status_detail ? String(r.status_detail) : undefined,
    errorCategory: r.error_category ? (String(r.error_category) as SessionErrorCategory) : undefined,
    connectionWarning: r.connection_warning ? (String(r.connection_warning) as SessionConnectionWarning) : undefined,
    summary: r.summary ? String(r.summary) : undefined,
    lastActivity: r.last_activity ? String(r.last_activity) : undefined,
    settledAt: r.settled_at ? String(r.settled_at) : undefined,
    archivedAt: r.archived_at ? String(r.archived_at) : undefined,
    parentSessionId: r.parent_session_id ? String(r.parent_session_id) : undefined,
    intentNodeId: r.intent_node_id ? String(r.intent_node_id) : undefined,
    costUsd: Number(r.cost_usd ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

export function mapApproval(r: Record<string, unknown>): ApprovalRequest {
  return omitUndefined<ApprovalRequest>({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    sessionId: String(r.session_id),
    machineId: String(r.machine_id),
    kind: String(r.kind) as ApprovalKind,
    title: String(r.title),
    message: String(r.message),
    details: parseJson<Record<string, unknown>>(String(r.details_json), {}),
    options: r.options_json ? parseList(r.options_json) : undefined,
    rpcRequestId: r.rpc_request_id ? String(r.rpc_request_id) : undefined,
    status: String(r.status) as ApprovalStatus,
    decisionNote: r.decision_note ? String(r.decision_note) : undefined,
    responseValue: r.response_value_json ? parseJson<unknown>(String(r.response_value_json), undefined) : undefined,
    createdAt: String(r.created_at),
    resolvedAt: r.resolved_at ? String(r.resolved_at) : undefined,
    resolvedBy: r.resolved_by ? String(r.resolved_by) : undefined,
  });
}

export function mapAccessToken(r: Record<string, unknown>): AccessTokenRecord {
  return omitUndefined<AccessTokenRecord>({
    id: String(r.id),
    label: String(r.label),
    role: String(r.role) as AccessRole,
    engagementId: r.engagement_id ? String(r.engagement_id) : undefined,
    tokenPrefix: String(r.token_prefix),
    createdAt: String(r.created_at),
    expiresAt: r.expires_at ? String(r.expires_at) : undefined,
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : undefined,
    revokedAt: r.revoked_at ? String(r.revoked_at) : undefined,
  });
}

export function mapNodeToken(r: Record<string, unknown>): NodeJoinTokenRecord {
  return omitUndefined<NodeJoinTokenRecord>({
    id: String(r.id),
    label: String(r.label),
    tokenPrefix: String(r.token_prefix),
    machineId: r.machine_id ? String(r.machine_id) : undefined,
    createdAt: String(r.created_at),
    expiresAt: r.expires_at ? String(r.expires_at) : undefined,
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : undefined,
    revokedAt: r.revoked_at ? String(r.revoked_at) : undefined,
  });
}
