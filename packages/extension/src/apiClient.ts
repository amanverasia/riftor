import type {
  AgentRole,
  AgentSession,
  AssetKind,
  EngagementSnapshot,
  Evidence,
  EvidenceKind,
  EvidenceSummary,
  ExplorationNodeKind,
  ExplorationNodeStatus,
  FindingConfidence,
  FindingSeverity,
  FindingStatus,
  Machine,
  SessionMessage,
} from "@riftor/contracts";

export interface RiftorClientConfig {
  apiUrl?: string | undefined;
  sessionToken?: string | undefined;
  engagementId?: string | undefined;
  sessionId?: string | undefined;
}

export class RiftorApiClient {
  private readonly apiUrl: string | undefined;
  private readonly token: string | undefined;
  public readonly engagementId: string | undefined;
  public readonly sessionId: string | undefined;

  constructor(cfg: RiftorClientConfig) {
    this.apiUrl = cfg.apiUrl?.replace(/\/+$/, "");
    this.token = cfg.sessionToken;
    this.engagementId = cfg.engagementId;
    this.sessionId = cfg.sessionId;
  }

  get isConnected(): boolean {
    return Boolean(this.apiUrl && this.token && this.engagementId);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.apiUrl || !this.token) {
      throw new Error("Riftor Control Plane not configured in environment.");
    }
    const res = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as Record<string, unknown>).error)
          : `HTTP ${res.status}: ${text.slice(0, 200)}`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  async getSnapshot(): Promise<EngagementSnapshot | null> {
    if (!this.isConnected) return null;
    return await this.request<EngagementSnapshot>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/snapshot`,
    );
  }

  async bulkAddAssets(
    items: Array<{
      kind: AssetKind;
      value: string;
      parentValue?: string;
      tags?: string[];
      metadata?: Record<string, unknown>;
    }>,
  ) {
    return await this.request<{ assets: unknown[]; createdCount: number }>(
      "POST",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/assets/bulk`,
      { items, sessionId: this.sessionId },
    );
  }

  async listAssets() {
    return await this.request<{ assets: Array<Record<string, unknown>> }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/assets`,
    );
  }

  async updateAssetCoverage(assetId: string, coverageStatus: string) {
    return await this.request(
      "PATCH",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/assets/${encodeURIComponent(assetId)}`,
      { coverageStatus },
    );
  }

  async addFinding(input: {
    title: string;
    severity?: FindingSeverity;
    confidence?: FindingConfidence;
    description?: string;
    endpoint?: string;
    steps?: string[];
    impact?: string;
    remediation?: string;
    cvss?: string;
    cwe?: string;
    references?: string[];
    tags?: string[];
    assetIds?: string[];
    status?: FindingStatus;
  }) {
    return await this.request<{
      finding: Record<string, unknown>;
      possibleDuplicates: Array<Record<string, unknown>>;
    }>(
      "POST",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/findings`,
      { ...input, createdBySessionId: this.sessionId },
    );
  }

  async listFindings() {
    return await this.request<{ findings: Array<Record<string, unknown>> }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/findings`,
    );
  }

  async updateFinding(findingId: string, patch: Record<string, unknown>) {
    return await this.request<{ finding: Record<string, unknown> }>(
      "PATCH",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/findings/${encodeURIComponent(findingId)}`,
      patch,
    );
  }

  async deleteFinding(findingId: string) {
    return await this.request(
      "DELETE",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/findings/${encodeURIComponent(findingId)}`,
    );
  }

  async addEvidence(input: {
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
    content?: string;
  }) {
    return await this.request<{ evidence: Record<string, unknown> }>(
      "POST",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/evidence`,
      input,
    );
  }

  async listEvidence(findingId?: string) {
    const q = findingId ? `?findingId=${encodeURIComponent(findingId)}` : "";
    return await this.request<{ evidence: EvidenceSummary[]; chainValid: boolean }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/evidence${q}`,
    );
  }

  /** One receipt with the request, response and cURL command it captured. */
  async getEvidence(evidenceId: string): Promise<Evidence | undefined> {
    const { evidence } = await this.request<{ evidence: Evidence[] }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/evidence?ids=${encodeURIComponent(evidenceId)}`,
    );
    return evidence[0];
  }

  async listMethodology() {
    return await this.request<{ items: Array<Record<string, unknown>> }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/methodology`,
    );
  }

  async updateMethodology(itemNameOrId: string, checked?: boolean, notes?: string) {
    return await this.request<{ item: Record<string, unknown> }>(
      "POST",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/methodology/toggle`,
      { item: itemNameOrId, checked, notes },
    );
  }

  async addNote(text: string) {
    return await this.request<{ note: Record<string, unknown> }>(
      "POST",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/notes`,
      { text, author: this.sessionId || "agent" },
    );
  }

  async listNotes() {
    return await this.request<{ notes: Array<Record<string, unknown>> }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/notes`,
    );
  }

  async deleteNote(noteId: string) {
    return await this.request(
      "DELETE",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/notes/${encodeURIComponent(noteId)}`,
    );
  }

  async addExplorationNode(input: {
    kind: ExplorationNodeKind;
    title: string;
    detail?: string;
    status?: ExplorationNodeStatus;
    parentId?: string;
    anchorAssetIds?: string[];
  }) {
    return await this.request<{ node: Record<string, unknown> }>(
      "POST",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/exploration`,
      { ...input, assignedSessionId: this.sessionId },
    );
  }

  async updateExplorationNode(nodeId: string, patch: Record<string, unknown>) {
    return await this.request<{ node: Record<string, unknown> }>(
      "PATCH",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/exploration/${encodeURIComponent(nodeId)}`,
      patch,
    );
  }

  async listExploration() {
    return await this.request<{ nodes: Array<Record<string, unknown>> }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/exploration`,
    );
  }

  async exportReport(format: "markdown" | "hackerone" | "json" | "sarif" | "html" | "pdf") {
    return await this.request<{ format: string; content: string; encoding?: "base64" }>(
      "GET",
      `/api/engagements/${encodeURIComponent(this.engagementId!)}/report?format=${format}`,
    );
  }

  async burpStatus() {
    return await this.request<{
      configured: boolean;
      reachable: boolean;
      transport: string;
      toolCount: number;
      detail?: string;
    }>("GET", "/api/agent/burp/status");
  }

  async burpTools() {
    return await this.request<{ tools: Array<{ name: string; description?: string }> }>(
      "GET",
      "/api/agent/burp/tools",
    );
  }

  async burpCall(name: string, args: Record<string, unknown>) {
    return await this.request<{ result: unknown }>("POST", "/api/agent/burp/call", {
      name,
      arguments: args,
      engagementId: this.engagementId,
    });
  }

  async delegateTask(input: {
    role: AgentRole;
    task: string;
    machineId?: string;
    title?: string;
    assetIds?: string[];
  }) {
    return await this.request<{ session: Record<string, unknown> }>(
      "POST",
      `/api/agent/delegate`,
      {
        engagementId: this.engagementId,
        parentSessionId: this.sessionId,
        ...input,
      },
    );
  }

  async listMachines() {
    return await this.request<{ machines: Machine[] }>("GET", "/api/agent/machines");
  }

  async listSessions() {
    return await this.request<{ sessions: AgentSession[] }>("GET", "/api/agent/sessions");
  }

  async getSessionMessages(sessionId: string, limit = 40) {
    return await this.request<{ messages: SessionMessage[] }>(
      "GET",
      `/api/agent/sessions/${encodeURIComponent(sessionId)}/messages?limit=${encodeURIComponent(String(limit))}`,
    );
  }

  async sendSessionPrompt(sessionId: string, message: string, steer = false) {
    return await this.request<{ ok: boolean }>(
      "POST",
      `/api/agent/sessions/${encodeURIComponent(sessionId)}/prompt`,
      { message, steer },
    );
  }

  async settleSession(sessionId: string, summary?: string) {
    return await this.request<{ session: AgentSession }>(
      "POST",
      `/api/agent/sessions/${encodeURIComponent(sessionId)}/settle`,
      { summary },
    );
  }

  async archiveSession(sessionId: string, reason?: string) {
    return await this.request<{ session: AgentSession }>(
      "POST",
      `/api/agent/sessions/${encodeURIComponent(sessionId)}/archive`,
      { reason },
    );
  }

  async browserAction(payload: Record<string, unknown>) {
    return await this.request<Record<string, unknown>>("POST", "/api/agent/browser/action", {
      ...payload,
      engagementId: this.engagementId,
    });
  }
}
