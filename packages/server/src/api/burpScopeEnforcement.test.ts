import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

const dataDir = mkdtempSync(join(tmpdir(), "riftor-burp-scope-"));
const forwarded: string[] = [];
let server: RiftorServerHandle;
let engagementId: string;

beforeAll(async () => {
  server = await startRiftorServer({ dataDir, host: "127.0.0.1", port: 0, hostAddressResolver: async () => ["93.184.215.14"] });
  spyOn(server.burp, "callTool").mockImplementation(async (name) => {
    forwarded.push(name);
    return {};
  });
  engagementId = server.stores.createEngagement({
    name: "Burp scope regression",
    scope: {
      target: "scope.test",
      inScope: ["scope.test"],
      outOfScope: ["excluded.scope.test"],
      mode: "strict",
    },
  }).id;
});

beforeEach(() => {
  forwarded.length = 0;
});

afterAll(() => {
  server?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

function call(name: string, args: Record<string, unknown>) {
  return fetch(`${server.url}/api/burp/call`, {
    method: "POST",
    headers: { Authorization: `Bearer ${server.config.authToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name, arguments: args, engagementId }),
  });
}

test("blocks excluded and strict unlisted Burp destinations in structured arguments", async () => {
  expect((await call("send_http1_request", { host: "excluded.scope.test.", path: "/x" })).status).toBe(403);
  expect((await call("send_http2_request", {
    host: "scope.test",
    nested: [{ base_url: "unlisted.test:8443/x" }],
  })).status).toBe(403);
  expect(forwarded).toEqual([]);
});

test("blocks network calls with missing or malformed destinations", async () => {
  for (const args of [
    { path: "/x" },
    { notes: "https://scope.test", path: "/x" },
    { url: "https://scope.test", nested: { host: "bad host" } },
  ]) {
    const response = await call("send_http1_request", args);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: expect.stringContaining("clear network destination") });
  }
  expect((await call("unknown_burp_tool", {})).status).toBe(403);
  expect(forwarded).toEqual([]);
});

test("forwards known local tools and calls with an in-scope destination", async () => {
  expect((await call("get_proxy_history", { limit: 10 })).status).toBe(200);
  expect((await call("send_http1_request", { targetHostname: "api.scope.test.", path: "/x" })).status).toBe(200);
  expect((await call("send_http1_request", {
    request: "GET / HTTP/1.1\r\nHost: api.scope.test\r\n\r\n",
  })).status).toBe(200);
  expect(forwarded).toEqual(["get_proxy_history", "send_http1_request", "send_http1_request"]);
});
