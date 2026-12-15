import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { EvidenceSource, Loose } from "@riftor/contracts";
import { mapEvidence } from "./rows.ts";
import { nowIso } from "./util.ts";

/** Anchored tip of an engagement's evidence hash chain (issue #70). */
export interface EvidenceChainAnchor {
  engagementId: string;
  tipHash: string;
  count: number;
  updatedAt: string;
}

/** The last result for an engagement, and what it was based on. */
interface VerifiedChain {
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

/** Detects changed, removed and reordered receipts in the `evidence` table. */
export class EvidenceChain {
  private cacheEnabled = false;
  private readonly verified = new Map<string, VerifiedChain>();

  constructor(private readonly db: Database) {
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
      this.cacheEnabled = true;
    } catch {
      // Read-only connections (e.g. `riftor doctor`) cannot create temp tables.
      this.cacheEnabled = false;
    }
  }

  /**
   * Read the anchored tip for an engagement's evidence chain, if one exists.
   * Rows written before this table existed (or imported by older builds) have
   * no anchor until the first verification bootstraps one.
   */
  getAnchor(engagementId: string): EvidenceChainAnchor | null {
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
   * Write (or replace) the anchored tip. Used by verification bootstrap and by
   * archive import, which rebuilds the anchor from the imported receipts.
   */
  setAnchor(engagementId: string, tipHash: string, count: number): void {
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
  advanceAnchor(engagementId: string, tipHash: string, updatedAt: string): void {
    const anchor = this.getAnchor(engagementId);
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

  private remember(engagementId: string, entry: VerifiedChain): void {
    if (this.verified.has(engagementId)) {
      this.verified.delete(engagementId);
    } else if (this.verified.size >= 256) {
      const oldestKey = this.verified.keys().next().value;
      if (oldestKey !== undefined) this.verified.delete(oldestKey);
    }
    this.verified.set(engagementId, entry);
  }

  verify(
    engagementId: string,
  ): { valid: boolean; count: number; brokenAtId?: string } {
    const anchor = this.getAnchor(engagementId);
    const anchorTip = anchor?.tipHash ?? null;
    const anchorCount = anchor?.count ?? null;

    let dataVersion = 0;
    let inserts = 0;
    let mutations = 0;
    let cached: VerifiedChain | undefined;

    if (this.cacheEnabled) {
      dataVersion = Number(
        (this.db.query("PRAGMA data_version").get() as { data_version?: number } | null)?.data_version ?? 0,
      );
      const gen = this.db.query("SELECT inserts, mutations FROM _riftor_ev_gen WHERE id = 1").get() as {
        inserts?: number;
        mutations?: number;
      } | null;
      inserts = Number(gen?.inserts ?? 0);
      mutations = Number(gen?.mutations ?? 0);
      cached = this.verified.get(engagementId);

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
          const ev = mapEvidence(rawRow);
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

        this.remember(engagementId, {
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
      const ev = mapEvidence(rawRow);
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

    if (this.cacheEnabled) {
      this.remember(engagementId, {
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
}
