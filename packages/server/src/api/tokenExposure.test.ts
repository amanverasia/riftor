import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import {
  extractWsToken,
  masterTokenStartupLines,
  shouldShowSecretOnStdout,
  tokensEqual,
  webUiContentSecurityPolicy,
} from "../security/tokenAuth.ts";
import { extractBearerToken } from "./routes.ts";

const MASTER_TOKEN = "synthetic-master-token-for-tests";

describe("token comparison and extraction helpers", () => {
  test("tokensEqual matches equal tokens and rejects others without throwing on length mismatch", () => {
    expect(tokensEqual(MASTER_TOKEN, MASTER_TOKEN)).toBe(true);
    expect(tokensEqual("synthetic-other-token", MASTER_TOKEN)).toBe(false);
    expect(tokensEqual("x", MASTER_TOKEN)).toBe(false);
    expect(tokensEqual(`${MASTER_TOKEN}-suffix`, MASTER_TOKEN)).toBe(false);
    expect(tokensEqual("", MASTER_TOKEN)).toBe(false);
    expect(tokensEqual(null, MASTER_TOKEN)).toBe(false);
    expect(tokensEqual(undefined, MASTER_TOKEN)).toBe(false);
    expect(tokensEqual(MASTER_TOKEN, "")).toBe(false);
  });

  test("REST extraction accepts only the Authorization header, never ?token=", () => {
    const url = new URL("http://127.0.0.1/api/state?token=query-secret");
    const queryOnly = new Request(url.href);
    expect(extractBearerToken(queryOnly, url)).toBeNull();

    const withHeader = new Request(url.href, {
      headers: { Authorization: "Bearer header-secret" },
    });
    expect(extractBearerToken(withHeader, url)).toBe("header-secret");

    const noToken = new Request("http://127.0.0.1/api/state");
    expect(extractBearerToken(noToken, new URL("http://127.0.0.1/api/state"))).toBeNull();
  });

  test("WS extraction prefers header, then bearer-prefixed protocol, then the legacy query form", () => {
    const url = new URL("http://127.0.0.1/ws/node?token=query-secret");
    expect(extractWsToken(new Request(url.href), url)).toBe("query-secret");

    const withHeader = new Request(url.href, {
      headers: { Authorization: "Bearer header-secret" },
    });
    expect(extractWsToken(withHeader, url)).toBe("header-secret");

    const bearerProtocol = new Request("http://127.0.0.1/ws/node", {
      headers: { "Sec-WebSocket-Protocol": "graphql-ws, bearer.protocol-secret" },
    });
    expect(extractWsToken(bearerProtocol, new URL("http://127.0.0.1/ws/node"))).toBe("protocol-secret");

    // Unrelated subprotocols are not tokens; the query form still applies.
    const unrelatedProtocol = new Request(url.href, {
      headers: { "Sec-WebSocket-Protocol": "graphql-ws" },
    });
    expect(extractWsToken(unrelatedProtocol, url)).toBe("query-secret");
  });

  test("master token is only shown on a TTY; detached output points at config.json", () => {
    expect(shouldShowSecretOnStdout({ isTTY: true })).toBe(true);
    expect(shouldShowSecretOnStdout({ isTTY: false })).toBe(false);
    expect(shouldShowSecretOnStdout({})).toBe(false);
    expect(shouldShowSecretOnStdout(undefined)).toBe(false);
    expect(shouldShowSecretOnStdout(null)).toBe(false);

    const urls = [
      { label: "Local URL: ", url: "http://127.0.0.1:4777" },
      { label: "Tailscale DNS: ", url: "http://node.example.ts.net:4777" },
    ];
    const configPath = "/synthetic/.riftor/config.json";

    const ttyLines = masterTokenStartupLines({
      urls,
      token: MASTER_TOKEN,
      showToken: true,
      configPath,
    });
    expect(ttyLines.join("\n")).toContain(`http://127.0.0.1:4777/#token=${MASTER_TOKEN}`);
    expect(ttyLines.join("\n")).toContain(`http://node.example.ts.net:4777/#token=${MASTER_TOKEN}`);

    const detachedLines = masterTokenStartupLines({
      urls,
      token: MASTER_TOKEN,
      showToken: false,
      configPath,
    });
    const detached = detachedLines.join("\n");
    expect(detached).not.toContain(MASTER_TOKEN);
    expect(detached).not.toContain("#token=");
    expect(detached).toContain("http://127.0.0.1:4777");
    expect(detached).toContain(configPath);
  });

  test("CSP allows ws/wss only for the request host and never echoes a malformed host", () => {
    const policy = webUiContentSecurityPolicy("node.example.ts.net:4777");
    expect(policy).toContain("connect-src 'self' ws://node.example.ts.net:4777 wss://node.example.ts.net:4777");
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'self'");
    expect(policy).toContain("frame-ancestors 'none'");

    // Host header values with spaces/semicolons must not inject directives.
    const injected = webUiContentSecurityPolicy("evil.example; script-src *");
    expect(injected).not.toContain("evil.example");
    expect(injected).toContain("connect-src 'self'");

    expect(webUiContentSecurityPolicy().startsWith("default-src 'self'")).toBe(true);
    expect(webUiContentSecurityPolicy(null)).toContain("connect-src 'self'");
  });
});

describe("token exposure hardening (live server)", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-token-exposure-"));
    srv = await startRiftorServer({
      dataDir: tmpDir,
      port: 0,
      host: "127.0.0.1",
      authToken: MASTER_TOKEN,
      telemetry: false,
    });
    // Local-machine probing during startup can exceed the default hook timeout.
  }, 60_000);

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function wsUrl(path: string, query = ""): string {
    return `${srv.url.replace(/^http/, "ws")}${path}${query}`;
  }

  /** Resolves true if the socket opens, false if it errors/closes first. */
  function opens(ws: WebSocket): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5_000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(true);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
      ws.onclose = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  }

  async function createNodeToken(): Promise<string> {
    const res = await fetch(`${srv.url}/api/nodes/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MASTER_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "token-exposure-node", expiresInHours: 1 }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { rawToken: string; joinCommand: string };
    expect(body.rawToken.startsWith("rfn_")).toBe(true);
    // The ready-to-run command must not put the token in argv.
    expect(body.joinCommand).not.toContain("--token ");
    expect(body.joinCommand).toContain("RIFTOR_NODE_TOKEN=");
    return body.rawToken;
  }

  test("REST routes reject ?token= and accept the Authorization header", async () => {
    const queryOnly = await fetch(`${srv.url}/api/engagements?token=${MASTER_TOKEN}`);
    expect(queryOnly.status).toBe(401);

    const meQueryOnly = await fetch(`${srv.url}/api/auth/me?token=${MASTER_TOKEN}`);
    expect(meQueryOnly.status).toBe(401);

    const mutationQueryOnly = await fetch(`${srv.url}/api/engagements?token=${MASTER_TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Query Token Eng", scope: { target: "q.test" } }),
    });
    expect(mutationQueryOnly.status).toBe(401);

    const mcpQueryOnly = await fetch(`${srv.url}/mcp?token=${MASTER_TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpQueryOnly.status).toBe(401);

    const header = await fetch(`${srv.url}/api/engagements`, {
      headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
    });
    expect(header.status).toBe(200);
  });

  test("served web UI carries a strict Content-Security-Policy", async () => {
    const res = await fetch(`${srv.url}/`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    const host = new URL(srv.url).host;
    expect(csp).toBe(webUiContentSecurityPolicy(host));
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(`connect-src 'self' ws://${host} wss://${host}`);
  });

  test("/ws still accepts the legacy ?token= upgrade and the Authorization header", async () => {
    const queryWs = new WebSocket(wsUrl("/ws", `?token=${MASTER_TOKEN}`));
    expect(await opens(queryWs)).toBe(true);
    queryWs.close();

    const headerWs = new WebSocket(
      wsUrl("/ws"),
      { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } } as unknown as string[],
    );
    expect(await opens(headerWs)).toBe(true);
    headerWs.close();
  });

  test("/ws rejects a wrong token", async () => {
    const ws = new WebSocket(wsUrl("/ws", "?token=synthetic-wrong-token"));
    expect(await opens(ws)).toBe(false);
    try {
      ws.close();
    } catch {
      // already closed
    }
  });

  test("/ws/node accepts header, protocol and legacy query token forms", async () => {
    const rawToken = await createNodeToken();

    const queryWs = new WebSocket(wsUrl("/ws/node", `?token=${encodeURIComponent(rawToken)}`));
    expect(await opens(queryWs)).toBe(true);
    queryWs.close();

    const headerWs = new WebSocket(
      wsUrl("/ws/node"),
      { headers: { Authorization: `Bearer ${rawToken}` } } as unknown as string[],
    );
    expect(await opens(headerWs)).toBe(true);
    headerWs.close();

    const protocolWs = new WebSocket(wsUrl("/ws/node"), `bearer.${rawToken}`);
    expect(await opens(protocolWs)).toBe(true);
    protocolWs.close();
  });
});
