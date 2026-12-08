import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  ActivityEvent,
  ActivityType,
  AgentSession,
  Asset,
  Engagement,
  EngagementNote,
  Evidence,
  ExplorationNode,
  Finding,
  MethodologyItem,
  OrchestrationEvent,
  OrchestrationEventKind,
  SessionMessage,
} from "@riftor/contracts";
import { computeEvidenceSha256, scaffoldEngagementWorkdir, type RiftorStores } from "./stores.ts";

export interface EngagementArchive {
  format: "riftor.engagement.archive";
  version: 1;
  exportedAt: string;
  chainValid: boolean;
  engagement: Engagement;
  assets: Asset[];
  exploration: ExplorationNode[];
  findings: Finding[];
  evidence: Evidence[];
  methodology: MethodologyItem[];
  notes: EngagementNote[];
  sessions: AgentSession[];
  sessionMessages: SessionMessage[];
  orchestrationEvents: OrchestrationEvent[];
  activityEvents: ActivityEvent[];
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "engagement"
  );
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function verifyArchiveEvidenceChain(evidence: readonly Evidence[]): {
  valid: boolean;
  count: number;
  brokenAtId?: string;
} {
  let expectedPrev = "GENESIS";
  for (const ev of evidence) {
    if (
      !ev ||
      typeof ev.id !== "string" ||
      ev.prevHash !== expectedPrev ||
      (ev.hashVersion !== undefined && ev.hashVersion !== 1 && ev.hashVersion !== 2)
    ) {
      return { valid: false, count: evidence.length, brokenAtId: ev?.id };
    }
    const recomputed = computeEvidenceSha256(ev.prevHash, ev);
    if (recomputed !== ev.sha256) {
      return { valid: false, count: evidence.length, brokenAtId: ev.id };
    }
    expectedPrev = ev.sha256;
  }
  return { valid: true, count: evidence.length };
}

export function exportEngagementArchive(stores: RiftorStores, engagementId: string): EngagementArchive {
  const engagement = stores.getEngagement(engagementId);
  if (!engagement) {
    throw new Error(`Engagement not found: ${engagementId}`);
  }

  const assets = stores.listAssets(engagementId);
  const exploration = stores.listExploration(engagementId);
  const findings = stores.listFindings(engagementId);
  const evidence = stores.listEvidence(engagementId);
  const methodology = stores.listMethodology(engagementId);
  const notes = stores.listNotes(engagementId);
  const sessions = [...stores.listSessions(engagementId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const sessionMessages = sessions.flatMap((s) => stores.listSessionMessages(s.id));

  const orchRows = stores.db
    .query("SELECT * FROM orchestration_events WHERE engagement_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(engagementId) as Array<Record<string, unknown>>;
  const orchestrationEvents: OrchestrationEvent[] = orchRows.map((r) => ({
    id: String(r.id),
    engagementId: String(r.engagement_id),
    kind: String(r.kind) as OrchestrationEventKind,
    fromSessionId: String(r.from_session_id),
    toSessionId: r.to_session_id ? String(r.to_session_id) : undefined,
    label: String(r.label),
    detail: r.detail ? String(r.detail) : undefined,
    createdAt: String(r.created_at),
  }));

  const actRows = stores.db
    .query("SELECT * FROM activity_events WHERE engagement_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(engagementId) as Array<Record<string, unknown>>;
  const activityEvents: ActivityEvent[] = actRows.map((r) => ({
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
  }));

  const chainCheck = stores.verifyEvidenceChain(engagementId);

  return {
    format: "riftor.engagement.archive",
    version: 1,
    exportedAt: new Date().toISOString(),
    chainValid: chainCheck.valid,
    engagement,
    assets,
    exploration,
    findings,
    evidence,
    methodology,
    notes,
    sessions,
    sessionMessages,
    orchestrationEvents,
    activityEvents,
  };
}

function assertValidArchive(raw: unknown): EngagementArchive {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid archive: expected JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "riftor.engagement.archive" || obj.version !== 1) {
    throw new Error("Invalid archive: unsupported format or version");
  }
  const eng = obj.engagement as Partial<Engagement> | undefined;
  if (!eng || typeof eng !== "object" || typeof eng.id !== "string" || !eng.name || !eng.scope?.target) {
    throw new Error("Invalid archive: missing engagement metadata");
  }
  const arrayFields = [
    "assets",
    "exploration",
    "findings",
    "evidence",
    "methodology",
    "notes",
    "sessions",
    "sessionMessages",
    "orchestrationEvents",
    "activityEvents",
  ] as const;
  for (const field of arrayFields) {
    if (!Array.isArray(obj[field])) {
      throw new Error(`Invalid archive: "${field}" must be an array`);
    }
  }
  return raw as EngagementArchive;
}

export function importEngagementArchive(
  stores: RiftorStores,
  raw: unknown,
): {
  engagement: Engagement;
  remapped: boolean;
  chainValid: boolean;
  importedCounts: Record<string, number>;
} {
  const archive = assertValidArchive(raw);
  const sourceChain = verifyArchiveEvidenceChain(archive.evidence);
  if (!sourceChain.valid) {
    throw new Error(`Archive evidence chain verification failed at ${sourceChain.brokenAtId ?? "unknown"}`);
  }

  const existing = stores.getEngagement(archive.engagement.id);
  const remapped = Boolean(existing);

  const targetEngId = remapped ? newId("eng") : archive.engagement.id;
  const baseSlug = slugify(archive.engagement.slug || archive.engagement.name);
  let slug = baseSlug;
  let suffix = 2;
  while (stores.db.query("SELECT 1 FROM engagements WHERE slug = ?").get(slug)) {
    slug = `${baseSlug}-${suffix++}`;
  }
  const workdir = join(stores.defaultWorkdirRoot, "engagements", slug);

  const assetMap = new Map<string, string>();
  const expMap = new Map<string, string>();
  const findingMap = new Map<string, string>();
  const sessionMap = new Map<string, string>();
  const evidenceMap = new Map<string, string>();

  if (remapped) {
    for (const a of archive.assets) assetMap.set(a.id, newId("ast"));
    for (const e of archive.exploration) expMap.set(e.id, newId("exp"));
    for (const f of archive.findings) findingMap.set(f.id, newId("fnd"));
    for (const s of archive.sessions) sessionMap.set(s.id, newId("ses"));
    for (const ev of archive.evidence) evidenceMap.set(ev.id, newId("ev"));
  }

  const mapId = (map: Map<string, string>, id?: string) => (id ? (remapped ? map.get(id) ?? id : id) : undefined);

  stores.db.exec("BEGIN");
  try {
    stores.db
      .query(
        `INSERT INTO engagements (id, name, slug, workdir, scope_json, noise_profile, budget_usd, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        targetEngId,
        archive.engagement.name,
        slug,
        workdir,
        JSON.stringify(archive.engagement.scope),
        archive.engagement.noiseProfile ?? "balanced",
        archive.engagement.budgetUsd ?? null,
        archive.engagement.status ?? "active",
        archive.engagement.createdAt,
        archive.engagement.updatedAt,
      );

    const insertSession = stores.db.query(
      `INSERT INTO sessions (id, engagement_id, machine_id, provider, role, title, model, thinking_level, workdir, session_dir, status, status_detail, error_category, connection_warning, summary, last_activity, settled_at, archived_at, parent_session_id, intent_node_id, cost_usd, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of archive.sessions) {
      insertSession.run(
        mapId(sessionMap, s.id)!,
        targetEngId,
        s.machineId,
        s.provider,
        s.role,
        s.title,
        s.model ?? null,
        s.thinkingLevel ?? null,
        s.workdir,
        s.sessionDir ?? null,
        s.status,
        s.statusDetail ?? null,
        s.errorCategory ?? null,
        s.connectionWarning ?? null,
        s.summary ?? null,
        s.lastActivity ?? null,
        s.settledAt ?? null,
        s.archivedAt ?? null,
        mapId(sessionMap, s.parentSessionId) ?? null,
        mapId(expMap, s.intentNodeId) ?? null,
        s.costUsd ?? 0,
        s.createdAt,
        s.updatedAt,
      );
    }

    const insertMsg = stores.db.query(
      `INSERT INTO session_messages (id, session_id, seq, role, kind, content, tool_name, tool_call_id, tool_input_json, is_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const m of archive.sessionMessages) {
      insertMsg.run(
        remapped ? newId("msg") : m.id,
        mapId(sessionMap, m.sessionId)!,
        m.seq,
        m.role,
        m.kind,
        m.content,
        m.toolName ?? null,
        m.toolCallId ?? null,
        m.toolInput ? JSON.stringify(m.toolInput) : null,
        m.isError ? 1 : 0,
        m.createdAt,
      );
    }

    const insertAsset = stores.db.query(
      `INSERT INTO assets (id, engagement_id, kind, value, normalized_value, parent_asset_id, coverage_status, tags_json, metadata_json, discovered_by_session_id, machine_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const a of archive.assets) {
      insertAsset.run(
        mapId(assetMap, a.id)!,
        targetEngId,
        a.kind,
        a.value,
        a.normalizedValue,
        mapId(assetMap, a.parentAssetId) ?? null,
        a.coverageStatus,
        JSON.stringify(a.tags ?? []),
        JSON.stringify(a.metadata ?? {}),
        mapId(sessionMap, a.discoveredBySessionId) ?? null,
        a.machineId ?? null,
        a.createdAt,
        a.updatedAt,
      );
    }

    const insertExp = stores.db.query(
      `INSERT INTO exploration_nodes (id, engagement_id, kind, title, detail, status, parent_id, assigned_session_id, anchor_asset_ids_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of archive.exploration) {
      insertExp.run(
        mapId(expMap, e.id)!,
        targetEngId,
        e.kind,
        e.title,
        e.detail ?? "",
        e.status,
        mapId(expMap, e.parentId) ?? null,
        mapId(sessionMap, e.assignedSessionId) ?? null,
        JSON.stringify((e.anchorAssetIds ?? []).map((id) => mapId(assetMap, id)!)),
        e.createdAt,
        e.updatedAt,
      );
    }

    const insertFinding = stores.db.query(
      `INSERT INTO findings (id, engagement_id, number, title, severity, confidence, status, description, endpoint, steps_json, impact, remediation, cvss, cwe, references_json, tags_json, asset_ids_json, evidence_ids_json, review_state, review_rationale, reviewed_by, reviewed_at, created_by_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const f of archive.findings) {
      insertFinding.run(
        mapId(findingMap, f.id)!,
        targetEngId,
        f.number,
        f.title,
        f.severity,
        f.confidence,
        f.status,
        f.description ?? "",
        f.endpoint ?? null,
        JSON.stringify(f.steps ?? []),
        f.impact ?? "",
        f.remediation ?? null,
        f.cvss ?? null,
        f.cwe ?? null,
        JSON.stringify(f.references ?? []),
        JSON.stringify(f.tags ?? []),
        JSON.stringify((f.assetIds ?? []).map((id) => mapId(assetMap, id)!)),
        JSON.stringify((f.evidenceIds ?? []).map((id) => mapId(evidenceMap, id)!)),
        f.reviewState ?? "needs_review",
        f.reviewRationale ?? null,
        f.reviewedBy ?? null,
        f.reviewedAt ?? null,
        mapId(sessionMap, f.createdBySessionId) ?? null,
        f.createdAt,
        f.updatedAt,
      );
    }

    const insertEvidence = stores.db.query(
      `INSERT INTO evidence (id, engagement_id, finding_id, asset_id, kind, title, filename, file_path, caido_request_id, raw_request, raw_response, curl_command, sha256, prev_hash, created_at, created_by_session_id, machine_id, source, hash_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let prevHash = "GENESIS";
    for (const ev of archive.evidence) {
      const nextId = mapId(evidenceMap, ev.id)!;
      const nextFindingId = mapId(findingMap, ev.findingId);
      const nextAssetId = mapId(assetMap, ev.assetId);
      const nextSessionId = mapId(sessionMap, ev.createdBySessionId);
      const hashVersion = remapped ? (2 as const) : ev.hashVersion;
      const sha256 = remapped
        ? computeEvidenceSha256(prevHash, {
            id: nextId,
            engagementId: targetEngId,
            findingId: nextFindingId,
            assetId: nextAssetId,
            kind: ev.kind,
            title: ev.title,
            filename: ev.filename,
            filePath: ev.filePath,
            caidoRequestId: ev.caidoRequestId,
            rawRequest: ev.rawRequest,
            rawResponse: ev.rawResponse,
            curlCommand: ev.curlCommand,
            createdBySessionId: nextSessionId,
            machineId: ev.machineId,
            source: ev.source,
            hashVersion: 2,
            createdAt: ev.createdAt,
          })
        : ev.sha256;
      const rowPrevHash = remapped ? prevHash : ev.prevHash;

      insertEvidence.run(
        nextId,
        targetEngId,
        nextFindingId ?? null,
        nextAssetId ?? null,
        ev.kind,
        ev.title,
        ev.filename ?? null,
        ev.filePath ?? null,
        ev.caidoRequestId ?? null,
        ev.rawRequest ?? null,
        ev.rawResponse ?? null,
        ev.curlCommand ?? null,
        sha256,
        rowPrevHash,
        ev.createdAt,
        nextSessionId ?? null,
        ev.machineId ?? null,
        ev.source ?? null,
        hashVersion ?? null,
      );
      prevHash = sha256;
    }

    // Rebuild the external chain anchor for the imported engagement (issue #70).
    // Archives carry the receipts, not the anchor, so anchor the final tip and
    // row count here, inside the import transaction. Remapped imports re-hashed
    // every receipt as v2 above, so `prevHash` is the rebuilt tip either way.
    stores.setEvidenceAnchor(targetEngId, prevHash, archive.evidence.length);

    const insertMeth = stores.db.query(
      `INSERT INTO methodology_items (id, engagement_id, category, name, checked, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const m of archive.methodology) {
      insertMeth.run(
        remapped ? newId("meth") : m.id,
        targetEngId,
        m.category,
        m.name,
        m.checked ? 1 : 0,
        m.notes ?? "",
        m.updatedAt,
      );
    }

    const insertNote = stores.db.query(
      `INSERT INTO notes (id, engagement_id, text, author, created_at) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const n of archive.notes) {
      insertNote.run(
        remapped ? newId("note") : n.id,
        targetEngId,
        n.text,
        n.author,
        n.createdAt,
      );
    }

    const insertOrch = stores.db.query(
      `INSERT INTO orchestration_events (id, engagement_id, kind, from_session_id, to_session_id, label, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const o of archive.orchestrationEvents) {
      insertOrch.run(
        remapped ? newId("oev") : o.id,
        targetEngId,
        o.kind,
        mapId(sessionMap, o.fromSessionId)!,
        mapId(sessionMap, o.toSessionId) ?? null,
        o.label,
        o.detail ?? null,
        o.createdAt,
      );
    }

    const insertAct = stores.db.query(
      `INSERT INTO activity_events (id, engagement_id, type, actor, actor_kind, session_id, machine_id, target_id, target_kind, summary, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const act of archive.activityEvents) {
      let nextTargetId = act.targetId;
      if (remapped && act.targetId) {
        if (act.targetKind === "engagement") nextTargetId = targetEngId;
        else if (act.targetKind === "finding") nextTargetId = findingMap.get(act.targetId) ?? act.targetId;
        else if (act.targetKind === "session") nextTargetId = sessionMap.get(act.targetId) ?? act.targetId;
        else if (act.targetKind === "evidence") nextTargetId = evidenceMap.get(act.targetId) ?? act.targetId;
      }
      insertAct.run(
        remapped ? `act_${randomUUID().replace(/-/g, "").slice(0, 12)}` : act.id,
        targetEngId,
        act.type,
        act.actor,
        act.actorKind,
        mapId(sessionMap, act.sessionId) ?? null,
        act.machineId ?? null,
        nextTargetId ?? null,
        act.targetKind ?? null,
        act.summary,
        act.detail ? JSON.stringify(act.detail) : null,
        act.createdAt,
      );
    }

    stores.db.exec("COMMIT");
  } catch (err) {
    stores.db.exec("ROLLBACK");
    throw err;
  }

  const engagement = stores.getEngagement(targetEngId)!;
  const verifyAfter = stores.verifyEvidenceChain(targetEngId);
  void scaffoldEngagementWorkdir(workdir, engagement.scope);

  return {
    engagement,
    remapped,
    chainValid: verifyAfter.valid,
    importedCounts: {
      assets: archive.assets.length,
      exploration: archive.exploration.length,
      findings: archive.findings.length,
      evidence: archive.evidence.length,
      methodology: archive.methodology.length,
      notes: archive.notes.length,
      sessions: archive.sessions.length,
      sessionMessages: archive.sessionMessages.length,
      orchestrationEvents: archive.orchestrationEvents.length,
      activityEvents: archive.activityEvents.length,
    },
  };
}
