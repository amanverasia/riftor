import type { Env, ExecutionContext } from "./env";
import { handle, prune, refreshDashboardSnapshot } from "./index.ts";

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handle(req, env, { accessAudience: ctx.access?.aud });
  },
  async scheduled({ scheduledTime }: { scheduledTime: number }, env: Env): Promise<void> {
    try {
      // The trigger fires every hour, but rows only expire at midnight UTC. Looking for
      // them reads two of the tables in full.
      if (new Date(scheduledTime).getUTCHours() === 0) await prune(env, scheduledTime);
    } finally {
      await refreshDashboardSnapshot(env, scheduledTime);
    }
  },
};
