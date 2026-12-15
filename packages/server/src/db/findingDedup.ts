import { severityRank, type Finding, omitUndefined } from "@riftor/contracts";
import type { RiftorStores } from "./stores.ts";

export interface DuplicateCandidate {
  findingId: string;
  findingNumber: number;
  title: string;
  severity: Finding["severity"];
  endpoint?: string;
  cwe?: string;
  score: number;
  reasons: string[];
}

export interface DuplicateGroup {
  canonicalId: string;
  canonicalNumber: number;
  canonicalTitle: string;
  canonicalSeverity: Finding["severity"];
  canonicalEndpoint?: string;
  canonicalCwe?: string;
  candidates: DuplicateCandidate[];
}

export class FindingMergeError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404,
  ) {
    super(message);
    this.name = "FindingMergeError";
  }
}

const HTTP_METHOD_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/i;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID_SEGMENT_RE = /^[0-9a-f]{16,}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;
const CWE_RE = /^(?:cwe[-_\s:]*)?(\d+)\b/i;

const TITLE_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "in",
  "on",
  "at",
  "to",
  "of",
  "for",
  "via",
  "with",
  "by",
  "from",
  "and",
  "or",
  "is",
  "are",
  "be",
  "endpoint",
  "api",
  "vulnerability",
  "issue",
  "finding",
  "bug",
  "possible",
  "potential",
]);

function normalizePathname(rawPath: string): string {
  const withoutQuery = (rawPath.split(/[?#]/, 1)[0] ?? "").trim().toLowerCase();
  const collapsed = withoutQuery.replace(/\/+/g, "/");
  const stripped = collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  if (!stripped || stripped === "/") return "/";
  const segments = stripped.split("/").map((seg) => {
    if (!seg) return seg;
    if (NUMERIC_SEGMENT_RE.test(seg) || HEX_ID_SEGMENT_RE.test(seg)) return ":id";
    if (UUID_SEGMENT_RE.test(seg)) return ":uuid";
    return seg;
  });
  return segments.join("/") || "/";
}

export function normalizeEndpoint(endpoint?: string): string {
  const trimmed = endpoint?.trim() ?? "";
  if (!trimmed) return "";
  const noMethod = trimmed.replace(HTTP_METHOD_RE, "").trim();
  if (!noMethod) return "";

  const firstSeg = noMethod.split(/[/?#]/, 1)[0] ?? "";
  const hasScheme = /^https?:\/\//i.test(noMethod);
  const looksLikeHost = !noMethod.startsWith("/") && firstSeg.includes(".");

  if (hasScheme || looksLikeHost) {
    try {
      const parsed = new URL(hasScheme ? noMethod : `https://${noMethod}`);
      const port = parsed.port && parsed.port !== "80" && parsed.port !== "443" ? `:${parsed.port}` : "";
      const host = `${parsed.hostname.toLowerCase()}${port}`;
      const path = normalizePathname(parsed.pathname);
      return path === "/" ? host : `${host}${path}`;
    } catch {
      // Fall back to path-only normalization when URL parsing fails.
    }
  }

  const normalizedPath = normalizePathname(noMethod);
  return normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;
}

function endpointsMatch(epA: string, epB: string): boolean {
  if (!epA || !epB) return false;
  if (epA === epB) return true;
  const matchesRelativeToFull = (rel: string, full: string): boolean => {
    if (!rel.startsWith("/") || rel.length <= 1 || full.startsWith("/")) return false;
    const slashIdx = full.indexOf("/");
    if (slashIdx === -1) return false;
    return full.slice(slashIdx) === rel;
  };
  return matchesRelativeToFull(epA, epB) || matchesRelativeToFull(epB, epA);
}

export function normalizeCwe(cwe?: string): string {
  const trimmed = cwe?.trim() ?? "";
  if (!trimmed) return "";
  const match = trimmed.match(CWE_RE);
  return match ? `CWE-${match[1]}` : "";
}

function normalizeTitleText(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenizeTitle(title: string): Set<string> {
  const allTokens = normalizeTitleText(title)
    .split(/\s+/)
    .filter(Boolean);
  const filtered = allTokens.filter((token) => token.length > 1 && !TITLE_STOPWORDS.has(token));
  return new Set(filtered.length > 0 ? filtered : allTokens);
}

interface PairScore {
  score: number;
  reasons: string[];
}

interface PreparedFinding {
  finding: Finding;
  ep: string;
  epPath: string;
  cwe: string;
  normTitle: string;
  tokens: Set<string>;
  tokenList: string[];
}

const DEFAULT_MAX_DEDUP_FINDINGS = 2_000;

function extractEndpointPath(ep: string): string {
  if (!ep) return "";
  if (ep.startsWith("/")) return ep.length > 1 ? ep : "";
  const slashIdx = ep.indexOf("/");
  return slashIdx !== -1 ? ep.slice(slashIdx) : "";
}

function prepareFinding(finding: Finding): PreparedFinding {
  const ep = normalizeEndpoint(finding.endpoint);
  const tokens = tokenizeTitle(finding.title);
  return {
    finding,
    ep,
    epPath: extractEndpointPath(ep),
    cwe: normalizeCwe(finding.cwe),
    normTitle: normalizeTitleText(finding.title),
    tokens,
    tokenList: [...tokens],
  };
}

function scorePreparedPair(a: PreparedFinding, b: PreparedFinding): PairScore | null {
  const sameEndpoint = endpointsMatch(a.ep, b.ep);

  const sameCwe = Boolean(a.cwe && b.cwe && a.cwe === b.cwe);
  const conflictingCwe = Boolean(a.cwe && b.cwe && a.cwe !== b.cwe);

  const exactTitle = Boolean(a.normTitle && a.normTitle === b.normTitle);

  let sharedCount = 0;
  for (const token of a.tokenList) {
    if (b.tokens.has(token)) sharedCount += 1;
  }
  const unionSize = a.tokens.size + b.tokens.size - sharedCount;
  const minSize = Math.min(a.tokens.size, b.tokens.size);
  const jaccard = unionSize > 0 ? sharedCount / unionSize : 0;
  const overlap = minSize > 0 ? sharedCount / minSize : 0;
  const titleSim = exactTitle
    ? 1
    : sharedCount >= 2 && overlap >= 0.75 && jaccard >= 0.45
      ? Math.max(jaccard, overlap * 0.85)
      : jaccard;

  if (conflictingCwe && !exactTitle && jaccard < 0.8) {
    return null;
  }

  let score = 0;
  const reasons: string[] = [];

  if (sameCwe && sameEndpoint) {
    score = Math.max(score, 0.75 + Math.min(0.25, titleSim * 0.25));
    reasons.push(`Same CWE (${a.cwe}) and normalized endpoint`);
    if (titleSim >= 0.3) {
      reasons.push(`Similar title (${Math.round(titleSim * 100)}%)`);
    }
  }

  if (sameEndpoint && sharedCount >= 1 && (jaccard >= 0.25 || overlap >= 0.5)) {
    score = Math.max(score, 0.6 + Math.min(0.35, titleSim * 0.35));
    reasons.push("Same normalized endpoint");
    reasons.push(`Title token overlap (${Math.round(titleSim * 100)}%)`);
  }

  if (exactTitle || (sharedCount >= 2 && (jaccard >= 0.6 || (overlap >= 0.8 && jaccard >= 0.45)))) {
    const titleScore = exactTitle
      ? sameEndpoint
        ? 1.0
        : sameCwe
          ? 0.95
          : 0.9
      : Math.min(0.95, 0.55 + titleSim * 0.35 + (sameCwe ? 0.1 : 0));
    score = Math.max(score, titleScore);
    reasons.push(exactTitle ? "Identical title" : `High title similarity (${Math.round(titleSim * 100)}%)`);
    if (sameCwe) {
      reasons.push(`Same CWE (${a.cwe})`);
    }
    if (sameEndpoint) {
      reasons.push("Same normalized endpoint");
    }
  }

  if (reasons.length === 0) {
    return null;
  }

  return {
    score: Math.round(Math.min(1, score) * 100) / 100,
    reasons: [...new Set(reasons)],
  };
}

function addToBucket(map: Map<string, number[]>, key: string, idx: number): void {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(idx);
  else map.set(key, [idx]);
}

function compareCanonicalOrder(a: Finding, b: Finding): number {
  const approvedDiff = (b.reviewState === "approved" ? 1 : 0) - (a.reviewState === "approved" ? 1 : 0);
  if (approvedDiff !== 0) return approvedDiff;

  const sevDiff = severityRank(a.severity) - severityRank(b.severity);
  if (sevDiff !== 0) return sevDiff;

  const evDiff = b.evidenceIds.length - a.evidenceIds.length;
  if (evDiff !== 0) return evDiff;

  const numDiff = a.number - b.number;
  if (numDiff !== 0) return numDiff;

  return a.id.localeCompare(b.id);
}

/**
 * Score active findings and group likely duplicates by normalized endpoint,
 * CWE, and title similarity.
 */
export function findCandidateDuplicates(
  findings: Finding[],
  options?: { maxFindings?: number },
): DuplicateGroup[] {
  const maxFindings = options?.maxFindings ?? DEFAULT_MAX_DEDUP_FINDINGS;
  let active = findings.filter(
    (finding) => finding.status !== "duplicate" && finding.reviewState !== "rejected",
  );
  if (active.length < 2) return [];
  if (maxFindings > 0 && active.length > maxFindings) {
    active = [...active].sort(compareCanonicalOrder).slice(0, maxFindings);
  }

  const prepared = active.map(prepareFinding);
  const byEndpoint = new Map<string, number[]>();
  const byEndpointPath = new Map<string, number[]>();
  const byExactTitle = new Map<string, number[]>();
  const byToken = new Map<string, number[]>();

  for (let i = 0; i < prepared.length; i += 1) {
    const p = prepared[i]!;
    addToBucket(byEndpoint, p.ep, i);
    addToBucket(byEndpointPath, p.epPath, i);
    addToBucket(byExactTitle, p.normTitle, i);
    for (const token of p.tokenList) {
      addToBucket(byToken, token, i);
    }
  }

  const parent = prepared.map((_, idx) => idx);
  const findRoot = (idx: number): number => {
    let cur = idx;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const rootA = findRoot(a);
    const rootB = findRoot(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  const pairScores = new Map<string, PairScore>();
  const incidentBest = new Map<string, PairScore>();
  const edgeKey = (idA: string, idB: string) => (idA < idB ? `${idA}::${idB}` : `${idB}::${idA}`);
  const sharedTokenCounts = new Map<number, number>();
  const candidates = new Set<number>();

  for (let i = 0; i < prepared.length; i += 1) {
    const pA = prepared[i]!;
    candidates.clear();
    sharedTokenCounts.clear();

    if (pA.ep) {
      for (const j of byEndpoint.get(pA.ep) ?? []) {
        if (j > i) candidates.add(j);
      }
    }
    if (pA.epPath) {
      for (const j of byEndpointPath.get(pA.epPath) ?? []) {
        if (j > i) candidates.add(j);
      }
    }
    if (pA.normTitle) {
      for (const j of byExactTitle.get(pA.normTitle) ?? []) {
        if (j > i) candidates.add(j);
      }
    }
    for (const token of pA.tokenList) {
      for (const j of byToken.get(token) ?? []) {
        if (j <= i || candidates.has(j)) continue;
        const count = (sharedTokenCounts.get(j) ?? 0) + 1;
        sharedTokenCounts.set(j, count);
        if (count >= 2) candidates.add(j);
      }
    }

    for (const j of candidates) {
      const pB = prepared[j]!;
      const scored = scorePreparedPair(pA, pB);
      if (!scored) continue;

      union(i, j);
      pairScores.set(edgeKey(pA.finding.id, pB.finding.id), scored);

      const prevA = incidentBest.get(pA.finding.id);
      if (!prevA || scored.score > prevA.score) incidentBest.set(pA.finding.id, scored);

      const prevB = incidentBest.get(pB.finding.id);
      if (!prevB || scored.score > prevB.score) incidentBest.set(pB.finding.id, scored);
    }
  }

  const components = new Map<number, Finding[]>();
  for (let i = 0; i < active.length; i += 1) {
    const root = findRoot(i);
    const group = components.get(root) ?? [];
    group.push(active[i]!);
    components.set(root, group);
  }

  const groups: DuplicateGroup[] = [];
  for (const members of components.values()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort(compareCanonicalOrder);
    const canonical = sorted[0]!;
    const candidates: DuplicateCandidate[] = sorted.slice(1).map((member) => {
      const match = pairScores.get(edgeKey(canonical.id, member.id)) ?? incidentBest.get(member.id)!;
      return omitUndefined<DuplicateCandidate>({
        findingId: member.id,
        findingNumber: member.number,
        title: member.title,
        severity: member.severity,
        endpoint: member.endpoint,
        cwe: member.cwe,
        score: match.score,
        reasons: match.reasons,
      });
    });
    candidates.sort((a, b) => b.score - a.score || a.findingNumber - b.findingNumber);
    groups.push(omitUndefined<DuplicateGroup>({
      canonicalId: canonical.id,
      canonicalNumber: canonical.number,
      canonicalTitle: canonical.title,
      canonicalSeverity: canonical.severity,
      canonicalEndpoint: canonical.endpoint,
      canonicalCwe: canonical.cwe,
      candidates,
    }));
  }

  groups.sort((a, b) => {
    const topDiff = (b.candidates[0]?.score ?? 0) - (a.candidates[0]?.score ?? 0);
    return topDiff !== 0 ? topDiff : a.canonicalNumber - b.canonicalNumber;
  });

  return groups;
}

function mergeUnique(...lists: Array<readonly string[]>): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (typeof item !== "string" || !item || seen.has(item)) continue;
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Merge supporting receipts and metadata from a duplicate finding into a canonical finding
 * inside a SQLite transaction without mutating stored evidence rows.
 */
export function mergeDuplicateFinding(
  stores: RiftorStores,
  engagementId: string,
  canonicalId: string,
  duplicateId: string,
  reviewerLabel: string,
): { canonical: Finding; duplicate: Finding } {
  if (!canonicalId || !duplicateId) {
    throw new FindingMergeError("canonicalId and duplicateId are required", 400);
  }
  if (canonicalId === duplicateId) {
    throw new FindingMergeError("Cannot merge a finding into itself", 400);
  }

  const runMerge = stores.db.transaction((): { canonical: Finding; duplicate: Finding } => {
    const canonical = stores.getFinding(canonicalId, engagementId);
    if (!canonical) {
      throw new FindingMergeError("Canonical finding not found", 404);
    }
    const duplicate = stores.getFinding(duplicateId, engagementId);
    if (!duplicate) {
      throw new FindingMergeError("Duplicate finding not found", 404);
    }

    // Read-only lookup captures receipts linked via evidence.finding_id without altering evidence rows.
    const linkedRows = stores.db
      .query("SELECT id FROM evidence WHERE engagement_id = ? AND finding_id IN (?, ?) ORDER BY rowid ASC")
      .all(engagementId, canonicalId, duplicateId) as Array<{ id: string }>;
    const linkedEvidenceIds = linkedRows.map((row) => row.id);

    const evidenceIds = mergeUnique(canonical.evidenceIds, duplicate.evidenceIds, linkedEvidenceIds);
    const assetIds = mergeUnique(canonical.assetIds, duplicate.assetIds);
    const tags = mergeUnique(canonical.tags, duplicate.tags);
    const references = mergeUnique(canonical.references, duplicate.references);

    const ts = new Date().toISOString();
    const reviewer = reviewerLabel.trim() || "Operator";
    const rationale = `Merged into #${canonical.number} (${canonical.title})`;

    stores.db
      .query(
        `UPDATE findings
         SET evidence_ids_json = ?, asset_ids_json = ?, tags_json = ?, references_json = ?, updated_at = ?
         WHERE id = ? AND engagement_id = ?`,
      )
      .run(
        JSON.stringify(evidenceIds),
        JSON.stringify(assetIds),
        JSON.stringify(tags),
        JSON.stringify(references),
        ts,
        canonicalId,
        engagementId,
      );

    stores.db
      .query(
        `UPDATE findings
         SET status = 'duplicate', review_state = 'rejected', reviewed_by = ?, reviewed_at = ?, review_rationale = ?, updated_at = ?
         WHERE id = ? AND engagement_id = ?`,
      )
      .run(reviewer, ts, rationale, ts, duplicateId, engagementId);

    const updatedCanonical = stores.getFinding(canonicalId, engagementId);
    const updatedDuplicate = stores.getFinding(duplicateId, engagementId);
    if (!updatedCanonical || !updatedDuplicate) {
      throw new FindingMergeError("Merged finding could not be reloaded", 404);
    }
    return { canonical: updatedCanonical, duplicate: updatedDuplicate };
  });

  return runMerge();
}
