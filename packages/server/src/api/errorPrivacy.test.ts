import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createHttpHandler } from "./routes.ts";
import type { RouteDeps } from "./routes/context.ts";

const master = "synthetic-operator-fixture";
const sensitive = "fixture-private-text";

function handler(error: unknown) {
  function fail(): never {
    throw error;
  }
  return createHttpHandler({
    config: { authToken: master },
    stores: { tokens: { verifyAccessToken: fail }, listEngagements: fail },
  } as unknown as RouteDeps);
}

describe("HTTP error privacy", () => {
  test("identity and authorization errors are not cacheable", async () => {
    const handle = handler(new Error("unexpected lookup"));
    const identity = await handle(new Request("http://localhost/api/auth/me", {
      headers: { Authorization: `Bearer ${master}` },
    }));
    expect(identity.status).toBe(200);
    expect(identity.headers.get("cache-control")).toBe("no-store");
    const missing = await handle(new Request("http://localhost/api/auth/me"));
    expect(missing.status).toBe(401);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  });

  test("correlates private failures without printing request data or exception text", async () => {
    const error = new Error(`${sensitive}\nAuthorization: Bearer ${master}`);
    error.stack = `${error.message}\n    at ${sensitive} (/Users/${sensitive}/routes.ts:123:45)`;
    const handle = handler(error);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const ids = new Set<string>();
      for (const token of [master, "synthetic-identity-lookup"]) {
        const response = await handle(new Request(`http://localhost/api/state?private=${sensitive}`, {
          headers: { Authorization: `Bearer ${token}`, "X-Request-Id": sensitive, Cookie: sensitive },
        }));
        expect(response.status).toBe(500);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        const id = response.headers.get("X-Request-Id")!;
        expect(id).toMatch(/^[a-f0-9-]{36}$/);
        ids.add(id);
        expect(await response.json()).toEqual({ error: "Internal server error", requestId: id });
        const record = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
        expect(record).toEqual({
          event: "http.internal_error", method: "GET", status: 500, requestId: id,
          locations: ["routes.ts:123:45"],
        });
      }
      expect(ids.size).toBe(2);
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(log.mock.calls)).not.toContain(sensitive);
      expect(JSON.stringify(log.mock.calls)).not.toContain(master);
    } finally {
      log.mockRestore();
    }
  });

  test("says which route file failed, for every file in routes/", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const locations = async (handle: ReturnType<typeof handler>) => {
      await handle(new Request("http://localhost/api/engagements", { headers: { Authorization: `Bearer ${master}` } }));
      return (JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { locations: string[] }).locations;
    };
    try {
      const thrownByRoute = createHttpHandler({
        config: { authToken: master },
        stores: { listEngagements: () => { throw new Error(sensitive); } },
      } as unknown as RouteDeps);
      expect((await locations(thrownByRoute))[0]).toMatch(/^routes\/engagements\.ts:\d+:\d+$/);

      for (const file of readdirSync(join(import.meta.dir, "routes"))) {
        const error = new Error(sensitive);
        error.stack = `${sensitive}\n    at ${sensitive} (/Users/${sensitive}/api/routes/${file}:12:34)`;
        expect(await locations(handler(error))).toEqual([`routes/${file}:12:34`]);
      }
      const unknown = new Error(sensitive);
      unknown.stack = `${sensitive}\n    at x (/Users/${sensitive}/api/routes/${sensitive}.ts:12:34)`;
      expect(await locations(handler(unknown))).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  test("handles non-Error throws and leaves ordinary authorization responses alone", async () => {
    const handle = handler(sensitive);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const unauthorized = await handle(new Request("http://localhost/api/state"));
      expect(unauthorized.status).toBe(401);
      expect(log).not.toHaveBeenCalled();
      const response = await handle(new Request("http://localhost/api/state", {
        headers: { Authorization: `Bearer ${master}` },
      }));
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(sensitive);
      expect(JSON.stringify(log.mock.calls)).not.toContain(sensitive);
    } finally {
      log.mockRestore();
    }
  });
});
