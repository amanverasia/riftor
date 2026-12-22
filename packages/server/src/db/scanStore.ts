import type { Database } from "bun:sqlite";
import { PROVIDER_KINDS, type ProviderKind } from "@riftor/contracts";
import { nowIso } from "./util.ts";

/** A scan that is running. Each of its phases is a session of its own, one after the other. */
export interface RunningScan {
  engagementId: string;
  goalId: string;
  type: "quick" | "baseline" | "full";
  target: string;
  machineId: string;
  provider?: ProviderKind | undefined;
  model?: string | undefined;
  instructions?: string | undefined;
  phase: "Recon" | "Testing" | "Analysis";
  /** What the phase works on: the goal itself, or the intent for testing. */
  nodeId: string;
  /** Whose turn the scan waits for. Missing while the agent for the phase is starting. */
  sessionId?: string | undefined;
}

const SCAN_TYPES = ["quick", "baseline", "full"] as const;
const SCAN_PHASES = ["Recon", "Testing", "Analysis"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/** Whether stored JSON really is the scan its row claims to be, not just parseable. */
function isRunningScan(value: unknown, goalId: string): value is RunningScan {
  if (!isRecord(value)) return false;
  return (
    typeof value.engagementId === "string" &&
    value.goalId === goalId &&
    SCAN_TYPES.includes(value.type as (typeof SCAN_TYPES)[number]) &&
    typeof value.target === "string" &&
    typeof value.machineId === "string" &&
    (value.provider === undefined || PROVIDER_KINDS.includes(value.provider as ProviderKind)) &&
    optionalString(value.model) &&
    optionalString(value.instructions) &&
    SCAN_PHASES.includes(value.phase as (typeof SCAN_PHASES)[number]) &&
    typeof value.nodeId === "string" &&
    optionalString(value.sessionId)
  );
}

/** Remembers which scans are running, so that they can go on after a restart. */
export class ScanStore {
  constructor(private readonly db: Database) {}

  /**
   * The scans that can be picked up again. A corrupt row must not brick startup
   * (issue #339): it is quarantined with its raw JSON kept for inspection, its
   * goal (and any phase intent under it) is visibly halted in the exploration
   * graph, and the goal is named in the log. The row is never silently deleted,
   * and the remaining scans still resume.
   */
  list(): RunningScan[] {
    const rows = this.db.query("SELECT goal_id, scan_json FROM running_scans").all() as Array<{
      goal_id: string;
      scan_json: string;
    }>;
    const scans: RunningScan[] = [];
    for (const { goal_id: goalId, scan_json: scanJson } of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(scanJson);
      } catch {
        this.quarantine(goalId, scanJson, "stored scan JSON could not be parsed");
        continue;
      }
      if (!isRunningScan(parsed, goalId)) {
        this.quarantine(goalId, scanJson, "stored scan JSON did not match the expected shape");
        continue;
      }
      scans.push(parsed);
    }
    return scans;
  }

  private quarantine(goalId: string, scanJson: string, reason: string): void {
    const detail =
      "Scan halted: its stored data was corrupt, so it was quarantined instead of resumed";
    this.db.transaction(() => {
      this.db
        .query(
          "INSERT OR REPLACE INTO running_scans_quarantine (goal_id, scan_json, reason, quarantined_at) VALUES (?, ?, ?, ?)",
        )
        .run(goalId, scanJson, reason, nowIso());
      this.db.query("DELETE FROM running_scans WHERE goal_id = ?").run(goalId);
      // Visibly halt the goal and any phase intent still marked in progress, so
      // nothing is left looking like it is still running.
      this.db
        .query(
          `UPDATE exploration_nodes SET status = 'blocked', detail = ?, updated_at = ?
           WHERE (id = ? OR parent_id = ?) AND status = 'in_progress'`,
        )
        .run(detail, nowIso(), goalId, goalId);
    })();
    console.warn(
      `[riftor] Quarantined corrupt running scan for goal ${goalId}: ${reason}; the goal was halted.`,
    );
  }

  save(scan: RunningScan): void {
    this.db
      .query("INSERT OR REPLACE INTO running_scans (goal_id, scan_json) VALUES (?, ?)")
      .run(scan.goalId, JSON.stringify(scan));
  }

  remove(goalId: string): void {
    this.db.query("DELETE FROM running_scans WHERE goal_id = ?").run(goalId);
  }

  /**
   * Versions up to 1.11 left every scan in progress forever, and didn't record how it ended. Marks
   * those scans as completed, so that they don't look like the current one.
   */
  completeLegacyScans(): void {
    this.db.exec(`
      UPDATE exploration_nodes SET status = 'completed'
      WHERE status = 'in_progress'
        AND (
          (kind = 'goal' AND (title LIKE 'QUICK assessment on %' OR title LIKE 'BASELINE assessment on %' OR title LIKE 'FULL assessment on %'))
          OR (kind = 'intent' AND detail = 'Automated phase 2 after recon completion')
        )
        AND id NOT IN (SELECT goal_id FROM running_scans)
        AND COALESCE(parent_id, '') NOT IN (SELECT goal_id FROM running_scans);
    `);
  }
}
