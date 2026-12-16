import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type ActivityEvent,
  type ActivityPage,
  type ActivityType,
  type AgentRole,
  type AgentSession,
  type ApprovalKind,
  type ApprovalRequest,
  type ApprovalStatus,
  type Asset,
  type AssetCoverageStatus,
  type AssetKind,
  DEFAULT_METHODOLOGY_ITEMS,
  type Engagement,
  type EngagementNote,
  type EngagementSnapshot,
  type Evidence,
  type EvidenceKind,
  type EvidenceSource,
  type EvidenceSummary,
  type ExplorationNode,
  type ExplorationNodeKind,
  type ExplorationNodeStatus,
  type Finding,
  type FindingConfidence,
  type FindingReviewState,
  type FindingSeverity,
  type FindingStatus,
  type Loose,
  type Machine,
  type MachineCapabilities,
  type MachineKind,
  type MachineStatus,
  type MethodologyItem,
  type NoiseProfile,
  normalizeHost,
  omitUndefined,
  type OrchestrationEvent,
  type OrchestrationEventKind,
  type ProviderKind,
  type Scope,
  type SessionConnectionWarning,
  type SessionErrorCategory,
  type SessionMessage,
  type SessionMessageKind,
  type SessionMessagePage,
  type SessionMessageRole,
  type SessionStatus,
  visibleText,
} from "@riftor/contracts";
import { computeEvidenceSha256, EvidenceChain, type EvidenceChainAnchor } from "./evidenceChain.ts";
import { newId } from "./ids.ts";
import {
  mapActivity,
  mapApproval,
  mapAsset,
  mapEngagement,
  mapEvidence,
  mapExploration,
  mapFinding,
  mapMachine,
  mapSession,
  mapSessionMessage,
} from "./rows.ts";
import { ScanStore } from "./scanStore.ts";
import { TokenStore } from "./tokenStore.ts";
import { nowIso, parseList, slugify } from "./util.ts";
import { scaffoldEngagementWorkdir } from "./workdir.ts";

/** Everything `EvidenceSummary` has. Leaves out the captured request, response and cURL command. */
const EVIDENCE_SUMMARY_COLUMNS =
  "id, engagement_id, finding_id, asset_id, kind, title, filename, file_path, caido_request_id, " +
  "created_by_session_id, machine_id, source, hash_version, sha256, prev_hash, created_at";

/** How many resolved approvals a list includes besides the pending ones. */
const RESOLVED_APPROVALS_LIMIT = 100;

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const msg = err instanceof Error ? err.message : "";
  return code === "SQLITE_CONSTRAINT_UNIQUE" || msg.includes("UNIQUE constraint failed");
}

export class RiftorStores {
  readonly tokens: TokenStore;
  readonly scans: ScanStore;
  private readonly evidenceChain: EvidenceChain;

  constructor(
    public readonly db: Database,
    public readonly defaultWorkdirRoot: string,
  ) {
    this.tokens = new TokenStore(db);
    this.scans = new ScanStore(db);
    this.evidenceChain = new EvidenceChain(db);
  }

  // ─── Engagements ──────────────────────────────────────────────────────────

  listEngagements(): Engagement[] {
    const rows = this.db
      .query("SELECT * FROM engagements ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => mapEngagement(r));
  }

  getEngagement(id: string): Engagement | null {
    const row = this.db
      .query("SELECT * FROM engagements WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? mapEngagement(row) : null;
  }

  createEngagement(
    input: Loose<{
      name: string;
      workdir?: string;
      scope: Scope;
      noiseProfile?: NoiseProfile;
      budgetUsd?: number;
    }>,
    options?: { skipScaffold?: boolean },
  ): Engagement {
    const eng = this.db
      .transaction(() => {
        const id = newId("eng");
        const baseSlug = slugify(input.name);
        let slug = baseSlug;
        let suffix = 2;
        const slugStmt = this.db.query("SELECT 1 FROM engagements WHERE slug = ?");
        const folder = () => join(this.defaultWorkdirRoot, "engagements", slug);
        // A deleted engagement leaves its files behind, and a new one must not get to see them.
        while (slugStmt.get(slug) || (!input.workdir && existsSync(folder()))) {
          slug = `${baseSlug}-${suffix++}`;
        }
        const workdir = input.workdir || folder();
        const ts = nowIso();
        const noiseProfile = input.noiseProfile ?? "balanced";
        const scope = omitUndefined<Scope>({
          target: input.scope.target,
          platform: input.scope.platform,
          bountyRange: input.scope.bountyRange,
          inScope: input.scope.inScope ?? [],
          outOfScope: input.scope.outOfScope ?? [],
          mode: input.scope.mode ?? "strict",
          notes: input.scope.notes,
        });

        this.db
          .query(
            `INSERT INTO engagements (id, name, slug, workdir, scope_json, noise_profile, budget_usd, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          )
          .run(
            id,
            input.name,
            slug,
            workdir,
            JSON.stringify(scope),
            noiseProfile,
            input.budgetUsd ?? null,
            ts,
            ts,
          );

        // Seed OWASP methodology checklist via chunked multi-row inserts.
        this.insertMethodologyRows(id, DEFAULT_METHODOLOGY_ITEMS, ts);

        // Seed initial in-scope assets into Asset Graph.
        const seedAssets = scope.inScope.map((entry) => ({
          kind: (entry.includes("/") ? "cidr" : entry.startsWith("*.") ? "root_domain" : "subdomain") as AssetKind,
          value: entry.replace(/^\*\./, ""),
        }));
        if (seedAssets.length > 0) {
          this.bulkAddAssets(id, seedAssets);
        }

        return this.getEngagement(id)!;
      })
      .immediate();

    if (!options?.skipScaffold) {
      void scaffoldEngagementWorkdir(eng.workdir, eng.scope);
    }
    return eng;
  }

  private insertMethodologyRows(
    engagementId: string,
    items: ReadonlyArray<{ category: string; name: string }>,
    ts: string,
  ): void {
    const CHUNK_SIZE = 100;
    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "(?, ?, ?, ?, 0, '', ?)").join(", ");
      const params: string[] = [];
      for (const item of chunk) {
        params.push(newId("meth"), engagementId, item.category, item.name, ts);
      }
      this.db
        .query(
          `INSERT INTO methodology_items (id, engagement_id, category, name, checked, notes, updated_at)
           VALUES ${placeholders}`,
        )
        .run(...params);
    }
  }

  updateEngagement(
    id: string,
    patch: Partial<{
      name: string;
      scope: Scope;
      noiseProfile: NoiseProfile;
      budgetUsd: number | null;
      status: Engagement["status"];
    }>,
  ): Engagement | null {
    const existing = this.getEngagement(id);
    if (!existing) return null;
    const nextScope = patch.scope ?? existing.scope;
    const ts = nowIso();
    this.db
      .query(
        `UPDATE engagements
         SET name = ?, scope_json = ?, noise_profile = ?, budget_usd = ?, status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        JSON.stringify(nextScope),
        patch.noiseProfile ?? existing.noiseProfile,
        patch.budgetUsd === null ? null : (patch.budgetUsd ?? existing.budgetUsd ?? null),
        patch.status ?? existing.status,
        ts,
        id,
      );
    if (patch.scope) {
      void scaffoldEngagementWorkdir(existing.workdir, nextScope);
    }
    return this.getEngagement(id);
  }

  deleteEngagement(id: string): boolean {
    return this.db.query("DELETE FROM engagements WHERE id = ?").run(id).changes > 0;
  }

  getSnapshot(engagementId: string): EngagementSnapshot | null {
    const engagement = this.getEngagement(engagementId);
    if (!engagement) return null;
    const { valid, brokenAtId } = this.verifyEvidenceChain(engagementId);
    return {
      engagement,
      assets: this.listAssets(engagementId),
      exploration: this.listExploration(engagementId),
      findings: this.listFindings(engagementId),
      evidence: this.listEvidenceSummaries(engagementId),
      evidenceChain: omitUndefined<EngagementSnapshot["evidenceChain"]>({ valid, brokenAtId }),
      methodology: this.listMethodology(engagementId),
      notes: this.listNotes(engagementId),
      orchestrationEvents: this.listOrchestrationEvents(engagementId),
    };
  }

  // ─── Assets ───────────────────────────────────────────────────────────────

  listAssets(engagementId: string): Asset[] {
    const rows = this.db
      .query("SELECT * FROM assets WHERE engagement_id = ? ORDER BY created_at ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => mapAsset(r));
  }

  bulkAddAssets(
    engagementId: string,
    items: Array<Loose<{
      kind: AssetKind;
      value: string;
      parentValue?: string;
      tags?: string[];
      metadata?: Record<string, unknown>;
      discoveredBySessionId?: string;
      machineId?: string;
    }>>,
  ): { assets: Asset[]; createdCount: number } {
    if (items.length === 0) return { assets: [], createdCount: 0 };

    return this.db
      .transaction(() => {
        const ts = nowIso();
        let createdCount = 0;
        const out: Asset[] = [];
        const parentCache = new Map<string, string | null>();

        const insertAssetStmt = this.db.query(
          `INSERT INTO assets (id, engagement_id, kind, value, normalized_value, parent_asset_id, coverage_status, tags_json, metadata_json, discovered_by_session_id, machine_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'untested', ?, ?, ?, ?, ?, ?)
           ON CONFLICT(engagement_id, kind, normalized_value) DO NOTHING
           RETURNING *`,
        );
        const selectExistingStmt = this.db.query(
          "SELECT * FROM assets WHERE engagement_id = ? AND kind = ? AND normalized_value = ?",
        );
        const selectParentStmt = this.db.query(
          "SELECT id FROM assets WHERE engagement_id = ? AND normalized_value = ? LIMIT 1",
        );

        for (const item of items) {
          const value = item.value.trim();
          if (!value) continue;
          const normalized =
            item.kind === "endpoint" || item.kind === "parameter" ? value : normalizeHost(value) || value.toLowerCase();

          let parentAssetId: string | null = null;
          if (item.parentValue) {
            const parentNorm = normalizeHost(item.parentValue) || item.parentValue.toLowerCase();
            if (parentCache.has(parentNorm)) {
              parentAssetId = parentCache.get(parentNorm) ?? null;
            } else {
              const pRow = selectParentStmt.get(engagementId, parentNorm) as { id: string } | null;
              parentAssetId = pRow?.id ?? null;
              parentCache.set(parentNorm, parentAssetId);
            }
          }

          const id = newId("ast");
          const inserted = insertAssetStmt.get(
            id,
            engagementId,
            item.kind,
            value,
            normalized,
            parentAssetId,
            JSON.stringify(item.tags ?? []),
            JSON.stringify(item.metadata ?? {}),
            item.discoveredBySessionId ?? null,
            item.machineId ?? null,
            ts,
            ts,
          ) as Record<string, unknown> | null;

          if (inserted) {
            createdCount += 1;
            if (!parentCache.get(normalized)) {
              parentCache.set(normalized, id);
            }
            out.push(mapAsset(inserted));
          } else {
            const existing = selectExistingStmt.get(engagementId, item.kind, normalized) as Record<
              string,
              unknown
            > | null;
            if (existing) {
              if (!parentCache.get(normalized)) {
                parentCache.set(normalized, String(existing.id));
              }
              out.push(mapAsset(existing));
            }
          }
        }

        return { assets: out, createdCount };
      })
      .immediate();
  }

  updateAssetCoverage(assetId: string, coverageStatus: AssetCoverageStatus): Asset | null {
    this.db
      .query("UPDATE assets SET coverage_status = ?, updated_at = ? WHERE id = ?")
      .run(coverageStatus, nowIso(), assetId);
    const row = this.db.query("SELECT * FROM assets WHERE id = ?").get(assetId) as Record<string, unknown> | null;
    return row ? mapAsset(row) : null;
  }

  // ─── Exploration Graph ────────────────────────────────────────────────────

  listExploration(engagementId: string): ExplorationNode[] {
    const rows = this.db
      .query("SELECT * FROM exploration_nodes WHERE engagement_id = ? ORDER BY created_at ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => mapExploration(r));
  }

  addExplorationNode(
    engagementId: string,
    input: Loose<{
      kind: ExplorationNodeKind;
      title: string;
      detail?: string;
      status?: ExplorationNodeStatus;
      parentId?: string;
      assignedSessionId?: string;
      anchorAssetIds?: string[];
    }>,
  ): ExplorationNode {
    const id = newId("exp");
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO exploration_nodes (id, engagement_id, kind, title, detail, status, parent_id, assigned_session_id, anchor_asset_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        engagementId,
        input.kind,
        input.title,
        input.detail ?? "",
        input.status ?? "open",
        input.parentId ?? null,
        input.assignedSessionId ?? null,
        JSON.stringify(input.anchorAssetIds ?? []),
        ts,
        ts,
      );
    const row = this.db.query("SELECT * FROM exploration_nodes WHERE id = ?").get(id) as Record<string, unknown>;
    return mapExploration(row);
  }

  updateExplorationNode(
    nodeId: string,
    patch: Partial<{ status: ExplorationNodeStatus; detail: string; assignedSessionId: string }>,
  ): ExplorationNode | null {
    const row = this.db.query("SELECT * FROM exploration_nodes WHERE id = ?").get(nodeId) as Record<string, unknown> | null;
    if (!row) return null;
    const current = mapExploration(row);
    this.db
      .query(
        `UPDATE exploration_nodes SET status = ?, detail = ?, assigned_session_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.detail ?? current.detail,
        patch.assignedSessionId ?? current.assignedSessionId ?? null,
        nowIso(),
        nodeId,
      );
    const updated = this.db.query("SELECT * FROM exploration_nodes WHERE id = ?").get(nodeId) as Record<string, unknown>;
    return mapExploration(updated);
  }

  // ─── Findings ─────────────────────────────────────────────────────────────

  listFindings(engagementId: string): Finding[] {
    const rows = this.db
      .query("SELECT * FROM findings WHERE engagement_id = ? ORDER BY number ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => mapFinding(r));
  }

  addFinding(
    engagementId: string,
    input: Loose<{
      title: string;
      severity?: FindingSeverity;
      confidence?: FindingConfidence;
      status?: FindingStatus;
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
      evidenceIds?: string[];
      reviewState?: FindingReviewState;
      reviewRationale?: string;
      reviewedBy?: string;
      reviewedAt?: string;
      createdBySessionId?: string;
    }>,
  ): { finding: Finding; possibleDuplicates: Finding[] } {
    const titleNorm = input.title.trim().toLowerCase();
    const epNorm = input.endpoint?.trim().toLowerCase() ?? null;
    const firstWord = titleNorm.split(" ")[0] ?? "";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return this.db
          .transaction(() => {
            const candidateRows = this.db
              .query(
                `SELECT * FROM findings
                 WHERE engagement_id = ?
                   AND (
                     LOWER(TRIM(title)) = ?
                     OR (? IS NOT NULL AND ? != '' AND LOWER(TRIM(COALESCE(endpoint, ''))) = ?)
                   )
                 ORDER BY number ASC
                 LIMIT 20`,
              )
              .all(engagementId, titleNorm, epNorm, epNorm, epNorm) as Array<Record<string, unknown>>;

            const possibleDuplicates = candidateRows
              .map((r) => mapFinding(r))
              .filter(
                (f) =>
                  f.title.trim().toLowerCase() === titleNorm ||
                  (Boolean(epNorm) && f.endpoint?.trim().toLowerCase() === epNorm && f.title.toLowerCase().includes(firstWord)),
              );

            const id = newId("fnd");
            const ts = nowIso();

            const insertedRow = this.db
              .query(
                `INSERT INTO findings (id, engagement_id, number, title, severity, confidence, status, description, endpoint, steps_json, impact, remediation, cvss, cwe, references_json, tags_json, asset_ids_json, evidence_ids_json, review_state, review_rationale, reviewed_by, reviewed_at, created_by_session_id, created_at, updated_at)
                 VALUES (?, ?, COALESCE((SELECT MAX(number) FROM findings WHERE engagement_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 RETURNING *`,
              )
              .get(
                id,
                engagementId,
                engagementId,
                input.title,
                input.severity ?? "info",
                input.confidence ?? "medium",
                input.status ?? "open",
                input.description ?? "",
                input.endpoint ?? null,
                JSON.stringify(input.steps ?? []),
                input.impact ?? "",
                input.remediation ?? null,
                input.cvss ?? null,
                input.cwe ?? null,
                JSON.stringify(input.references ?? []),
                JSON.stringify(input.tags ?? []),
                JSON.stringify(input.assetIds ?? []),
                JSON.stringify(input.evidenceIds ?? []),
                input.reviewState ?? "needs_review",
                input.reviewRationale ?? null,
                input.reviewedBy ?? null,
                input.reviewedAt ?? null,
                input.createdBySessionId ?? null,
                ts,
                ts,
              ) as Record<string, unknown>;

            return { finding: mapFinding(insertedRow), possibleDuplicates };
          })
          .immediate();
      } catch (err) {
        if (!isUniqueConstraintError(err) || attempt === 4) throw err;
      }
    }
    throw new Error("Failed to allocate finding number");
  }

  updateFinding(
    findingId: string,
    patch: Loose<Partial<{
      title: string;
      severity: FindingSeverity;
      confidence: FindingConfidence;
      status: FindingStatus;
      description: string;
      endpoint: string;
      steps: string[];
      impact: string;
      remediation: string;
      cvss: string;
      cwe: string;
      references: string[];
      tags: string[];
      assetIds: string[];
      evidenceIds: string[];
      reviewState: FindingReviewState;
      reviewRationale: string;
      reviewedBy: string;
      reviewedAt: string;
    }>>,
    engagementId?: string,
  ): Finding | null {
    const row = this.db.query("SELECT * FROM findings WHERE id = ?").get(findingId) as Record<string, unknown> | null;
    if (!row || (engagementId !== undefined && row.engagement_id !== engagementId)) return null;
    const cur = mapFinding(row);
    this.db
      .query(
        `UPDATE findings SET title = ?, severity = ?, confidence = ?, status = ?, description = ?, endpoint = ?, steps_json = ?, impact = ?, remediation = ?, cvss = ?, cwe = ?, references_json = ?, tags_json = ?, asset_ids_json = ?, evidence_ids_json = ?, review_state = ?, review_rationale = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? cur.title,
        patch.severity ?? cur.severity,
        patch.confidence ?? cur.confidence,
        patch.status ?? cur.status,
        patch.description ?? cur.description,
        patch.endpoint ?? cur.endpoint ?? null,
        JSON.stringify(patch.steps ?? cur.steps),
        patch.impact ?? cur.impact,
        patch.remediation ?? cur.remediation ?? null,
        patch.cvss ?? cur.cvss ?? null,
        patch.cwe ?? cur.cwe ?? null,
        JSON.stringify(patch.references ?? cur.references),
        JSON.stringify(patch.tags ?? cur.tags),
        JSON.stringify(patch.assetIds ?? cur.assetIds),
        JSON.stringify(patch.evidenceIds ?? cur.evidenceIds),
        patch.reviewState ?? cur.reviewState ?? "needs_review",
        patch.reviewRationale ?? cur.reviewRationale ?? null,
        patch.reviewedBy ?? cur.reviewedBy ?? null,
        patch.reviewedAt ?? cur.reviewedAt ?? null,
        nowIso(),
        findingId,
      );
    const updated = this.db.query("SELECT * FROM findings WHERE id = ?").get(findingId) as Record<string, unknown>;
    return mapFinding(updated);
  }

  getFinding(findingId: string, engagementId: string): Finding | null {
    const row = this.db
      .query("SELECT * FROM findings WHERE id = ? AND engagement_id = ?")
      .get(findingId, engagementId) as Record<string, unknown> | null;
    return row ? mapFinding(row) : null;
  }

  deleteFinding(findingId: string, engagementId?: string): boolean {
    const res = engagementId === undefined
      ? this.db.query("DELETE FROM findings WHERE id = ?").run(findingId)
      : this.db.query("DELETE FROM findings WHERE id = ? AND engagement_id = ?").run(findingId, engagementId);
    return res.changes > 0;
  }

  // ─── Evidence (SHA-256 hash chain) ────────────────────────────────────────

  /** Complete receipts, for reports and archives. Anything that only lists them wants `listEvidenceSummaries`. */
  listEvidence(engagementId: string): Evidence[] {
    const rows = this.db
      .query("SELECT * FROM evidence WHERE engagement_id = ? ORDER BY rowid ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => mapEvidence(r));
  }

  /** The named receipts with what they captured. Skips IDs the engagement doesn't have. */
  getEvidence(engagementId: string, ids: readonly string[]): Evidence[] {
    const rows = this.db
      .query(
        "SELECT * FROM evidence WHERE engagement_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC",
      )
      .all(engagementId, JSON.stringify(ids)) as Array<Record<string, unknown>>;
    return rows.map((r) => mapEvidence(r));
  }

  listEvidenceSummaries(engagementId: string, findingId?: string): EvidenceSummary[] {
    const rows = this.db
      .query(
        `SELECT ${EVIDENCE_SUMMARY_COLUMNS} FROM evidence
         WHERE engagement_id = ?1 AND (?2 IS NULL OR finding_id = ?2) ORDER BY rowid ASC`,
      )
      .all(engagementId, findingId ?? null) as Array<Record<string, unknown>>;
    return rows.map((r) => mapEvidence(r));
  }

  addEvidence(
    engagementId: string,
    input: Loose<{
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
      createdBySessionId?: string;
      machineId?: string;
      source?: EvidenceSource;
    }>,
  ): EvidenceSummary {
    if (input.findingId && !this.getFinding(input.findingId, engagementId)) {
      throw new Error(`Finding not found in engagement: ${input.findingId}`);
    }
    if (
      input.assetId &&
      !this.db.query("SELECT 1 FROM assets WHERE id = ? AND engagement_id = ?").get(input.assetId, engagementId)
    ) {
      throw new Error(`Asset not found in engagement: ${input.assetId}`);
    }
    const id = newId("ev");
    const createdAt = nowIso();
    const rawResponse = input.rawResponse ?? input.content;

    // Receipt, finding link and anchored tip move together or not at all.
    this.db.exec("SAVEPOINT add_evidence");
    try {
      const last = this.db
        .query("SELECT sha256 FROM evidence WHERE engagement_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(engagementId) as { sha256: string } | null;
      const prevHash = last?.sha256 ?? "GENESIS";
      const payload = {
        id,
        engagementId,
        findingId: input.findingId,
        assetId: input.assetId,
        kind: input.kind,
        title: input.title,
        filename: input.filename,
        filePath: input.filePath,
        caidoRequestId: input.caidoRequestId,
        rawRequest: input.rawRequest,
        rawResponse,
        curlCommand: input.curlCommand,
        createdBySessionId: input.createdBySessionId,
        machineId: input.machineId,
        source: input.source,
        hashVersion: 2 as const,
        createdAt,
      };
      const sha256 = computeEvidenceSha256(prevHash, payload);

      this.db
        .query(
          `INSERT INTO evidence (id, engagement_id, finding_id, asset_id, kind, title, filename, file_path, caido_request_id, raw_request, raw_response, curl_command, sha256, prev_hash, created_at, created_by_session_id, machine_id, source, hash_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          engagementId,
          input.findingId ?? null,
          input.assetId ?? null,
          input.kind,
          input.title,
          input.filename ?? null,
          input.filePath ?? null,
          input.caidoRequestId ?? null,
          input.rawRequest ?? null,
          rawResponse ?? null,
          input.curlCommand ?? null,
          sha256,
          prevHash,
          createdAt,
          payload.createdBySessionId ?? null,
          payload.machineId ?? null,
          payload.source ?? null,
          payload.hashVersion,
        );

      if (input.findingId) {
        const fRow = this.db.query("SELECT evidence_ids_json FROM findings WHERE id = ? AND engagement_id = ?").get(input.findingId, engagementId) as {
          evidence_ids_json: string;
        } | null;
        if (fRow) {
          const list = parseList(fRow.evidence_ids_json);
          if (!list.includes(id)) {
            list.push(id);
            this.db
              .query("UPDATE findings SET evidence_ids_json = ?, updated_at = ? WHERE id = ? AND engagement_id = ?")
              .run(JSON.stringify(list), nowIso(), input.findingId, engagementId);
          }
        }
      }

      this.evidenceChain.advanceAnchor(engagementId, sha256, createdAt);

      this.db.exec("RELEASE add_evidence");
    } catch (err) {
      this.db.exec("ROLLBACK TO add_evidence");
      this.db.exec("RELEASE add_evidence");
      throw err;
    }

    const row = this.db
      .query(`SELECT ${EVIDENCE_SUMMARY_COLUMNS} FROM evidence WHERE id = ?`)
      .get(id) as Record<string, unknown>;
    return mapEvidence(row);
  }

  getEvidenceAnchor(engagementId: string): EvidenceChainAnchor | null {
    return this.evidenceChain.getAnchor(engagementId);
  }

  setEvidenceAnchor(engagementId: string, tipHash: string, count: number): void {
    this.evidenceChain.setAnchor(engagementId, tipHash, count);
  }

  /** Check every receipt's hash and the anchored tip. Never writes. */
  verifyEvidenceChain(engagementId: string): { valid: boolean; count: number; brokenAtId?: string } {
    return this.evidenceChain.verify(engagementId);
  }

  // ─── Methodology & Notes ──────────────────────────────────────────────────

  /**
   * Add checklist items introduced since this engagement was created.
   * Idempotent: existing items keep their checked state and notes.
   */
  syncMethodologyDefaults(engagementId: string): number {
    const rows = this.db
      .query("SELECT name FROM methodology_items WHERE engagement_id = ?")
      .all(engagementId) as Array<{ name: string }>;
    const existing = new Set(rows.map((item) => item.name));
    const missing = DEFAULT_METHODOLOGY_ITEMS.filter((item) => !existing.has(item.name));
    if (missing.length === 0) return 0;
    const ts = nowIso();
    this.db.transaction(() => {
      this.insertMethodologyRows(engagementId, missing, ts);
    }).immediate();
    return missing.length;
  }

  listMethodology(engagementId: string): MethodologyItem[] {
    const rows = this.db
      .query("SELECT * FROM methodology_items WHERE engagement_id = ? ORDER BY rowid ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => omitUndefined<MethodologyItem>({
      id: String(r.id),
      engagementId: String(r.engagement_id),
      category: String(r.category),
      name: String(r.name),
      checked: Number(r.checked) === 1,
      notes: r.notes ? String(r.notes) : undefined,
      updatedAt: String(r.updated_at),
    }));
  }

  toggleMethodology(
    engagementId: string,
    idOrName: string,
    checked?: boolean,
    notes?: string,
  ): MethodologyItem | null {
    const items = this.listMethodology(engagementId);
    const needle = idOrName.toLowerCase();
    const target =
      items.find((i) => i.id === idOrName) ??
      items.find((i) => i.name.toLowerCase() === needle) ??
      items.find((i) => i.name.toLowerCase().includes(needle));
    if (!target) return null;

    const nextChecked = checked !== undefined ? checked : !target.checked;
    const nextNotes = notes !== undefined ? notes : target.notes ?? "";
    const ts = nowIso();
    this.db
      .query("UPDATE methodology_items SET checked = ?, notes = ?, updated_at = ? WHERE id = ?")
      .run(nextChecked ? 1 : 0, nextNotes, ts, target.id);
    return omitUndefined<MethodologyItem>({ ...target, checked: nextChecked, notes: nextNotes || undefined, updatedAt: ts });
  }

  listNotes(engagementId: string): EngagementNote[] {
    const rows = this.db
      .query("SELECT * FROM notes WHERE engagement_id = ? ORDER BY created_at ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      engagementId: String(r.engagement_id),
      text: String(r.text),
      author: String(r.author),
      createdAt: String(r.created_at),
    }));
  }

  addNote(engagementId: string, text: string, author = "operator", authorSessionId?: string): EngagementNote {
    const id = newId("note");
    const ts = nowIso();
    this.db
      .query("INSERT INTO notes (id, engagement_id, text, author, created_at, author_session_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, engagementId, text, author, ts, authorSessionId ?? null);
    return { id, engagementId, text, author, createdAt: ts };
  }

  getNoteOwnership(engagementId: string, noteId: string): { author_session_id: string | null } | null {
    return this.db.query<{ author_session_id: string | null }, [string, string]>(
      "SELECT author_session_id FROM notes WHERE engagement_id = ? AND id = ?",
    ).get(engagementId, noteId);
  }

  deleteNote(noteId: string): boolean {
    return this.db.query("DELETE FROM notes WHERE id = ?").run(noteId).changes > 0;
  }

  // ─── Machines ─────────────────────────────────────────────────────────────

  listMachines(): Machine[] {
    const rows = this.db
      .query("SELECT * FROM machines ORDER BY kind ASC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => mapMachine(r));
  }

  getMachine(id: string): Machine | null {
    const row = this.db.query("SELECT * FROM machines WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? mapMachine(row) : null;
  }

  upsertLocalMachine(capabilities: MachineCapabilities): Machine {
    const existing = this.db.query("SELECT * FROM machines WHERE kind = 'local' LIMIT 1").get() as Record<string, unknown> | null;
    const ts = nowIso();
    if (existing) {
      const id = String(existing.id);
      this.db
        .query("UPDATE machines SET status = 'online', capabilities_json = ?, last_probed_at = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(capabilities), ts, ts, id);
      return this.getMachine(id)!;
    }
    const id = "mch_local";
    this.db
      .query(
        `INSERT INTO machines (id, name, kind, status, capabilities_json, last_probed_at, created_at, updated_at)
         VALUES (?, ?, 'local', 'online', ?, ?, ?, ?)`,
      )
      .run(id, `local (${capabilities.hostname})`, JSON.stringify(capabilities), ts, ts, ts);
    return this.getMachine(id)!;
  }

  addMachine(input: Loose<{
    name: string;
    kind: MachineKind;
    sshTarget?: string;
    sshPort?: number;
    sshIdentityFile?: string;
    remoteWorkdir?: string;
    daemonUrl?: string;
  }>): Machine {
    const id = newId("mch");
    const ts = nowIso();
    const emptyCaps: MachineCapabilities = {
      hostname: input.sshTarget || input.name,
      os: "unknown",
      isKali: false,
      providers: {},
      tools: [],
      wordlists: [],
      caidoDetected: false,
    };
    this.db
      .query(
        `INSERT INTO machines (id, name, kind, ssh_target, ssh_port, ssh_identity_file, remote_workdir, daemon_url, status, capabilities_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.kind,
        input.sshTarget ?? null,
        input.sshPort ?? 22,
        input.sshIdentityFile ?? null,
        input.remoteWorkdir ?? null,
        input.daemonUrl ?? null,
        JSON.stringify(emptyCaps),
        ts,
        ts,
      );
    return this.getMachine(id)!;
  }

  updateMachineProbe(id: string, status: MachineStatus, capabilities: MachineCapabilities): Machine | null {
    const ts = nowIso();
    this.db
      .query("UPDATE machines SET status = ?, capabilities_json = ?, last_probed_at = ?, updated_at = ? WHERE id = ?")
      .run(status, JSON.stringify(capabilities), ts, ts, id);
    return this.getMachine(id);
  }

  /** The last numbered frame that arrived from this run of a node's daemon. */
  getReceivedFrame(machineId: string, runId: string): number {
    const row = this.db
      .query("SELECT received FROM node_runs WHERE machine_id = ? AND run_id = ?")
      .get(machineId, runId) as { received: number } | null;
    return row?.received ?? 0;
  }

  saveReceivedFrame(machineId: string, runId: string, received: number): void {
    // A removed machine can still be connected.
    this.db
      .query("INSERT OR REPLACE INTO node_runs (machine_id, run_id, received) SELECT id, ?, ? FROM machines WHERE id = ?")
      .run(runId, received, machineId);
  }

  deleteMachine(id: string): boolean {
    return this.db.query("DELETE FROM machines WHERE id = ? AND kind != 'local'").run(id).changes > 0;
  }

  upsertRemoteNodeMachine(input: Loose<{
    id?: string;
    name: string;
    capabilities: MachineCapabilities;
    daemonUrl?: string;
  }>): Machine {
    const ts = nowIso();
    if (input.id) {
      const existing = this.getMachine(input.id);
      if (existing && existing.kind === "remote_daemon") {
        this.db
          .query(
            `UPDATE machines
             SET name = ?, status = 'online', capabilities_json = ?, daemon_url = ?, last_probed_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.name,
            JSON.stringify(input.capabilities),
            input.daemonUrl ?? existing.daemonUrl ?? null,
            ts,
            ts,
            existing.id,
          );
        return this.getMachine(existing.id)!;
      }
    }

    const id = newId("mch");
    this.db
      .query(
        `INSERT INTO machines (id, name, kind, daemon_url, status, capabilities_json, last_probed_at, created_at, updated_at)
         VALUES (?, ?, 'remote_daemon', ?, 'online', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.daemonUrl ?? null,
        JSON.stringify(input.capabilities),
        ts,
        ts,
        ts,
      );
    return this.getMachine(id)!;
  }

  // ─── Health & metrics ─────────────────────────────────────────────────────

  /** Whether the database still answers. False once its file is closed, locked away or damaged. */
  isReadable(): boolean {
    try {
      this.db.query("SELECT 1 FROM engagements LIMIT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  /** Counts for `GET /api/metrics`. Never names or contents. */
  countWork(): { databaseBytes: number; pendingApprovals: number; sessions: Partial<Record<SessionStatus, number>> } {
    const count = (sql: string) => Number((this.db.query(sql).get() as { n: number }).n);
    const sessions = this.db.query("SELECT status, COUNT(*) AS n FROM sessions GROUP BY status").all() as Array<{
      status: SessionStatus;
      n: number;
    }>;
    return {
      databaseBytes: count("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()"),
      pendingApprovals: count("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'"),
      sessions: Object.fromEntries(sessions.map(({ status, n }) => [status, n])),
    };
  }

  // ─── Sessions & Messages ──────────────────────────────────────────────────

  listSessions(engagementId?: string): AgentSession[] {
    const rows = engagementId
      ? (this.db
          .query("SELECT * FROM sessions WHERE engagement_id = ? ORDER BY updated_at DESC")
          .all(engagementId) as Array<Record<string, unknown>>)
      : (this.db
          .query("SELECT * FROM sessions ORDER BY updated_at DESC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => mapSession(r));
  }

  getSession(id: string): AgentSession | null {
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? mapSession(row) : null;
  }

  createSessionRecord(input: Loose<{
    id?: string;
    engagementId: string;
    machineId: string;
    provider: ProviderKind;
    role: AgentRole;
    title: string;
    model?: string;
    thinkingLevel?: string;
    workdir: string;
    sessionDir?: string;
    parentSessionId?: string;
    intentNodeId?: string;
  }>): AgentSession {
    const id = input.id || newId("ses");
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO sessions (id, engagement_id, machine_id, provider, role, title, model, thinking_level, workdir, session_dir, status, parent_session_id, intent_node_id, cost_usd, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.engagementId,
        input.machineId,
        input.provider,
        input.role,
        input.title,
        input.model ?? null,
        input.thinkingLevel ?? null,
        input.workdir,
        input.sessionDir ?? null,
        input.parentSessionId ?? null,
        input.intentNodeId ?? null,
        ts,
        ts,
      );
    return this.getSession(id)!;
  }

  updateSessionState(
    id: string,
    patch: Partial<{
      status: SessionStatus;
      statusDetail: string | null;
      errorCategory: SessionErrorCategory | null;
      connectionWarning: SessionConnectionWarning | null;
      model: string;
      thinkingLevel: string;
      sessionDir: string;
      summary: string | null;
      lastActivity: string | null;
      settledAt: string | null;
      archivedAt: string | null;
      parentSessionId: string | null;
      costUsd: number;
    }>,
  ): AgentSession | null {
    const cur = this.getSession(id);
    if (!cur) return null;
    this.db
      .query(
        `UPDATE sessions SET status = ?, status_detail = ?, error_category = ?, connection_warning = ?, model = ?, thinking_level = ?, session_dir = ?, summary = ?, last_activity = ?, settled_at = ?, archived_at = ?, parent_session_id = ?, cost_usd = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.statusDetail === null ? null : (patch.statusDetail ?? cur.statusDetail ?? null),
        patch.errorCategory === null ? null : (patch.errorCategory ?? cur.errorCategory ?? null),
        patch.connectionWarning === null ? null : (patch.connectionWarning ?? cur.connectionWarning ?? null),
        patch.model ?? cur.model ?? null,
        patch.thinkingLevel ?? cur.thinkingLevel ?? null,
        patch.sessionDir ?? cur.sessionDir ?? null,
        patch.summary === null ? null : (patch.summary ?? cur.summary ?? null),
        patch.lastActivity === null ? null : (patch.lastActivity ?? cur.lastActivity ?? null),
        patch.settledAt === null ? null : (patch.settledAt ?? cur.settledAt ?? null),
        patch.archivedAt === null ? null : (patch.archivedAt ?? cur.archivedAt ?? null),
        patch.parentSessionId === null ? null : (patch.parentSessionId ?? cur.parentSessionId ?? null),
        patch.costUsd ?? cur.costUsd,
        nowIso(),
        id,
      );
    return this.getSession(id);
  }

  /**
   * Startup reconciliation. Local agent processes died with the server, so
   * their live sessions are stopped and their pending approvals expired.
   * Sessions on remote nodes may still be running there (#138): they are left
   * live, marked `machine_offline` while waiting for their node, and keep
   * their pending approvals. The node's `node.hello` (`activeSessionIds`)
   * then reattaches or retires them. Returns the remote machine ids that have
   * such waiting sessions so the caller can arm the reconnect grace window.
   */
  reconcileStaleOnStartup(): string[] {
    const ts = nowIso();
    const remoteMachineSubquery = `SELECT id FROM machines WHERE kind = 'remote_daemon'`;
    this.db
      .query(
        `UPDATE sessions SET status = 'stopped', status_detail = 'Server restarted — click Resume to continue', connection_warning = NULL, updated_at = ?
         WHERE status IN ('starting', 'working', 'blocked', 'idle') AND machine_id NOT IN (${remoteMachineSubquery})`,
      )
      .run(ts);
    this.db
      .query(
        `UPDATE sessions SET connection_warning = NULL, updated_at = ?
         WHERE connection_warning IS NOT NULL AND machine_id NOT IN (${remoteMachineSubquery})`,
      )
      .run(ts);
    const waitingRemote = this.db
      .query(
        `SELECT DISTINCT machine_id FROM sessions
         WHERE status NOT IN ('stopped', 'settled', 'archived') AND machine_id IN (${remoteMachineSubquery})`,
      )
      .all() as Array<{ machine_id: string }>;
    this.db
      .query(
        `UPDATE approvals SET status = 'expired', resolved_at = ?
         WHERE status = 'pending'
           AND session_id NOT IN (
             SELECT id FROM sessions
             WHERE status NOT IN ('stopped', 'settled', 'archived') AND machine_id IN (${remoteMachineSubquery})
           )`,
      )
      .run(ts);
    this.db
      .query(
        `UPDATE machines SET status = 'offline', updated_at = ? WHERE kind = 'remote_daemon' AND status = 'online'`,
      )
      .run(ts);
    return waitingRemote.map((r) => r.machine_id);
  }

  deleteSession(id: string): boolean {
    return this.db.query("DELETE FROM sessions WHERE id = ?").run(id).changes > 0;
  }

  /** A whole transcript, for archives. It can be very long: anything else wants `pageSessionMessages`. */
  listSessionMessages(sessionId: string): SessionMessage[] {
    const rows = this.db
      .query("SELECT * FROM session_messages WHERE session_id = ? ORDER BY seq ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => mapSessionMessage(r));
  }

  /** The newest messages, or the newest of those before the message with `seq` = `before`. */
  pageSessionMessages(sessionId: string, opts: Loose<{ limit: number; before?: number }>): SessionMessagePage {
    const rows = this.db
      .query("SELECT * FROM session_messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
      .all(sessionId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > opts.limit;
    const messages = rows.slice(0, opts.limit).reverse().map((r) => mapSessionMessage(r));
    return omitUndefined<SessionMessagePage>({ messages, nextBefore: hasMore ? messages[0]!.seq : undefined });
  }

  appendSessionMessage(input: Loose<{
    sessionId: string;
    role: SessionMessageRole;
    kind: SessionMessageKind;
    content: string;
    toolName?: string;
    toolCallId?: string;
    toolInput?: Record<string, unknown>;
    isError?: boolean;
  }>): SessionMessage {
    const toolInputJson = input.toolInput ? JSON.stringify(input.toolInput) : null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return this.db
          .transaction(() => {
            const id = newId("msg");
            const ts = nowIso();
            const row = this.db
              .query(
                `INSERT INTO session_messages (id, session_id, seq, role, kind, content, tool_name, tool_call_id, tool_input_json, is_error, created_at)
                 VALUES (?, ?, COALESCE((SELECT MAX(seq) FROM session_messages WHERE session_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?)
                 RETURNING seq`,
              )
              .get(
                id,
                input.sessionId,
                input.sessionId,
                input.role,
                input.kind,
                input.content,
                input.toolName ?? null,
                input.toolCallId ?? null,
                toolInputJson,
                input.isError ? 1 : 0,
                ts,
              ) as { seq: number };
            return omitUndefined<SessionMessage>({
              id,
              sessionId: input.sessionId,
              seq: Number(row.seq),
              role: input.role,
              kind: input.kind,
              content: input.content,
              toolName: input.toolName,
              toolCallId: input.toolCallId,
              toolInput: input.toolInput,
              isError: input.isError,
              createdAt: ts,
            });
          })
          .immediate();
      } catch (err) {
        if (!isUniqueConstraintError(err) || attempt === 4) throw err;
      }
    }
    throw new Error("Failed to allocate session message seq");
  }

  // ─── Activity timeline (append-only) ──────────────────────────────────────

  appendActivity(input: Loose<Omit<ActivityEvent, "id" | "createdAt"> & { createdAt?: string }>): ActivityEvent {
    const id = newId("act");
    const createdAt = input.createdAt ?? nowIso();
    this.db
      .query(
        `INSERT INTO activity_events (id, engagement_id, type, actor, actor_kind, session_id, machine_id, target_id, target_kind, summary, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.engagementId,
        input.type,
        input.actor,
        input.actorKind,
        input.sessionId ?? null,
        input.machineId ?? null,
        input.targetId ?? null,
        input.targetKind ?? null,
        input.summary,
        input.detail ? JSON.stringify(input.detail) : null,
        createdAt,
      );
    return omitUndefined<ActivityEvent>({ ...input, id, createdAt });
  }

  /**
   * Newest-first page of an engagement's activity. `q` matches summary, actor and
   * detail case-insensitively; `cursor` is the opaque `nextCursor` of the previous page.
   */
  listActivity(
    engagementId: string,
    opts: Loose<{
      q?: string;
      sessionId?: string;
      machineId?: string;
      types?: ActivityType[];
      since?: string;
      until?: string;
      limit?: number;
      cursor?: string;
    }> = {},
  ): ActivityPage {
    const where = ["engagement_id = ?"];
    const params: Array<string | number> = [engagementId];
    const q = opts.q?.trim();
    if (q) {
      const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(lower(summary) LIKE ? ESCAPE '\\' OR lower(actor) LIKE ? ESCAPE '\\' OR lower(COALESCE(detail_json, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like);
    }
    if (opts.sessionId) {
      where.push("session_id = ?");
      params.push(opts.sessionId);
    }
    if (opts.machineId) {
      where.push("machine_id = ?");
      params.push(opts.machineId);
    }
    if (opts.types && opts.types.length > 0) {
      where.push(`type IN (${opts.types.map(() => "?").join(", ")})`);
      params.push(...opts.types);
    }
    if (opts.since) {
      where.push("created_at >= ?");
      params.push(opts.since);
    }
    if (opts.until) {
      where.push("created_at <= ?");
      params.push(opts.until);
    }
    if (opts.cursor) {
      const sep = opts.cursor.lastIndexOf("|");
      const curTs = opts.cursor.slice(0, sep);
      const curRow = Number(opts.cursor.slice(sep + 1));
      if (sep > 0 && Number.isFinite(curRow)) {
        where.push("(created_at < ? OR (created_at = ? AND rowid < ?))");
        params.push(curTs, curTs, curRow);
      }
    }
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
    const rows = this.db
      .query(
        `SELECT rowid AS _rowid, * FROM activity_events WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as Array<Record<string, unknown>>;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      events: page.map((r) => mapActivity(r)),
      ...(rows.length > limit && last ? { nextCursor: `${String(last.created_at)}|${Number(last._rowid)}` } : {}),
    };
  }

  addOrchestrationEvent(input: Loose<{
    engagementId: string;
    kind: OrchestrationEventKind;
    fromSessionId: string;
    toSessionId?: string;
    label: string;
    detail?: string;
  }>): OrchestrationEvent {
    const id = newId("oev");
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO orchestration_events (id, engagement_id, kind, from_session_id, to_session_id, label, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.engagementId,
        input.kind,
        input.fromSessionId,
        input.toSessionId ?? null,
        input.label,
        input.detail ?? null,
        ts,
      );
    return omitUndefined<OrchestrationEvent>({
      id,
      engagementId: input.engagementId,
      kind: input.kind,
      fromSessionId: input.fromSessionId,
      toSessionId: input.toSessionId,
      label: input.label,
      detail: input.detail,
      createdAt: ts,
    });
  }

  listOrchestrationEvents(engagementId: string, limit = 60): OrchestrationEvent[] {
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT id, engagement_id, kind, from_session_id, to_session_id, label, detail, created_at, rowid AS _ord
           FROM orchestration_events
           WHERE engagement_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         ) ORDER BY created_at ASC, _ord ASC`,
      )
      .all(engagementId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => omitUndefined<OrchestrationEvent>({
      id: String(r.id),
      engagementId: String(r.engagement_id),
      kind: String(r.kind) as OrchestrationEventKind,
      fromSessionId: String(r.from_session_id),
      toSessionId: r.to_session_id ? String(r.to_session_id) : undefined,
      label: String(r.label),
      detail: r.detail ? String(r.detail) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  // ─── Approvals ────────────────────────────────────────────────────────────

  /** Every pending approval, then the most recent resolved ones. Newest first within each. */
  listApprovals(status?: ApprovalStatus, engagementId?: string): ApprovalRequest[] {
    const select = (which: string, limit: number) =>
      this.db
        .query(
          `SELECT * FROM approvals
           WHERE ${which} AND (?1 IS NULL OR status = ?1) AND (?2 IS NULL OR engagement_id = ?2)
           ORDER BY created_at DESC LIMIT ?3`,
        )
        .all(status ?? null, engagementId ?? null, limit) as Array<Record<string, unknown>>;
    // An agent is waiting on each pending one, so those are never cut off.
    const unlimited = -1;
    return [
      ...select("status = 'pending'", unlimited),
      ...select("status != 'pending'", RESOLVED_APPROVALS_LIMIT),
    ].map((r) => mapApproval(r));
  }

  getApproval(id: string): ApprovalRequest | null {
    const row = this.db.query("SELECT * FROM approvals WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? mapApproval(row) : null;
  }

  createApproval(input: Loose<{
    engagementId: string;
    sessionId: string;
    machineId: string;
    kind: ApprovalKind;
    title: string;
    message: string;
    details?: Record<string, unknown>;
    options?: string[];
    rpcRequestId?: string;
  }>): ApprovalRequest {
    const id = newId("apr");
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO approvals (id, engagement_id, session_id, machine_id, kind, title, message, details_json, options_json, rpc_request_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        input.engagementId,
        input.sessionId,
        input.machineId,
        input.kind,
        visibleText(input.title),
        visibleText(input.message),
        JSON.stringify(input.details ?? {}),
        input.options ? JSON.stringify(input.options) : null,
        input.rpcRequestId ?? null,
        ts,
      );
    return this.getApproval(id)!;
  }

  resolveApproval(
    id: string,
    status: "approved" | "denied" | "expired",
    decisionNote?: string,
    responseValue?: unknown,
    resolvedBy?: string,
  ): ApprovalRequest | null {
    const ts = nowIso();
    const row = this.db
      .query(
        `UPDATE approvals SET status = ?, decision_note = ?, response_value_json = ?, resolved_at = ?, resolved_by = ? WHERE id = ? AND status = 'pending' RETURNING *`,
      )
      .get(
        status,
        decisionNote ?? null,
        responseValue !== undefined ? JSON.stringify(responseValue) : null,
        ts,
        resolvedBy ?? null,
        id,
      ) as Record<string, unknown> | null;
    return row ? mapApproval(row) : null;
  }
}
