import type { Finding } from "@riftor/contracts";
import type { RiftorStores } from "../db/stores.ts";

/**
 * The caller's own session subtree: the caller plus every descendant reachable via
 * `parentSessionId` within the engagement (#137). Session tokens act only inside it.
 */
export function sessionSubtreeIds(stores: RiftorStores, engagementId: string, rootSessionId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const ses of stores.listSessions(engagementId)) {
    if (ses.parentSessionId) {
      const siblings = children.get(ses.parentSessionId) ?? [];
      siblings.push(ses.id);
      children.set(ses.parentSessionId, siblings);
    }
  }
  const seen = new Set<string>([rootSessionId]);
  const queue = [rootSessionId];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const childId of children.get(current) ?? []) {
      if (!seen.has(childId)) {
        seen.add(childId);
        queue.push(childId);
      }
    }
  }
  return seen;
}

/**
 * Gate for session-token finding writes (#137): only non-approved findings created by a
 * session in the caller's own subtree may be patched or deleted. Operator-created
 * findings carry no `createdBySessionId` in the subtree and are therefore off-limits,
 * as are human-approved ones regardless of provenance.
 */
export function sessionFindingWriteError(
  stores: RiftorStores,
  engagementId: string,
  rootSessionId: string,
  finding: Finding,
): string | null {
  if (finding.reviewState === "approved") {
    return "Forbidden: session tokens cannot modify approved findings";
  }
  if (!finding.createdBySessionId || !sessionSubtreeIds(stores, engagementId, rootSessionId).has(finding.createdBySessionId)) {
    return "Forbidden: session tokens can only modify findings created by their own session subtree";
  }
  return null;
}
