import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { RequestMetrics, routeLabel } from "./requestMetrics.ts";

interface Metrics {
  uptimeSec: number;
  liveConnections: number;
  connectedNodes: number;
  databaseBytes: number;
  pendingApprovals: number;
  sessions: Record<string, number>;
  http: {
    requests: number;
    clientErrors: number;
    serverErrors: number;
    routes: Array<{ route: string; count: number; clientErrors: number; averageMs: number; maxMs: number }>;
  };
}

describe("routeLabel", () => {
  test("keeps the route and drops everything else", () => {
    expect(routeLabel("GET", "/api/engagements/eng_1/browser/contexts/ctx_2/frame")).toBe(
      "GET /api/engagements/:id/browser/contexts/:id/frame",
    );
    expect(routeLabel("DELETE", "/api/engagements/eng_1/browser/profiles/Alice%20admin")).toBe(
      "DELETE /api/engagements/:id/browser/profiles/:id",
    );
    expect(routeLabel("POST", "/mcp")).toBe("POST /mcp");
    for (const path of ["/", "/assets/index-abc.js", "/anything/private"]) expect(routeLabel("GET", path)).toBe("GET (web)");
    expect(routeLabel("PROPFIND", "/api/health")).toBe("OTHER /api/health");
  });

  test("knows every word used in a route", () => {
    const files = ["routes.ts", ...readdirSync(join(import.meta.dir, "routes")).map((name) => `routes/${name}`)];
    const source = files.map((file) => readFileSync(join(import.meta.dir, file), "utf8")).join("\n");
    const literals = [...source.matchAll(/(?:path|sub) === "([^"]+)"/g)].map((match) => match[1]!);
    const patterns = [...source.matchAll(/(?:path|sub)\.match\(\/\^(.+?)\$\/\)/g)].flatMap((match) =>
      match[1]!.replaceAll("\\/", "/").replaceAll("([^/]+)", "").split(/[/()|?:*.]+/),
    );
    const words = [...literals.flatMap((path) => path.split("/")), ...patterns].filter(Boolean);
    expect(words.length).toBeGreaterThan(100);
    expect([...new Set(words)].filter((word) => routeLabel("GET", `/api/${word}`) !== `GET /api/${word}`)).toEqual([]);
  });
});

describe("RequestMetrics", () => {
  test("counts per route, slowest in total first", () => {
    const metrics = new RequestMetrics();
    metrics.record("GET /api/state", 200, 4);
    metrics.record("GET /api/state", 200, 8);
    metrics.record("GET /api/state", 401, 0);
    metrics.record("POST /mcp", 500, 30);
    expect(metrics.summary()).toEqual({
      requests: 4,
      clientErrors: 1,
      serverErrors: 1,
      routes: [
        { route: "POST /mcp", count: 1, clientErrors: 0, serverErrors: 1, averageMs: 30, maxMs: 30 },
        { route: "GET /api/state", count: 3, clientErrors: 1, serverErrors: 0, averageMs: 4, maxMs: 8 },
      ],
    });
  });

  test("made-up paths can't grow it without limit", () => {
    const metrics = new RequestMetrics();
    for (let i = 0; i < 5000; i++) metrics.record(`GET /api${"/:id".repeat(i + 1)}`, 404, 1);
    const { requests, routes } = metrics.summary();
    expect(requests).toBe(5000);
    expect(routes.length).toBeLessThanOrEqual(301);
    expect(routes[0]!.route).toBe("(other)");
  });
});

describe("health, metrics and the request log", () => {
  const dir = tempDirectory("observability");
  let srv: RiftorServerHandle;

  async function get(path: string, token?: string): Promise<Response> {
    return await fetch(`${srv.url}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  }

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1", logRequests: true });
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  test("metrics need a token for the whole install, and count work without naming it", async () => {
    const engagement = srv.stores.createEngagement({
      name: "Private client", scope: { target: "client.test", inScope: ["client.test"], outOfScope: [], mode: "strict" },
    });
    const session = srv.stores.createSessionRecord({
      engagementId: engagement.id, machineId: "mch_local", provider: "omp", role: "recon", title: "Private task", workdir: dir.path,
    });
    srv.stores.createApproval({
      engagementId: engagement.id, sessionId: session.id, machineId: "mch_local", kind: "out_of_scope", title: "Gate", message: "Gate",
    });
    const pinned = srv.stores.tokens.createAccessToken({ label: "Pinned", role: "admin", engagementId: engagement.id }).rawToken;
    const viewer = srv.stores.tokens.createAccessToken({ label: "Viewer", role: "viewer" }).rawToken;

    expect((await get("/api/metrics")).status).toBe(401);
    expect((await get("/api/metrics", pinned)).status).toBe(403);
    expect((await get(`/api/engagements/${engagement.id}/findings`, pinned)).status).toBe(200);
    const res = await get("/api/metrics", viewer);
    expect(res.status).toBe(200);
    const text = await res.text();
    const metrics = JSON.parse(text) as Metrics;
    expect(metrics).toMatchObject({ liveConnections: 0, connectedNodes: 0, pendingApprovals: 1, sessions: { starting: 1 } });
    expect(metrics.databaseBytes).toBeGreaterThan(0);
    expect(metrics.http.routes).toContainEqual(
      expect.objectContaining({ route: "GET /api/engagements/:id/findings", count: 1, clientErrors: 0 }),
    );
    for (const secret of [engagement.id, engagement.name, "client.test", session.id, session.title]) {
      expect(text).not.toContain(secret);
    }
  });

  test("each request is logged once, with the ID from its response and nothing private", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await get("/api/engagements/eng_private/activity?q=private-search", srv.config.authToken);
      expect(res.status).toBe(404);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toEqual({
        event: "http.request",
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        requestId: res.headers.get("X-Request-Id"),
        route: "GET /api/engagements/:id/activity",
        status: 404,
        durationMs: expect.any(Number),
      });
      expect(line).not.toMatch(/private|Bearer/);
      expect(line).not.toContain(srv.config.authToken);
    } finally {
      log.mockRestore();
    }
  });

  test("health is public, says how long it has run, and fails when the database can't be read", async () => {
    const healthy = await get("/api/health");
    expect(healthy.status).toBe(200);
    const { version } = (await import("../../package.json")).default;
    expect(await healthy.json()).toEqual({
      ok: true, service: "riftor", version, bindMode: "loopback", database: "ok", uptimeSec: expect.any(Number),
    });

    const read = spyOn(srv.stores, "isReadable").mockReturnValue(false);
    try {
      const broken = await get("/api/health");
      expect(broken.status).toBe(503);
      expect(await broken.json()).toMatchObject({ ok: false, database: "unreadable" });
    } finally {
      read.mockRestore();
    }
  });
});

test("a closed database is reported as unreadable", async () => {
  using dir = tempDirectory("observability-closed");
  const srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
  expect(srv.config.logRequests).toBe(false);
  expect(srv.stores.isReadable()).toBe(true);
  srv.stop();
  expect(srv.stores.isReadable()).toBe(false);
});
