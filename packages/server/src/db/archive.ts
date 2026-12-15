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
import { omitUndefined } from "@riftor/contracts";
import { computeEvidenceSha256 } from "./evidenceChain.ts";
import { newId } from "./ids.ts";
import type { RiftorStores } from "./stores.ts";
import { parseJson, slugify, stringList } from "./util.ts";
import { scaffoldEngagementWorkdir } from "./workdir.ts";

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

/**
 * An id is safe to insert verbatim only if it can never act as a path segment
 * or shell fragment: alphanumerics, `-` and `_`, starting alphanumeric. This
 * rejects `/`, `\`, `.` (so `../` and absolute paths are impossible), spaces
 * and shell metacharacters, while keeping historical ids such as `ev_v1row`.
 */
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isSafeId(id: unknown): id is string {
  return typeof id === "string" && SAFE_ID_RE.test(id);
}

type RecordTable = "assets" | "exploration_nodes" | "findings" | "sessions" | "evidence";

/** The imported id of every record of one kind in the archive. */
interface IdMap {
  table: RecordTable;
  ids: ReadonlyMap<string, string>;
}

/**
 * Map every archived id in a collection to its imported id (itself, or a
 * fresh id when remapping). Duplicate or non-string ids make the archive
 * malformed and are rejected.
 */
function buildIdMap<T extends { id: string }>(
  table: RecordTable,
  items: readonly T[],
  prefix: string,
  remapped: boolean,
  label: string,
): IdMap {
  const map = new Map<string, string>();
  for (const item of items) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(`Invalid archive: ${label} id must be a non-empty string`);
    }
    if (map.has(id)) {
      throw new Error(`Invalid archive: duplicate ${label} id "${id}"`);
    }
    map.set(id, remapped ? newId(prefix) : id);
  }
  return { table, ids: map };
}

export function exportEngagementArchive(stores: RiftorStores, engagementId: string): EngagementArchive {
  // One deferred read transaction on this connection: every collection below
  // is read from the same snapshot, so concurrent writers cannot produce a
  // torn archive (e.g. a finding referencing evidence that is not exported).
  stores.db.exec("BEGIN");
  try {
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
    const orchestrationEvents: OrchestrationEvent[] = orchRows.map((r) => omitUndefined<OrchestrationEvent>({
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
      ...(r.target_kind ? { targetKind: String(r.target_kind) as NonNullable<ActivityEvent["targetKind"]> } : {}),
      summary: String(r.summary),
      ...(r.detail_json ? { detail: parseJson<Record<string, unknown>>(String(r.detail_json), {}) } : {}),
      createdAt: String(r.created_at),
    }));

    // chainValid describes the exported evidence set itself (plus its stored
    // anchor, read from the same snapshot), not whatever the DB holds by the
    // time a separate verification query runs.
    const chainCheck = verifyArchiveEvidenceChain(evidence);
    let chainValid = chainCheck.valid;
    if (chainValid) {
      const anchor = stores.getEvidenceAnchor(engagementId);
      const tip = evidence.length > 0 ? evidence[evidence.length - 1]!.sha256 : "GENESIS";
      if (anchor && (anchor.tipHash !== tip || anchor.count !== evidence.length)) {
        chainValid = false;
      }
    }

    const archive: EngagementArchive = {
      format: "riftor.engagement.archive",
      version: 1,
      exportedAt: new Date().toISOString(),
      chainValid,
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
    stores.db.exec("COMMIT");
    return archive;
  } catch (err) {
    try {
      stores.db.exec("ROLLBACK");
    } catch {
      // No active transaction (e.g. COMMIT already succeeded); keep the cause.
    }
    throw err;
  }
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
  if (!eng || typeof eng !== "object" || Array.isArray(eng)) {
    throw new Error("Invalid archive: missing engagement metadata");
  }
  if (typeof eng.id !== "string" || eng.id.length === 0) {
    throw new Error("Invalid archive: engagement id must be a non-empty string");
  }
  if (typeof eng.name !== "string" || eng.name.trim().length === 0) {
    throw new Error("Invalid archive: engagement name must be a non-empty string");
  }
  if (eng.slug !== undefined && typeof eng.slug !== "string") {
    throw new Error("Invalid archive: engagement slug must be a string");
  }
  const scope = eng.scope as Partial<Engagement["scope"]> | undefined;
  if (!scope || typeof scope !== "object" || typeof scope.target !== "string" || scope.target.length === 0) {
    throw new Error("Invalid archive: missing engagement scope target");
  }
  for (const key of ["inScope", "outOfScope"] as const) {
    const value = scope[key];
    if (value !== undefined && (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))) {
      throw new Error(`Invalid archive: engagement scope ${key} must be an array of strings`);
    }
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

  let targetEngId = "";
  let remapped = false;
  let chainValid = false;

  // BEGIN IMMEDIATE takes the write lock up front, so the existence and slug
  // checks below cannot race another writer, and every check — including
  // evidence-chain verification — runs inside the transaction. Any failure
  // rolls the whole import back instead of leaving a partial engagement.
  stores.db.exec("BEGIN IMMEDIATE");
  try {
    const sourceChain = verifyArchiveEvidenceChain(archive.evidence);
    if (!sourceChain.valid) {
      throw new Error(`Archive evidence chain verification failed at ${sourceChain.brokenAtId ?? "unknown"}`);
    }

    const existing = stores.getEngagement(archive.engagement.id);
    // Force a full remap when the engagement already exists locally or when
    // any archived id is unsafe to insert verbatim (path traversal via a
    // crafted `../` id that later becomes a filesystem path segment).
    const unsafeId =
      !isSafeId(archive.engagement.id) ||
      [
        archive.assets,
        archive.exploration,
        archive.findings,
        archive.evidence,
        archive.sessions,
        archive.sessionMessages,
        archive.methodology,
        archive.notes,
        archive.orchestrationEvents,
        archive.activityEvents,
      ].some((items) => items.some((item) => !isSafeId((item as { id?: unknown } | null)?.id)));
    // Deleting a session or finding leaves references to it behind, and agents can name
    // records that never existed. Such a reference is kept, so that the import still shows
    // where a finding came from, but only if it can't point into another engagement here.
    const canKeep = (table: RecordTable, id: string) =>
      isSafeId(id) && !stores.db.query(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
    // Receipts are hashed with their references, so only a copy with new hashes can drop one.
    const dropsEvidenceReference = ([
      ["findings", archive.findings, "findingId"],
      ["assets", archive.assets, "assetId"],
      ["sessions", archive.sessions, "createdBySessionId"],
    ] as const).some(([table, records, field]) => {
      const archived = new Set<string>(records.map((record) => record?.id));
      return archive.evidence.some(({ [field]: id }) => id != null && !archived.has(id) && !canKeep(table, id));
    });
    remapped = Boolean(existing) || unsafeId || dropsEvidenceReference;

    targetEngId = remapped ? newId("eng") : archive.engagement.id;
    const baseSlug = slugify(archive.engagement.slug || archive.engagement.name);
    let slug = baseSlug;
    let suffix = 2;
    while (stores.db.query("SELECT 1 FROM engagements WHERE slug = ?").get(slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }
    // The archived engagement workdir is never trusted; the imported
    // engagement always lives under the local data dir.
    const workdir = join(stores.defaultWorkdirRoot, "engagements", slug);

    const assetMap = buildIdMap("assets", archive.assets, "ast", remapped, "asset");
    const expMap = buildIdMap("exploration_nodes", archive.exploration, "exp", remapped, "exploration node");
    const findingMap = buildIdMap("findings", archive.findings, "fnd", remapped, "finding");
    const sessionMap = buildIdMap("sessions", archive.sessions, "ses", remapped, "session");
    const evidenceMap = buildIdMap("evidence", archive.evidence, "ev", remapped, "evidence");

    /** The imported id for a reference, or undefined if there is none or it had to be dropped. */
    const mapId = ({ table, ids }: IdMap, id?: string): string | undefined => {
      if (id === undefined || id === null) return undefined;
      return ids.get(id) ?? (canKeep(table, id) ? id : undefined);
    };
    const mapIds = (map: IdMap, value: unknown): string[] =>
      stringList(value).map((id) => mapId(map, id)).filter((id) => id !== undefined);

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
      const targetSessionId = sessionMap.ids.get(s.id)!;
      insertSession.run(
        targetSessionId,
        targetEngId,
        s.machineId,
        s.provider,
        s.role,
        s.title,
        s.model ?? null,
        s.thinkingLevel ?? null,
        // Never trust archived paths: clamp the spawn workdir to the
        // imported engagement's workdir and recompute the session dir
        // under the local data dir from the (safe) session id.
        workdir,
        join(stores.defaultWorkdirRoot, "sessions", targetSessionId),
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
      const sessionId = sessionMap.ids.get(m.sessionId);
      if (!sessionId) throw new Error(`Invalid archive: message of unknown session "${m.sessionId}"`);
      insertMsg.run(
        remapped ? newId("msg") : m.id,
        sessionId,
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
        assetMap.ids.get(a.id)!,
        targetEngId,
        a.kind,
        a.value,
        a.normalizedValue,
        mapId(assetMap, a.parentAssetId) ?? null,
        a.coverageStatus,
        JSON.stringify(stringList(a.tags)),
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
        expMap.ids.get(e.id)!,
        targetEngId,
        e.kind,
        e.title,
        e.detail ?? "",
        e.status,
        mapId(expMap, e.parentId) ?? null,
        mapId(sessionMap, e.assignedSessionId) ?? null,
        JSON.stringify(mapIds(assetMap, e.anchorAssetIds)),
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
        findingMap.ids.get(f.id)!,
        targetEngId,
        f.number,
        f.title,
        f.severity,
        f.confidence,
        f.status,
        f.description ?? "",
        f.endpoint ?? null,
        JSON.stringify(stringList(f.steps)),
        f.impact ?? "",
        f.remediation ?? null,
        f.cvss ?? null,
        f.cwe ?? null,
        JSON.stringify(stringList(f.references)),
        JSON.stringify(stringList(f.tags)),
        JSON.stringify(mapIds(assetMap, f.assetIds)),
        JSON.stringify(mapIds(evidenceMap, f.evidenceIds)),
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
      const nextId = evidenceMap.ids.get(ev.id)!;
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
      const fromSessionId = mapId(sessionMap, o.fromSessionId);
      if (!fromSessionId) continue; // An event says nothing without its source.
      insertOrch.run(
        remapped ? newId("oev") : o.id,
        targetEngId,
        o.kind,
        fromSessionId,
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
      let nextTargetKind = act.targetKind;
      if (act.targetId) {
        if (act.targetKind === "engagement") nextTargetId = targetEngId;
        else if (act.targetKind === "finding") nextTargetId = mapId(findingMap, act.targetId);
        else if (act.targetKind === "session") nextTargetId = mapId(sessionMap, act.targetId);
        else if (act.targetKind === "evidence") nextTargetId = mapId(evidenceMap, act.targetId);
        else if (act.targetKind === "approval") {
          // Approvals are not part of the archive format, so the target
          // cannot be remapped or verified; drop it rather than keep a
          // dangling cross-instance reference.
          nextTargetId = undefined;
        } else {
          throw new Error(`Invalid archive: unknown activity target reference "${act.targetId}"`);
        }
        if (!nextTargetId) nextTargetKind = undefined;
      }
      insertAct.run(
        remapped ? newId("act") : act.id,
        targetEngId,
        act.type,
        act.actor,
        act.actorKind,
        mapId(sessionMap, act.sessionId) ?? null,
        act.machineId ?? null,
        nextTargetId ?? null,
        nextTargetKind ?? null,
        act.summary,
        act.detail ? JSON.stringify(act.detail) : null,
        act.createdAt,
      );
    }

    // Verify the imported chain (against its rebuilt anchor) while still
    // inside the transaction: a broken import rolls back instead of being
    // committed and merely reported as invalid afterwards.
    const verifyInside = stores.verifyEvidenceChain(targetEngId);
    if (!verifyInside.valid) {
      throw new Error(
        `Archive evidence chain verification failed after import at ${verifyInside.brokenAtId ?? "unknown"}`,
      );
    }
    chainValid = true;

    stores.db.exec("COMMIT");
  } catch (err) {
    try {
      stores.db.exec("ROLLBACK");
    } catch {
      // No active transaction (e.g. COMMIT already succeeded); keep the cause.
    }
    throw err;
  }

  const engagement = stores.getEngagement(targetEngId)!;
  void scaffoldEngagementWorkdir(engagement.workdir, engagement.scope);

  return {
    engagement,
    remapped,
    chainValid,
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
