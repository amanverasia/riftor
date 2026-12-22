import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  type AccessRole,
  type AccessTokenRecord,
  type AuthPrincipal,
  type Loose,
  type NodeJoinTokenRecord,
  omitUndefined,
} from "@riftor/contracts";
import { newId } from "./ids.ts";
import { mapAccessToken, mapNodeToken } from "./rows.ts";
import { nowIso } from "./util.ts";

function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/**
 * Access tokens for people, join tokens for nodes and the tokens of agents on nodes. Only a
 * hash of each token is stored, so the token itself is available once, when it's created.
 */
export class TokenStore {
  private readonly lastTokenTouchAt = new Map<string, number>();

  constructor(private readonly db: Database) {}

  listAccessTokens(): AccessTokenRecord[] {
    const rows = this.db
      .query("SELECT * FROM access_tokens ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => mapAccessToken(r));
  }

  createAccessToken(input: Loose<{
    label: string;
    role: AccessRole;
    engagementId?: string;
    expiresInHours?: number;
  }>): { record: AccessTokenRecord; rawToken: string } {
    const id = newId("tok");
    const rawToken = `rft_${randomBytes(24).toString("hex")}`;
    const tokenHash = hashToken(rawToken);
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
    return { record: mapAccessToken(row), rawToken };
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
    const tokenHash = hashToken(rawToken);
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

  listNodeTokens(): NodeJoinTokenRecord[] {
    const rows = this.db
      .query("SELECT * FROM node_tokens ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => mapNodeToken(r));
  }

  createNodeToken(input: Loose<{ label: string; expiresInHours?: number }>): {
    record: NodeJoinTokenRecord;
    rawToken: string;
  } {
    const id = newId("ntk");
    const rawToken = `rfn_${randomBytes(24).toString("hex")}`;
    const tokenHash = hashToken(rawToken);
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
    return { record: mapNodeToken(row), rawToken };
  }

  verifyNodeToken(
    rawToken: string,
  ): Loose<{ tokenId: string; label: string; machineId?: string; expiresAt?: string }> | null {
    if (!rawToken || !rawToken.startsWith("rfn_")) return null;
    const tokenHash = hashToken(rawToken);
    const row = this.db
      .query("SELECT * FROM node_tokens WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | null;
    if (!row) return null;
    if (row.revoked_at) return null;
    const expiresAt = row.expires_at ? String(row.expires_at) : undefined;
    if (expiresAt && !(Date.parse(expiresAt) > Date.now())) return null;

    this.maybeTouchToken("node_tokens", String(row.id), row.last_used_at);
    return omitUndefined<{ tokenId: string; label: string; machineId?: string; expiresAt?: string }>({
      tokenId: String(row.id),
      label: String(row.label),
      machineId: row.machine_id ? String(row.machine_id) : undefined,
      expiresAt,
    });
  }

  /**
   * Whether a node token may still join or stay connected. Checked again at
   * `node.hello` and on socket open, because revocation or expiry can land
   * between the WebSocket upgrade and the hello. A missing token counts as
   * revoked: it must not join either way.
   */
  checkNodeToken(id: string, now = Date.now()): "ok" | "revoked" | "expired" {
    const row = this.db.query("SELECT revoked_at, expires_at FROM node_tokens WHERE id = ?").get(id) as {
      revoked_at: string | null;
      expires_at: string | null;
    } | null;
    if (!row || row.revoked_at) return "revoked";
    if (row.expires_at && !(Date.parse(row.expires_at) > now)) return "expired";
    return "ok";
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

  /** Revokes the tokens of the node that joined as this machine. */
  revokeMachineTokens(machineId: string): void {
    this.db
      .query("UPDATE node_tokens SET revoked_at = ? WHERE machine_id = ? AND revoked_at IS NULL")
      .run(nowIso(), machineId);
  }

  /** Remembers the token of an agent on a remote node, which can outlive the control plane. */
  saveSessionToken(sessionId: string, rawToken: string): void {
    this.db
      .query("INSERT OR REPLACE INTO session_tokens (session_id, token_hash) VALUES (?, ?)")
      .run(sessionId, hashToken(rawToken));
  }

  /** The session that a saved token belongs to. */
  findTokenSession(rawToken: string): string | null {
    const row = this.db.query("SELECT session_id FROM session_tokens WHERE token_hash = ?").get(hashToken(rawToken));
    return (row as { session_id: string } | null)?.session_id ?? null;
  }

  deleteSessionToken(sessionId: string): void {
    this.db.query("DELETE FROM session_tokens WHERE session_id = ?").run(sessionId);
  }
}
