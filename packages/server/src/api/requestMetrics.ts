/**
 * Every word that is part of a route. Any other part of a path is an ID, a name
 * someone chose, or a guess by a scanner, and must not reach logs or metrics.
 */
const ROUTE_WORDS: ReadonlySet<string> = new Set(
  (
    "abort access action activity agent api approvals archive assets attach auth browser bulk burp caido call check " +
    "config contexts delegate duplicates engagements evidence exploration findings frame health import input install " +
    "load-profile machines mcp me merge messages methodology metrics model models nodes notes notifications " +
    "orchestrators parse preview probe profiles prompt readiness reparent report requests resolve resume sample " +
    "save-profile scans scope screenshot secrets serve sessions settings settle snapshot state status stop tailscale " +
    "telemetry test thinking toggle tokens tools"
  ).split(" "),
);

const METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** Enough for every real route. Requests beyond it are counted together, so made-up paths can't fill memory. */
const MAX_ROUTES = 300;

/** `GET /api/engagements/:id/snapshot`, or `GET (web)` for the Mission Control files. */
export function routeLabel(method: string, pathname: string): string {
  const verb = METHODS.has(method) ? method : "OTHER";
  if (pathname !== "/mcp" && !pathname.startsWith("/api/")) return `${verb} (web)`;
  return `${verb} ${pathname.split("/").map((part) => (part === "" || ROUTE_WORDS.has(part) ? part : ":id")).join("/")}`;
}

interface RouteStats {
  count: number;
  clientErrors: number;
  serverErrors: number;
  totalMs: number;
  maxMs: number;
}

const round = (ms: number) => Math.round(ms * 10) / 10;

/** Requests since the server started, counted per route. */
export class RequestMetrics {
  private readonly routes = new Map<string, RouteStats>();

  record(label: string, status: number, durationMs: number): void {
    const key = this.routes.has(label) || this.routes.size < MAX_ROUTES ? label : "(other)";
    const stats = this.routes.get(key) ?? { count: 0, clientErrors: 0, serverErrors: 0, totalMs: 0, maxMs: 0 };
    stats.count += 1;
    if (status >= 500) stats.serverErrors += 1;
    else if (status >= 400) stats.clientErrors += 1;
    stats.totalMs += durationMs;
    stats.maxMs = Math.max(stats.maxMs, durationMs);
    this.routes.set(key, stats);
  }

  /** Most time spent first: that is where a slow server is slow. */
  summary() {
    const routes = [...this.routes].sort(([, a], [, b]) => b.totalMs - a.totalMs);
    const sum = (key: "count" | "clientErrors" | "serverErrors") => routes.reduce((n, [, stats]) => n + stats[key], 0);
    return {
      requests: sum("count"),
      clientErrors: sum("clientErrors"),
      serverErrors: sum("serverErrors"),
      routes: routes.map(([route, { totalMs, maxMs, ...counts }]) => ({
        route,
        ...counts,
        averageMs: round(totalMs / counts.count),
        maxMs: round(maxMs),
      })),
    };
  }
}
