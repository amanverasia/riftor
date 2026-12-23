import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

// #328: the Burp bridge must DNS-check destinations like every other network
// path. An in-scope hostname resolving to loopback/LAN/metadata is blocked
// unless that address itself is explicitly listed in-scope by IP/CIDR.
const dataDir = mkdtempSync(join(tmpdir(), "riftor-burp-dns-"));
const forwarded: string[] = [];
let server: RiftorServerHandle;
let engagementId: string;

const RECORDS: Record<string, string[]> = {
  "private.scope.test": ["127.0.0.1"],
  "lan.scope.test": ["192.168.1.5"],
  "mixed.scope.test": ["93.184.215.14", "169.254.169.254"],
  "public.scope.test": ["93.184.215.14"],
  "approved.scope.test": ["10.0.0.9"],
  "unresolvable.scope.test": [],
};

beforeAll(async () => {
  server = await startRiftorServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    hostAddressResolver: async (hostname) => RECORDS[hostname] ?? [],
  });
  spyOn(server.burp, "callTool").mockImplementation(async (name) => {
    forwarded.push(name);
    return {};
  });
  engagementId = server.stores.createEngagement({
    name: "Burp DNS regression",
    scope: {
      target: "scope.test",
      inScope: ["scope.test", "10.0.0.0/8"],
      outOfScope: [],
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

function call(host: string) {
  return fetch(`${server.url}/api/burp/call`, {
    method: "POST",
    headers: { Authorization: `Bearer ${server.config.authToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "send_http1_request",
      arguments: { host, path: "/x" },
      engagementId,
    }),
  });
}

test("blocks in-scope hostnames resolving to loopback, LAN or metadata addresses", async () => {
  for (const host of ["private.scope.test", "lan.scope.test", "mixed.scope.test"]) {
    const response = await call(host);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("resolves to restricted address"),
    });
  }
  expect(forwarded).toEqual([]);
});

test("blocks a literal private IP destination", async () => {
  expect((await call("127.0.0.1")).status).toBe(403);
  expect(forwarded).toEqual([]);
});

test("forwards public resolutions and private addresses explicitly in-scope by CIDR", async () => {
  expect((await call("public.scope.test")).status).toBe(200);
  expect((await call("approved.scope.test")).status).toBe(200);
  expect(forwarded).toEqual(["send_http1_request", "send_http1_request"]);
});

test("resolution failure fails closed for Burp", async () => {
  // Burp re-resolves at connect time with no pinning, so a destination the
  // control plane cannot verify is blocked rather than forwarded.
  expect((await call("unresolvable.scope.test")).status).toBe(403);
  expect(forwarded).toEqual([]);
});
