import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

// Regression tests for #331: Burp proxy history, scanner issues and editor
// contents span the whole Burp project, so — like Caido proxy history —
// they require an unscoped principal. Engagement-pinned tokens (and session
// tokens, which are pinned by construction) must be refused before the call
// reaches Burp.
const INSTALL_WIDE_TOOLS = [
  "get_proxy_history",
  "get_proxy_history_regex",
  "get_proxy_http_history",
  "get_proxy_http_history_regex",
  "get_proxy_websocket_history",
  "get_proxy_websocket_history_regex",
  "get_scanner_issues",
  "get_active_editor_contents",
  "set_active_editor_contents",
  "create_repeater_tab",
];

describe("Burp install-wide tools require an unscoped principal (#331)", () => {
  let dir: string;
  let srv: RiftorServerHandle;
  let engagementId: string;
  let pinnedToken: string;
  let unscopedToken: string;
  const forwarded: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "riftor-burp-gate-331-test-"));
    srv = await startRiftorServer({ dataDir: dir, host: "127.0.0.1", port: 0, telemetry: false, hostAddressResolver: async () => ["93.184.215.14"] });
    spyOn(srv.burp, "callTool").mockImplementation(async (name) => {
      forwarded.push(name);
      return {};
    });
    engagementId = srv.stores.createEngagement({
      name: "Burp gate engagement",
      scope: { target: "gate.test", inScope: ["gate.test"], outOfScope: [], mode: "strict" },
    }).id;
    pinnedToken = srv.stores.tokens.createAccessToken({
      label: "Pinned operator",
      role: "operator",
      engagementId,
    }).rawToken;
    unscopedToken = srv.stores.tokens.createAccessToken({ label: "Unscoped operator", role: "operator" }).rawToken;
  });

  afterAll(() => {
    srv?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    forwarded.length = 0;
  });

  const call = (token: string, name: string, path = "/api/burp/call") =>
    fetch(`${srv.url}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name, arguments: {} }),
    });

  test("engagement-pinned token is refused every install-wide Burp tool", async () => {
    for (const name of INSTALL_WIDE_TOOLS) {
      const res = await call(pinnedToken, name);
      expect(res.status).toBe(403);
      const payload = (await res.json()) as { error?: string };
      expect(payload.error).toContain("unscoped token");
    }
    expect(forwarded).toEqual([]);
  });

  test("engagement-pinned token is refused on the agent route too", async () => {
    const res = await call(pinnedToken, "get_proxy_history", "/api/agent/burp/call");
    expect(res.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  test("unscoped token can still use every install-wide Burp tool", async () => {
    for (const name of INSTALL_WIDE_TOOLS) {
      expect((await call(unscopedToken, name)).status).toBe(200);
    }
    expect(forwarded).toEqual(INSTALL_WIDE_TOOLS);
  });

  test("pinned token keeps non-install-wide Burp tools", async () => {
    expect((await call(pinnedToken, "url_encode")).status).toBe(200);
    const send = await fetch(`${srv.url}/api/burp/call`, {
      method: "POST",
      headers: { Authorization: `Bearer ${pinnedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "send_http1_request",
        arguments: { url: "https://api.gate.test/ok", request: "GET /ok HTTP/1.1\r\nHost: api.gate.test\r\n\r\n" },
      }),
    });
    expect(send.status).toBe(200);
    expect(forwarded).toEqual(["url_encode", "send_http1_request"]);
  });
});
