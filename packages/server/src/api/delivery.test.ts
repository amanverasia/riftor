import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const SCRIPT = `console.log(${JSON.stringify("chunk ".repeat(1000))});`;

describe("response delivery (#158)", () => {
  const dir = tempDirectory("delivery");
  let srv: RiftorServerHandle;

  /** `decompress: false` keeps the body as it was on the wire. */
  async function get(path: string, headers: Record<string, string> = {}, method = "GET") {
    const res = await fetch(`${srv.url}${path}`, {
      method, headers: { Authorization: `Bearer ${srv.config.authToken}`, ...headers }, decompress: false,
    });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  }

  beforeAll(async () => {
    const web = join(dir.path, "web");
    mkdirSync(join(web, "assets"), { recursive: true });
    writeFileSync(join(web, "index.html"), `<!doctype html><div id="root"></div>`);
    writeFileSync(join(web, "assets/index-a1b2c3.js"), SCRIPT);
    writeFileSync(join(web, "assets/font-a1b2c3.woff2"), Buffer.alloc(4000, 7));
    srv = await startRiftorServer({ dataDir: join(dir.path, "data"), port: 0, host: "127.0.0.1" });
    srv.config.webDistPath = web;
    for (let i = 0; i < 20; i++) {
      srv.stores.createEngagement({ name: `Engagement ${i}`, scope: { target: "d.test", inScope: [], outOfScope: [], mode: "strict" } });
    }
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  test("compresses scripts and JSON for clients that accept it", async () => {
    for (const path of ["/assets/index-a1b2c3.js", "/api/engagements"]) {
      const plain = await get(path, { "Accept-Encoding": "identity" });
      const { res, body } = await get(path, { "Accept-Encoding": "br, gzip;q=0.8" });
      expect(res.headers.get("Content-Encoding")).toBe("gzip");
      expect(res.headers.get("Vary")).toBe("Accept-Encoding");
      expect(body.length).toBeLessThan(plain.body.length / 3);
      expect(Buffer.from(Bun.gunzipSync(body))).toEqual(plain.body);
      expect(res.headers.get("Content-Type")).toBe(plain.res.headers.get("Content-Type"));
      expect(plain.res.headers.get("Content-Encoding")).toBeNull();
      expect(plain.res.headers.get("Vary")).toBe("Accept-Encoding");
    }
  });

  test("leaves alone what compression can't help or the client can't take", async () => {
    const gzip = { "Accept-Encoding": "gzip" };
    for (const [path, headers, method] of [
      ["/api/health", gzip],
      ["/assets/font-a1b2c3.woff2", gzip],
      ["/assets/index-a1b2c3.js", { "Accept-Encoding": "gzip;q=0" }],
      ["/assets/index-a1b2c3.js", { "Accept-Encoding": "br" }],
      ["/assets/index-a1b2c3.js", gzip, "HEAD"],
    ] as const) {
      const { res } = await get(path, headers, method);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Encoding")).toBeNull();
    }
    const part = await get("/assets/index-a1b2c3.js", { ...gzip, Range: "bytes=0-6" });
    expect(part.res.status).toBe(206);
    expect(part.body.toString()).toBe("console");
  });

  test("browsers keep hashed files, recheck the page and never store data", async () => {
    const cacheControl = async (path: string) => (await get(path)).res.headers.get("Cache-Control");
    expect(await cacheControl("/assets/index-a1b2c3.js")).toBe("public, max-age=31536000, immutable");
    expect(await cacheControl("/")).toBe("no-cache");
    expect(await cacheControl("/some/deep/link")).toBe("no-cache");
    expect(await cacheControl("/api/engagements")).toBe("no-store");
    expect(await cacheControl("/assets/index-a1b2c3.js?token=fixture")).toBe("no-store");
  });

  test("a file that can't be read is reported like any other failure, without its path", async () => {
    mkdirSync(join(srv.config.webDistPath, "assets/unreadable-a1b2c3.js"), { recursive: true });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { res, body } = await get("/assets/unreadable-a1b2c3.js", { "Accept-Encoding": "gzip" });
      expect(res.status).toBe(500);
      expect(JSON.parse(body.toString())).toEqual({ error: "Internal server error", requestId: res.headers.get("X-Request-Id") });
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]?.[0])).not.toContain("unreadable");
    } finally {
      log.mockRestore();
    }
  });

  test("a file from another version is missing, not a page stored under its name", async () => {
    const { res, body } = await get("/assets/index-0ld.js");
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body.toString()).not.toContain("root");
  });
});
