import { describe, expect, test } from "bun:test";
import { evaluateScopeHost, type Scope } from "@riftor/contracts";
import { extractBurpTargets, registerBurpTool } from "./burpTool.ts";

describe("extractBurpTargets", () => {
  test("extracts ALL URLs (including nested query URLs), ALL Host headers, ALL IPv4 literals, and loopback", () => {
    const targets = extractBurpTargets({
      note: "https://in.acme.test/a then https://evil.outside.test/b",
      nested: "https://in.acme.test/proxy?next=http://169.254.169.254/latest/meta-data/",
      request: "GET / HTTP/1.1\r\nHost: in.acme.test\r\nHost: evil-host.outside.test\r\n\r\n",
      ips: "10.0.0.1 -> 127.0.0.1 -> 192.168.1.10",
      hostHeaderLoopback: "localhost:4777",
      ipv6Loopback: "[::1]:4777",
    });
    expect(targets).toEqual(
      expect.arrayContaining([
        "in.acme.test",
        "evil.outside.test",
        "169.254.169.254",
        "evil-host.outside.test",
        "10.0.0.1",
        "127.0.0.1",
        "192.168.1.10",
        "localhost",
        "::1",
      ]),
    );
  });
});

describe("registerBurpTool", () => {
  const scope: Scope = {
    target: "*.acme.test",
    inScope: ["*.acme.test"],
    outOfScope: ["payments.acme.test"],
    mode: "strict",
  };

  function setup(burpCallImpl: (name: string, args: Record<string, unknown>) => Promise<{ result: unknown }>) {
    let registeredExecute: ((id: string, params: Record<string, unknown>) => Promise<any>) | undefined;
    const called: Array<{ name: string; args: Record<string, unknown> }> = [];
    registerBurpTool({
      pi: {
        registerTool(def) {
          registeredExecute = def.execute as (id: string, params: Record<string, unknown>) => Promise<any>;
        },
      },
      client: {
        isConnected: true,
        burpStatus: async () => ({ configured: true, reachable: true, transport: "streamable-http", toolCount: 1 }),
        burpTools: async () => ({ tools: [{ name: "send_http1_request" }] }),
        burpCall: async (name, args) => {
          called.push({ name, args });
          return await burpCallImpl(name, args);
        },
      },
      nonce: "testnonce",
      refreshSnapshot: async () => null,
      assertScopeForHost: (host) => {
        const res = evaluateScopeHost(host, scope);
        if (res.verdict === "out_of_scope" || (res.verdict === "unlisted" && scope.mode === "strict")) {
          throw new Error(`BLOCKED: ${res.message}`);
        }
      },
      wrapUntrusted: (text, n, source) => `<<<RIFTOR_UNTRUSTED_${n} source="${source}">>>\n${text}\n<<<END_RIFTOR_UNTRUSTED_${n}>>>`,
      truncateText: (text) => text,
    });
    return { execute: registeredExecute!, called };
  }

  test("blocks out-of-scope second URL and loopback target locally before calling burpCall", async () => {
    const { execute, called } = setup(async () => ({ result: { ok: true } }));

    await expect(
      execute("1", {
        action: "call",
        toolName: "send_http1_request",
        argsJson: JSON.stringify({ note: "https://api.acme.test/ok https://evil.outside.test/bad" }),
      }),
    ).rejects.toThrow(/BLOCKED/);

    await expect(
      execute("2", {
        action: "call",
        toolName: "send_http1_request",
        argsJson: JSON.stringify({ url: "http://127.0.0.1:4777/api/secrets" }),
      }),
    ).rejects.toThrow(/BLOCKED/);

    expect(called).toHaveLength(0);
  });

  test("frames in-scope burpCall responses with wrapUntrusted nonce delimiters", async () => {
    const { execute, called } = setup(async () => ({ result: { body: "hello" } }));
    const res = await execute("3", {
      action: "call",
      toolName: "send_http1_request",
      argsJson: JSON.stringify({ url: "https://api.acme.test/v1/health" }),
    });
    expect(called).toHaveLength(1);
    expect(res.content[0].text).toContain('<<<RIFTOR_UNTRUSTED_testnonce source="burp:send_http1_request">>>');
    expect(res.content[0].text).toContain('"body": "hello"');
    expect(res.content[0].text).toContain("<<<END_RIFTOR_UNTRUSTED_testnonce>>>");
  });
});
