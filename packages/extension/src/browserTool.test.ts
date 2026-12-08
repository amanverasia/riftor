import { describe, expect, test } from "bun:test";
import { evaluateScopeHost, type Scope } from "@riftor/contracts";
import { registerBrowserTool } from "./browserTool.ts";

describe("registerBrowserTool", () => {
  const scope: Scope = {
    target: "*.acme.test",
    inScope: ["*.acme.test"],
    outOfScope: ["payments.acme.test"],
    mode: "strict",
  };

  function setup(impl: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>) {
    let registeredExecute: ((id: string, params: Record<string, unknown>) => Promise<any>) | undefined;
    const calls: Array<Record<string, unknown>> = [];
    registerBrowserTool({
      pi: {
        registerTool(def) {
          registeredExecute = def.execute as (id: string, params: Record<string, unknown>) => Promise<any>;
        },
      },
      client: {
        isConnected: true,
        browserAction: async (payload) => {
          calls.push(payload);
          return await impl(payload);
        },
      },
      nonce: "testnonce",
      refreshSnapshot: async () => null,
      getScope: () => scope,
      assertScopeForHost: (host) => {
        const res = evaluateScopeHost(host, scope);
        if (res.verdict === "out_of_scope" || (res.verdict === "unlisted" && scope.mode === "strict")) {
          throw new Error(`BLOCKED: ${res.message}`);
        }
      },
      wrapUntrusted: (text, n, source) =>
        `<<<RIFTOR_UNTRUSTED_${n} source="${source}">>>\n${text}\n<<<END_RIFTOR_UNTRUSTED_${n}>>>`,
      truncateText: (text) => text,
    });
    return { execute: registeredExecute!, calls };
  }

  test("blocks out-of-scope, unlisted, private/loopback/metadata, and non-http(s) URLs locally", async () => {
    const { execute, calls } = setup(async () => ({ ok: true }));

    for (const badUrl of [
      "https://payments.acme.test/checkout",
      "https://evil.outside.test/login",
      "http://127.0.0.1:4777/api/secrets",
      "http://localhost:8080/",
      "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      await expect(execute("1", { action: "navigate", url: badUrl })).rejects.toThrow(/BLOCKED/);
    }

    expect(calls).toHaveLength(0);
  });

  test("frames navigate/snapshot/click/type outputs with wrapUntrusted nonce delimiters", async () => {
    const { execute, calls } = setup(async (payload) => ({
      ok: true,
      context: { contextId: "bctx_1", url: payload.url ?? "https://app.acme.test/" },
      snapshot: {
        url: "https://app.acme.test/dashboard",
        title: "Acme Dashboard",
        textExcerpt: "Hello operator",
      },
    }));

    const navRes = await execute("2", { action: "navigate", url: "https://app.acme.test/dashboard" });
    expect(calls).toHaveLength(1);
    expect(navRes.content[0].text).toContain('<<<RIFTOR_UNTRUSTED_testnonce source="riftor_browser">>>');
    expect(navRes.content[0].text).toContain("Hello operator");
    expect(navRes.content[0].text).toContain("<<<END_RIFTOR_UNTRUSTED_testnonce>>>");

    const snapRes = await execute("3", { action: "snapshot" });
    expect(snapRes.content[0].text).toContain('<<<RIFTOR_UNTRUSTED_testnonce source="riftor_browser">>>');
  });

  test("surfaces runtimeRequired approval gate clearly and supports profiles/screenshot actions", async () => {
    const { execute } = setup(async (payload) => {
      if (payload.action === "navigate") {
        return {
          ok: false,
          runtimeRequired: true,
          approval: { id: "apr_123", title: "Install headless browser runtime" },
          message: "Waiting for approval",
        };
      }
      return { ok: true, action: payload.action };
    });

    const gateRes = await execute("4", { action: "navigate", url: "https://app.acme.test/" });
    expect(gateRes.content[0].text).toContain("apr_123");
    expect(gateRes.content[0].text).not.toContain("<<<RIFTOR_UNTRUSTED_");

    const profRes = await execute("5", { action: "use_profile", profileName: "acme-admin" });
    expect(profRes.content[0].text).toContain('"ok": true');
  });
});
