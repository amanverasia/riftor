import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_METHODOLOGY_ITEMS,
  normalizeHost,
  type AccessRole,
  type ActivityEvent,
  type ActivityPage,
  type ActivityType,
  type AccessTokenRecord,
  type AgentRole,
  type AgentSession,
  type ApprovalKind,
  type ApprovalRequest,
  type ApprovalStatus,
  type Asset,
  type AssetCoverageStatus,
  type AssetKind,
  type AuthPrincipal,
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
  type Machine,
  type MachineCapabilities,
  type MachineKind,
  type MachineStatus,
  type MethodologyItem,
  type NodeJoinTokenRecord,
  type NoiseProfile,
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
  type Loose,
  omitUndefined,
} from "@riftor/contracts";
import { newId } from "./ids.ts";

function nowIso(): string {
  return new Date().toISOString();
}

function slugify(value: string): string {
  const words = value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.join("-").slice(0, 48) || "engagement";
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Anchored tip of an engagement's evidence hash chain (issue #70). */
export interface EvidenceChainAnchor {
  engagementId: string;
  tipHash: string;
  count: number;
  updatedAt: string;
}

interface EvidenceVerifyCacheEntry {
  dataVersion: number;
  inserts: number;
  mutations: number;
  anchorTip: string | null;
  anchorCount: number | null;
  count: number;
  lastRowid: number;
  lastSha256: string;
  lastId?: string | undefined;
  prefixValid: boolean;
  valid: boolean;
  brokenAtId?: string | undefined;
}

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

/**
 * Hash one evidence receipt into the per-engagement chain.
 *
 * `hashVersion` 1 (or NULL, for rows written before versioning) hashes only the
 * legacy 14-element tuple. That tuple deliberately does NOT cover provenance
 * (`createdBySessionId`, `machineId`, `source`) or `hashVersion` itself: legacy
 * rows keep verifying unchanged, but those fields on a v1 row are
 * unauthenticated and may be attached or edited without breaking the chain.
 * Version 2 rows append the hash version and provenance to the tuple.
 * Never change the v1 tuple; add a new version instead.
 */
export function computeEvidenceSha256(
  prevHash: string,
  ev: Loose<{
    id: string;
    engagementId: string;
    findingId?: string;
    assetId?: string;
    kind: string;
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
    createdAt: string;
  }>,
): string {
  const canonical: Array<string | number> = [
    prevHash,
    ev.id,
    ev.engagementId,
    ev.findingId ?? "",
    ev.assetId ?? "",
    ev.kind,
    ev.title,
    ev.filename ?? "",
    ev.filePath ?? "",
    ev.caidoRequestId ?? "",
    ev.rawRequest ?? "",
    ev.rawResponse ?? "",
    ev.curlCommand ?? "",
    ev.createdAt,
  ];
  if (ev.hashVersion === 2) {
    canonical.push(2, ev.createdBySessionId ?? "", ev.machineId ?? "", ev.source ?? "");
  }
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

const WORKSPACE_DIRS = [
  "recon",
  "poc",
  "artifacts",
  "notes",
  "reports",
  "loot",
  "requests",
  "wordlists",
];

export async function scaffoldEngagementWorkdir(
  workdir: string,
  scope: Scope,
): Promise<void> {
  if (!workdir) return;
  try {
    for (const dir of WORKSPACE_DIRS) {
      await mkdir(join(workdir, dir), { recursive: true });
    }
    const scopeMd = [
      `# Scope — ${scope.target}`,
      "",
      `- **Platform:** ${scope.platform || "N/A"}`,
      `- **Mode:** ${scope.mode}`,
      "",
      "## In-Scope",
      ...(scope.inScope.length ? scope.inScope.map((s) => `- \`${s}\``) : ["_(none)_"]),
      "",
      "## Out-of-Scope",
      ...(scope.outOfScope.length ? scope.outOfScope.map((s) => `- \`${s}\``) : ["_(none)_"]),
      ...(scope.notes ? ["", "## Notes", scope.notes] : []),
      "",
    ].join("\n");
    await writeFile(join(workdir, "scope.md"), scopeMd, "utf8");

    const giPath = join(workdir, ".gitignore");
    const marker = "loot/\nrequests/\nartifacts/\n*.key\n*.pem\n*.token\n";
    const existing = await readFile(giPath, "utf8").catch(() => "");
    if (!existing.includes("loot/")) {
      await writeFile(giPath, existing ? `${existing}\n${marker}` : marker, "utf8");
    }
  } catch {
    // Non-fatal if workspace directory isn't locally writable
  }
}

export class RiftorStores {
  private evidenceCacheEnabled = false;
  private readonly evidenceVerifyCache = new Map<string, EvidenceVerifyCacheEntry>();
  private readonly lastTokenTouchAt = new Map<string, number>();

  constructor(
    public readonly db: Database,
    public readonly defaultWorkdirRoot: string,
  ) {
    try {
      this.db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _riftor_ev_gen (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          inserts INTEGER NOT NULL DEFAULT 0,
          mutations INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO _riftor_ev_gen (id, inserts, mutations) VALUES (1, 0, 0);
        CREATE TEMP TRIGGER IF NOT EXISTS _riftor_ev_ai AFTER INSERT ON main.evidence BEGIN
          UPDATE _riftor_ev_gen SET inserts = inserts + 1 WHERE id = 1;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS _riftor_ev_au AFTER UPDATE ON main.evidence BEGIN
          UPDATE _riftor_ev_gen SET mutations = mutations + 1 WHERE id = 1;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS _riftor_ev_ad AFTER DELETE ON main.evidence BEGIN
          UPDATE _riftor_ev_gen SET mutations = mutations + 1 WHERE id = 1;
        END;
      `);
      this.evidenceCacheEnabled = true;
    } catch {
      // Read-only connections (e.g. `riftor doctor`) cannot create temp tables.
      this.evidenceCacheEnabled = false;
    }
  }

  // ─── Engagements ──────────────────────────────────────────────────────────

  listEngagements(): Engagement[] {
    const rows = this.db
      .query("SELECT * FROM engagements ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEngagement(r));
  }

  getEngagement(id: string): Engagement | null {
    const row = this.db
      .query("SELECT * FROM engagements WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapEngagement(row) : null;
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
        while (slugStmt.get(slug)) {
          slug = `${baseSlug}-${suffix++}`;
        }
        const workdir = input.workdir || join(this.defaultWorkdirRoot, "engagements", slug);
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

  private mapEngagement(r: Record<string, unknown>): Engagement {
    return omitUndefined<Engagement>({
      id: String(r.id),
      name: String(r.name),
      slug: String(r.slug),
      workdir: String(r.workdir),
      scope: parseJson<Scope>(String(r.scope_json), {
        target: "",
        inScope: [],
        outOfScope: [],
        mode: "strict",
      }),
      noiseProfile: String(r.noise_profile) as NoiseProfile,
      budgetUsd: r.budget_usd !== null && r.budget_usd !== undefined ? Number(r.budget_usd) : undefined,
      status: String(r.status) as Engagement["status"],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    });
  }

  // ─── Assets ───────────────────────────────────────────────────────────────

  listAssets(engagementId: string): Asset[] {
    const rows = this.db
      .query("SELECT * FROM assets WHERE engagement_id = ? ORDER BY created_at ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAsset(r));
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
            out.push(this.mapAsset(inserted));
          } else {
            const existing = selectExistingStmt.get(engagementId, item.kind, normalized) as Record<
              string,
              unknown
            > | null;
            if (existing) {
              if (!parentCache.get(normalized)) {
                parentCache.set(normalized, String(existing.id));
              }
              out.push(this.mapAsset(existing));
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
    return row ? this.mapAsset(row) : null;
  }

  private mapAsset(r: Record<string, unknown>): Asset {
    return omitUndefined<Asset>({
      id: String(r.id),
      engagementId: String(r.engagement_id),
      kind: String(r.kind) as AssetKind,
      value: String(r.value),
      normalizedValue: String(r.normalized_value),
      parentAssetId: r.parent_asset_id ? String(r.parent_asset_id) : undefined,
      coverageStatus: String(r.coverage_status) as AssetCoverageStatus,
      tags: parseJson<string[]>(String(r.tags_json), []),
      metadata: parseJson<Record<string, unknown>>(String(r.metadata_json), {}),
      discoveredBySessionId: r.discovered_by_session_id ? String(r.discovered_by_session_id) : undefined,
      machineId: r.machine_id ? String(r.machine_id) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    });
  }

  // ─── Exploration Graph ────────────────────────────────────────────────────

  listExploration(engagementId: string): ExplorationNode[] {
    const rows = this.db
      .query("SELECT * FROM exploration_nodes WHERE engagement_id = ? ORDER BY created_at ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapExploration(r));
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
    return this.mapExploration(row);
  }

  updateExplorationNode(
    nodeId: string,
    patch: Partial<{ status: ExplorationNodeStatus; detail: string; assignedSessionId: string }>,
  ): ExplorationNode | null {
    const row = this.db.query("SELECT * FROM exploration_nodes WHERE id = ?").get(nodeId) as Record<string, unknown> | null;
    if (!row) return null;
    const current = this.mapExploration(row);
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
    return this.mapExploration(updated);
  }

  private mapExploration(r: Record<string, unknown>): ExplorationNode {
    return omitUndefined<ExplorationNode>({
      id: String(r.id),
      engagementId: String(r.engagement_id),
      kind: String(r.kind) as ExplorationNodeKind,
      title: String(r.title),
      detail: String(r.detail),
      status: String(r.status) as ExplorationNodeStatus,
      parentId: r.parent_id ? String(r.parent_id) : undefined,
      assignedSessionId: r.assigned_session_id ? String(r.assigned_session_id) : undefined,
      anchorAssetIds: parseJson<string[]>(String(r.anchor_asset_ids_json), []),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    });
  }

  // ─── Findings ─────────────────────────────────────────────────────────────

  listFindings(engagementId: string): Finding[] {
    const rows = this.db
      .query("SELECT * FROM findings WHERE engagement_id = ? ORDER BY number ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFinding(r));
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
              .map((r) => this.mapFinding(r))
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

            return { finding: this.mapFinding(insertedRow), possibleDuplicates };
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
    const cur = this.mapFinding(row);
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
    return this.mapFinding(updated);
  }

  getFinding(findingId: string, engagementId: string): Finding | null {
    const row = this.db
      .query("SELECT * FROM findings WHERE id = ? AND engagement_id = ?")
      .get(findingId, engagementId) as Record<string, unknown> | null;
    return row ? this.mapFinding(row) : null;
  }

  deleteFinding(findingId: string, engagementId?: string): boolean {
    const res = engagementId === undefined
      ? this.db.query("DELETE FROM findings WHERE id = ?").run(findingId)
      : this.db.query("DELETE FROM findings WHERE id = ? AND engagement_id = ?").run(findingId, engagementId);
    return res.changes > 0;
  }

  private mapFinding(r: Record<string, unknown>): Finding {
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
      steps: parseJson<string[]>(String(r.steps_json), []),
      impact: String(r.impact),
      remediation: r.remediation ? String(r.remediation) : undefined,
      cvss: r.cvss ? String(r.cvss) : undefined,
      cwe: r.cwe ? String(r.cwe) : undefined,
      references: parseJson<string[]>(String(r.references_json), []),
      tags: parseJson<string[]>(String(r.tags_json), []),
      assetIds: parseJson<string[]>(String(r.asset_ids_json), []),
      evidenceIds: parseJson<string[]>(String(r.evidence_ids_json), []),
      reviewState: String(r.review_state ?? "needs_review") as FindingReviewState,
      reviewRationale: r.review_rationale ? String(r.review_rationale) : undefined,
      reviewedBy: r.reviewed_by ? String(r.reviewed_by) : undefined,
      reviewedAt: r.reviewed_at ? String(r.reviewed_at) : undefined,
      createdBySessionId: r.created_by_session_id ? String(r.created_by_session_id) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    });
  }

  // ─── Evidence (SHA-256 hash chain) ────────────────────────────────────────

  /** Complete receipts, for reports and archives. Anything that only lists them wants `listEvidenceSummaries`. */
  listEvidence(engagementId: string): Evidence[] {
    const rows = this.db
      .query("SELECT * FROM evidence WHERE engagement_id = ? ORDER BY rowid ASC")
      .all(engagementId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvidence(r));
  }

  /** The named receipts with what they captured. Skips IDs the engagement doesn't have. */
  getEvidence(engagementId: string, ids: readonly string[]): Evidence[] {
    const rows = this.db
      .query(
        "SELECT * FROM evidence WHERE engagement_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC",
      )
      .all(engagementId, JSON.stringify(ids)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvidence(r));
  }

  listEvidenceSummaries(engagementId: string, findingId?: string): EvidenceSummary[] {
    const rows = this.db
      .query(
        `SELECT ${EVIDENCE_SUMMARY_COLUMNS} FROM evidence
         WHERE engagement_id = ?1 AND (?2 IS NULL OR finding_id = ?2) ORDER BY rowid ASC`,
      )
      .all(engagementId, findingId ?? null) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvidence(r));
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
          const list = parseJson<string[]>(fRow.evidence_ids_json, []);
          if (!list.includes(id)) {
            list.push(id);
            this.db
              .query("UPDATE findings SET evidence_ids_json = ?, updated_at = ? WHERE id = ? AND engagement_id = ?")
              .run(JSON.stringify(list), nowIso(), input.findingId, engagementId);
          }
        }
      }

      this.advanceEvidenceAnchor(engagementId, sha256, createdAt);

      this.db.exec("RELEASE add_evidence");
    } catch (err) {
      this.db.exec("ROLLBACK TO add_evidence");
      this.db.exec("RELEASE add_evidence");
      throw err;
    }

    const row = this.db
      .query(`SELECT ${EVIDENCE_SUMMARY_COLUMNS} FROM evidence WHERE id = ?`)
      .get(id) as Record<string, unknown>;
    return this.mapEvidence(row);
  }

  // ─── Evidence chain anchor (issue #70) ───────────────────────────────────

  /**
   * Read the anchored tip for an engagement's evidence chain, if one exists.
   * Rows written before this table existed (or imported by older builds) have
   * no anchor until the first verification bootstraps one.
   */
  getEvidenceAnchor(engagementId: string): EvidenceChainAnchor | null {
    try {
      const row = this.db
        .query("SELECT tip_hash, evidence_count, updated_at FROM evidence_chain_anchors WHERE engagement_id = ?")
        .get(engagementId) as { tip_hash: string; evidence_count: number; updated_at: string } | null;
      return row
        ? { engagementId, tipHash: String(row.tip_hash), count: Number(row.evidence_count), updatedAt: String(row.updated_at) }
        : null;
    } catch (err) {
      if (err instanceof Error && err.message.includes("no such table")) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Bootstrap missing anchors for legacy engagements that already have rows in
   * `evidence`, without modifying empty engagements or mutating during reads (#144).
   */
  bootstrapEvidenceAnchors(): number {
    const res = this.db
      .query(
        `INSERT INTO evidence_chain_anchors (engagement_id, tip_hash, evidence_count, updated_at)
         SELECT e.engagement_id,
                (SELECT e2.sha256 FROM evidence e2 WHERE e2.engagement_id = e.engagement_id ORDER BY e2.rowid DESC LIMIT 1),
                COUNT(*),
                COALESCE(MAX(e.created_at), ?)
         FROM evidence e
         WHERE NOT EXISTS (
           SELECT 1 FROM evidence_chain_anchors a WHERE a.engagement_id = e.engagement_id
         )
         GROUP BY e.engagement_id
         ON CONFLICT(engagement_id) DO NOTHING`,
      )
      .run(nowIso());
    return res.changes;
  }

  /**
   * Write (or replace) the anchored tip. Used by verification bootstrap and by
   * archive import, which rebuilds the anchor from the imported receipts.
   */
  setEvidenceAnchor(engagementId: string, tipHash: string, count: number): void {
    this.db
      .query(
        `INSERT INTO evidence_chain_anchors (engagement_id, tip_hash, evidence_count, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(engagement_id) DO UPDATE SET
           tip_hash = excluded.tip_hash,
           evidence_count = excluded.evidence_count,
           updated_at = excluded.updated_at`,
      )
      .run(engagementId, tipHash, count, nowIso());
  }

  /**
   * Advance the anchor after appending a receipt. When no anchor exists yet
   * (legacy engagement), bootstrap it from every row visible now so the whole
   * existing chain is covered. An already-stale anchor is only advanced by one,
   * never re-derived from the visible rows, so truncation stays detectable.
   */
  private advanceEvidenceAnchor(engagementId: string, tipHash: string, updatedAt: string): void {
    const anchor = this.getEvidenceAnchor(engagementId);
    if (anchor) {
      this.db
        .query(
          "UPDATE evidence_chain_anchors SET tip_hash = ?, evidence_count = evidence_count + 1, updated_at = ? WHERE engagement_id = ?",
        )
        .run(tipHash, updatedAt, engagementId);
      return;
    }
    const row = this.db
      .query("SELECT COUNT(*) AS total FROM evidence WHERE engagement_id = ?")
      .get(engagementId) as { total: number };
    this.db
      .query("INSERT INTO evidence_chain_anchors (engagement_id, tip_hash, evidence_count, updated_at) VALUES (?, ?, ?, ?)")
      .run(engagementId, tipHash, Number(row.total), updatedAt);
  }

  private setEvidenceVerifyCache(engagementId: string, entry: EvidenceVerifyCacheEntry): void {
    if (this.evidenceVerifyCache.has(engagementId)) {
      this.evidenceVerifyCache.delete(engagementId);
    } else if (this.evidenceVerifyCache.size >= 256) {
      const oldestKey = this.evidenceVerifyCache.keys().next().value;
      if (oldestKey !== undefined) this.evidenceVerifyCache.delete(oldestKey);
    }
    this.evidenceVerifyCache.set(engagementId, entry);
  }

  verifyEvidenceChain(
    engagementId: string,
    _options?: { verifyOnly?: boolean },
  ): { valid: boolean; count: number; brokenAtId?: string } {
    const anchor = this.getEvidenceAnchor(engagementId);
    const anchorTip = anchor?.tipHash ?? null;
    const anchorCount = anchor?.count ?? null;

    let dataVersion = 0;
    let inserts = 0;
    let mutations = 0;
    let cached: EvidenceVerifyCacheEntry | undefined;

    if (this.evidenceCacheEnabled) {
      dataVersion = Number(
        (this.db.query("PRAGMA data_version").get() as { data_version?: number } | null)?.data_version ?? 0,
      );
      const gen = this.db.query("SELECT inserts, mutations FROM _riftor_ev_gen WHERE id = 1").get() as {
        inserts?: number;
        mutations?: number;
      } | null;
      inserts = Number(gen?.inserts ?? 0);
      mutations = Number(gen?.mutations ?? 0);
      cached = this.evidenceVerifyCache.get(engagementId);

      if (
        cached &&
        cached.dataVersion === dataVersion &&
        cached.mutations === mutations &&
        cached.inserts === inserts &&
        cached.anchorTip === anchorTip &&
        cached.anchorCount === anchorCount
      ) {
        return {
          valid: cached.valid,
          count: cached.count,
          ...(cached.brokenAtId ? { brokenAtId: cached.brokenAtId } : {}),
        };
      }

      // Incremental verification for append-only additions on this connection.
      if (
        cached &&
        cached.dataVersion === dataVersion &&
        cached.mutations === mutations &&
        cached.prefixValid &&
        inserts > cached.inserts
      ) {
        let count = cached.count;
        let lastRowid = cached.lastRowid;
        let expectedPrev = cached.lastSha256;
        let lastId = cached.lastId;
        let firstBrokenId: string | undefined;

        const stmt = this.db.query(
          "SELECT rowid AS _rowid, * FROM evidence WHERE engagement_id = ? AND rowid > ? ORDER BY rowid ASC",
        );
        for (const rawRow of stmt.iterate(engagementId, cached.lastRowid) as Iterable<Record<string, unknown>>) {
          count += 1;
          lastRowid = Number(rawRow._rowid);
          const ev = this.mapEvidence(rawRow);
          lastId = ev.id;
          if (!firstBrokenId) {
            if (
              ev.prevHash !== expectedPrev ||
              (ev.hashVersion !== undefined && ev.hashVersion !== 1 && ev.hashVersion !== 2) ||
              computeEvidenceSha256(ev.prevHash, ev) !== ev.sha256
            ) {
              firstBrokenId = ev.id;
            }
          }
          expectedPrev = ev.sha256;
        }

        const prefixValid = !firstBrokenId;
        const anchorMismatch = Boolean(anchor && (anchor.tipHash !== expectedPrev || anchor.count !== count));
        const valid = prefixValid && !anchorMismatch;
        const brokenAtId = firstBrokenId ?? (anchorMismatch ? lastId : undefined);

        this.setEvidenceVerifyCache(engagementId, {
          dataVersion,
          inserts,
          mutations,
          anchorTip,
          anchorCount,
          count,
          lastRowid,
          lastSha256: expectedPrev,
          lastId,
          prefixValid,
          valid,
          brokenAtId,
        });

        return { valid, count, ...(brokenAtId ? { brokenAtId } : {}) };
      }
    }

    // Full streaming verification (never writes on read paths and avoids buffering
    // every raw request/response body in memory).
    let expectedPrev = "GENESIS";
    let count = 0;
    let lastRowid = 0;
    let lastId: string | undefined;
    let firstBrokenId: string | undefined;

    const stmt = this.db.query("SELECT rowid AS _rowid, * FROM evidence WHERE engagement_id = ? ORDER BY rowid ASC");
    for (const rawRow of stmt.iterate(engagementId) as Iterable<Record<string, unknown>>) {
      count += 1;
      lastRowid = Number(rawRow._rowid);
      const ev = this.mapEvidence(rawRow);
      lastId = ev.id;
      if (!firstBrokenId) {
        if (
          ev.prevHash !== expectedPrev ||
          (ev.hashVersion !== undefined && ev.hashVersion !== 1 && ev.hashVersion !== 2) ||
          computeEvidenceSha256(ev.prevHash, ev) !== ev.sha256
        ) {
          firstBrokenId = ev.id;
        }
      }
      expectedPrev = ev.sha256;
    }

    const prefixValid = !firstBrokenId;
    const anchorMismatch = Boolean(anchor && (anchor.tipHash !== expectedPrev || anchor.count !== count));
    const valid = prefixValid && !anchorMismatch;
    const brokenAtId = firstBrokenId ?? (anchorMismatch ? lastId : undefined);

    if (this.evidenceCacheEnabled) {
      this.setEvidenceVerifyCache(engagementId, {
        dataVersion,
        inserts,
        mutations,
        anchorTip,
        anchorCount,
        count,
        lastRowid,
        lastSha256: expectedPrev,
        lastId,
        prefixValid,
        valid,
        brokenAtId,
      });
    }

    return { valid, count, ...(brokenAtId ? { brokenAtId } : {}) };
  }

  private mapEvidence(r: Record<string, unknown>): Evidence {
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
    return rows.map((r) => this.mapMachine(r));
  }

  getMachine(id: string): Machine | null {
    const row = this.db.query("SELECT * FROM machines WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? this.mapMachine(row) : null;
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

  private mapMachine(r: Record<string, unknown>): Machine {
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
    return rows.map((r) => this.mapSession(r));
  }

  getSession(id: string): AgentSession | null {
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? this.mapSession(row) : null;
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
         WHERE status IN ('starting', 'working', 'blocked') AND machine_id NOT IN (${remoteMachineSubquery})`,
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
    return rows.map((r) => this.mapSessionMessage(r));
  }

  /** The newest messages, or the newest of those before the message with `seq` = `before`. */
  pageSessionMessages(sessionId: string, opts: Loose<{ limit: number; before?: number }>): SessionMessagePage {
    const rows = this.db
      .query("SELECT * FROM session_messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
      .all(sessionId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > opts.limit;
    const messages = rows.slice(0, opts.limit).reverse().map((r) => this.mapSessionMessage(r));
    return omitUndefined<SessionMessagePage>({ messages, nextBefore: hasMore ? messages[0]!.seq : undefined });
  }

  private mapSessionMessage(r: Record<string, unknown>): SessionMessage {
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
      events: page.map((r) => this.mapActivity(r)),
      ...(rows.length > limit && last ? { nextCursor: `${String(last.created_at)}|${Number(last._rowid)}` } : {}),
    };
  }

  private mapActivity(r: Record<string, unknown>): ActivityEvent {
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

  private mapSession(r: Record<string, unknown>): AgentSession {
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
    ].map((r) => this.mapApproval(r));
  }

  getApproval(id: string): ApprovalRequest | null {
    const row = this.db.query("SELECT * FROM approvals WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? this.mapApproval(row) : null;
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
        input.title,
        input.message,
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
    return row ? this.mapApproval(row) : null;
  }

  private mapApproval(r: Record<string, unknown>): ApprovalRequest {
    return omitUndefined<ApprovalRequest>({
      id: String(r.id),
      engagementId: String(r.engagement_id),
      sessionId: String(r.session_id),
      machineId: String(r.machine_id),
      kind: String(r.kind) as ApprovalKind,
      title: String(r.title),
      message: String(r.message),
      details: parseJson<Record<string, unknown>>(String(r.details_json), {}),
      options: r.options_json ? parseJson<string[]>(String(r.options_json), []) : undefined,
      rpcRequestId: r.rpc_request_id ? String(r.rpc_request_id) : undefined,
      status: String(r.status) as ApprovalStatus,
      decisionNote: r.decision_note ? String(r.decision_note) : undefined,
      responseValue: r.response_value_json ? parseJson<unknown>(String(r.response_value_json), undefined) : undefined,
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : undefined,
      resolvedBy: r.resolved_by ? String(r.resolved_by) : undefined,
    });
  }

  // ─── Scoped Access Tokens (Multi-User Tailscale Sharing) ───────────────────

  listAccessTokens(): AccessTokenRecord[] {
    const rows = this.db
      .query("SELECT * FROM access_tokens ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAccessToken(r));
  }

  createAccessToken(input: Loose<{
    label: string;
    role: AccessRole;
    engagementId?: string;
    expiresInHours?: number;
  }>): { record: AccessTokenRecord; rawToken: string } {
    const id = newId("tok");
    const rawToken = `rft_${randomBytes(24).toString("hex")}`;
    const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
    const tokenPrefix = rawToken.slice(0, 12);
    const createdAt = nowIso();
    if (input.expiresInHours !== undefined && (!Number.isFinite(input.expiresInHours) || input.expiresInHours <= 0)) {
      throw new Error("expiresInHours must be a positive number");
    }
    const expiresAt =
      input.expiresInHours
        ? new Date(Date.now() + input.expiresInHours * 3600_000).toISOString()
        : null;

    this.db
      .query(
        `INSERT INTO access_tokens (id, label, role, engagement_id, token_hash, token_prefix, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.label.trim() || "shared-user",
        input.role,
        input.engagementId ?? null,
        tokenHash,
        tokenPrefix,
        createdAt,
        expiresAt,
      );

    const row = this.db.query("SELECT * FROM access_tokens WHERE id = ?").get(id) as Record<string, unknown>;
    return { record: this.mapAccessToken(row), rawToken };
  }

  private maybeTouchToken(
    table: "access_tokens" | "node_tokens",
    id: string,
    currentLastUsedAt: unknown,
  ): void {
    const key = `${table}:${id}`;
    const now = Date.now();
    const lastTouched = this.lastTokenTouchAt.get(key);
    const dbTouchMs =
      typeof currentLastUsedAt === "string" && currentLastUsedAt ? Date.parse(currentLastUsedAt) : Number.NaN;
    const effectiveLastMs = lastTouched ?? (Number.isFinite(dbTouchMs) ? dbTouchMs : undefined);
    if (effectiveLastMs !== undefined && now - effectiveLastMs < 60_000) {
      return;
    }
    this.db.query(`UPDATE ${table} SET last_used_at = ? WHERE id = ?`).run(new Date(now).toISOString(), id);
    if (this.lastTokenTouchAt.has(key)) {
      this.lastTokenTouchAt.delete(key);
    } else if (this.lastTokenTouchAt.size >= 2048) {
      const oldestKey = this.lastTokenTouchAt.keys().next().value;
      if (oldestKey !== undefined) this.lastTokenTouchAt.delete(oldestKey);
    }
    this.lastTokenTouchAt.set(key, now);
  }

  verifyAccessToken(rawToken: string): AuthPrincipal | null {
    if (!rawToken || !rawToken.startsWith("rft_")) return null;
    const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
    const row = this.db
      .query("SELECT * FROM access_tokens WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | null;
    if (!row) return null;
    if (row.revoked_at) return null;
    const expiresAt = row.expires_at ? String(row.expires_at) : undefined;
    if (expiresAt && !(Date.parse(expiresAt) > Date.now())) return null;

    this.maybeTouchToken("access_tokens", String(row.id), row.last_used_at);

    return omitUndefined<AuthPrincipal>({
      isMaster: false,
      role: String(row.role) as AccessRole,
      label: String(row.label),
      engagementId: row.engagement_id ? String(row.engagement_id) : undefined,
      tokenId: String(row.id),
      expiresAt,
    });
  }

  isAccessTokenUnrevoked(id: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM access_tokens WHERE id = ? AND revoked_at IS NULL").get(id));
  }

  revokeAccessToken(id: string): boolean {
    const res = this.db
      .query("UPDATE access_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(nowIso(), id);
    return res.changes > 0;
  }

  private mapAccessToken(r: Record<string, unknown>): AccessTokenRecord {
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

  // ── Node Join Tokens ──

  listNodeTokens(): NodeJoinTokenRecord[] {
    const rows = this.db
      .query("SELECT * FROM node_tokens ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapNodeToken(r));
  }

  createNodeToken(input: Loose<{ label: string; expiresInHours?: number }>): {
    record: NodeJoinTokenRecord;
    rawToken: string;
  } {
    const id = newId("ntk");
    const rawToken = `rfn_${randomBytes(24).toString("hex")}`;
    const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
    const tokenPrefix = rawToken.slice(0, 12);
    const createdAt = nowIso();
    if (input.expiresInHours !== undefined && (!Number.isFinite(input.expiresInHours) || input.expiresInHours <= 0)) {
      throw new Error("expiresInHours must be a positive number");
    }
    const expiresAt =
      input.expiresInHours
        ? new Date(Date.now() + input.expiresInHours * 3600_000).toISOString()
        : null;

    this.db
      .query(
        `INSERT INTO node_tokens (id, label, token_hash, token_prefix, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.label.trim() || "remote-node", tokenHash, tokenPrefix, createdAt, expiresAt);

    const row = this.db.query("SELECT * FROM node_tokens WHERE id = ?").get(id) as Record<string, unknown>;
    return { record: this.mapNodeToken(row), rawToken };
  }

  verifyNodeToken(rawToken: string): Loose<{ tokenId: string; label: string; machineId?: string }> | null {
    if (!rawToken || !rawToken.startsWith("rfn_")) return null;
    const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
    const row = this.db
      .query("SELECT * FROM node_tokens WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | null;
    if (!row) return null;
    if (row.revoked_at) return null;
    if (row.expires_at && new Date(String(row.expires_at)).getTime() < Date.now()) {
      return null;
    }

    this.maybeTouchToken("node_tokens", String(row.id), row.last_used_at);
    return {
      tokenId: String(row.id),
      label: String(row.label),
      machineId: row.machine_id ? String(row.machine_id) : undefined,
    };
  }

  linkNodeTokenMachine(tokenId: string, machineId: string): void {
    this.db.query("UPDATE node_tokens SET machine_id = ?, last_used_at = ? WHERE id = ?").run(machineId, nowIso(), tokenId);
  }

  /** Machine id a node token is bound to, if any (authoritative DB value). */
  getNodeTokenMachineId(tokenId: string): string | undefined {
    const row = this.db.query("SELECT machine_id FROM node_tokens WHERE id = ?").get(tokenId) as
      | { machine_id: string | null }
      | null;
    return row?.machine_id || undefined;
  }

  /** True when a different, non-revoked node token is already bound to this machine. */
  isMachineBoundToOtherNodeToken(machineId: string, tokenId: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM node_tokens WHERE machine_id = ? AND id != ? AND revoked_at IS NULL LIMIT 1")
      .get(machineId, tokenId);
  }

  revokeNodeToken(id: string): boolean {
    const res = this.db
      .query("UPDATE node_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(nowIso(), id);
    return res.changes > 0;
  }

  private mapNodeToken(r: Record<string, unknown>): NodeJoinTokenRecord {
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
}
