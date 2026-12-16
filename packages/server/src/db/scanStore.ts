import type { Database } from "bun:sqlite";
import type { ProviderKind } from "@riftor/contracts";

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

/** Remembers which scans are running, so that they can go on after a restart. */
export class ScanStore {
  constructor(private readonly db: Database) {}

  list(): RunningScan[] {
    const rows = this.db.query("SELECT scan_json FROM running_scans").all() as Array<{ scan_json: string }>;
    return rows.map(({ scan_json }) => JSON.parse(scan_json) as RunningScan);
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
