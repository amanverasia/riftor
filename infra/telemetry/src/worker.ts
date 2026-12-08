import type { Env, ExecutionContext } from "./env";
import { handle, refreshDashboardSnapshot } from "./index.ts";

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handle(req, env, {
      waitUntil: (p) => ctx.waitUntil(p),
      accessAudience: ctx.access?.aud,
    });
  },
  scheduled(_controller: unknown, env: Env): Promise<void> {
    return refreshDashboardSnapshot(env);
  },
};
