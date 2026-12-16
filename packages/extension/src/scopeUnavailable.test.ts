import { afterAll, describe, expect, test } from "bun:test";
import riftorExtension from "./index.ts";
import { registerBrowserTool } from "./browserTool.ts";
import { registerBurpTool } from "./burpTool.ts";

// Regression tests for #129: when a control-plane client IS configured but the
// engagement snapshot cannot be fetched (error or unreadable response), scope
// checks must not silently fail open. Network-bearing tools require operator
// confirmation while scope is unknown and block when no UI is available.
// Standalone mode (no client configured) keeps working as before.

type Handler = (event: any, ctx: any) => Promise<any>;
type ToolExecute = (
  id: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: unknown,
  ctx?: any,
) => Promise<any>;

interface ConfirmCall {
  title: string;
  message: string;
}
interface NotifyCall {
  message: string;
  type?: string | undefined;
}

const VALID_SNAPSHOT = {
  engagement: {
    id: "eng-1",
    name: "Acme",
    target: "*.acme.test",
    noiseProfile: "balanced",
    scope: {
      target: "*.acme.test",
      inScope: ["*.acme.test"],
      outOfScope: ["payments.acme.test"],
      mode: "strict",
    },
  },
  assets: [],
  exploration: [],
  findings: [],
  evidence: [],
  methodology: [],
  notes: [],
  orchestrationEvents: [],
};

const HTTP_OK =
  "HTTP/2 200\ncontent-type: text/html\n\nhello\n---RIFTOR_HTTP_CODE:200---\n---RIFTOR_REDIRECT_URL:---\n---RIFTOR_TIME_TOTAL:0.010---";
const PROBE_OK = "HTTP/2 200\r\n\r\nok\n---RIFTOR_META---\n200\n0.010";

const CLIENT_ENV_KEYS = ["RIFTOR_API_URL", "RIFTOR_SESSION_TOKEN", "RIFTOR_ENGAGEMENT_ID", "RIFTOR_SESSION_ID"] as const;
const savedEnv = new Map<string, string | undefined>();
for (const key of CLIENT_ENV_KEYS) savedEnv.set(key, process.env[key]);
const savedFetch = globalThis.fetch;

afterAll(() => {
  for (const key of CLIENT_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = savedFetch;
});

type SnapshotMode = "fail" | "ok" | "unreadable";

interface SetupOptions {
  connected?: boolean;
  snapshotMode?: SnapshotMode;
  hasUI?: boolean;
  confirmResult?: boolean;
}

function setup(options: SetupOptions = {}) {
  const connected = options.connected ?? true;
  const state = {
    snapshotMode: (options.snapshotMode ?? "fail") as SnapshotMode,
    fetchCalls: [] as string[],
    confirms: [] as ConfirmCall[],
    notifies: [] as NotifyCall[],
    statuses: [] as Array<string | undefined>,
    execCalls: [] as string[],
  };

  if (connected) {
    process.env.RIFTOR_API_URL = "http://riftor.invalid";
    process.env.RIFTOR_SESSION_TOKEN = "test-session-token";
    process.env.RIFTOR_ENGAGEMENT_ID = "eng-1";
    process.env.RIFTOR_SESSION_ID = "sess-1";
  } else {
    for (const key of CLIENT_ENV_KEYS) delete process.env[key];
  }

  globalThis.fetch = (async (input: any) => {
    const url = String(input?.url ?? input);
    state.fetchCalls.push(url);
    if (url.includes("/snapshot")) {
      if (state.snapshotMode === "ok") {
        return new Response(JSON.stringify(VALID_SNAPSHOT), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (state.snapshotMode === "unreadable") {
        return new Response(JSON.stringify({ unexpected: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: "control plane unavailable" }), { status: 500, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/browser/action")) {
      return new Response(
        JSON.stringify({
          ok: true,
          context: { contextId: "ctx-1", url: "https://app.acme.test/" },
          snapshot: { url: "https://app.acme.test/", title: "Acme", textExcerpt: "hi" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/burp/call")) {
      return new Response(JSON.stringify({ result: { body: "hello" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const handlers = new Map<string, Handler>();
  const tools = new Map<string, { name: string; execute: ToolExecute }>();
  riftorExtension({
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerCommand() {},
    registerTool(def: { name: string; execute: ToolExecute }) {
      tools.set(def.name, def);
    },
    async exec(_cmd: string, args: string[]) {
      const command = args[args.length - 1] ?? "";
      state.execCalls.push(command);
      const stdout = command.includes("RIFTOR_META") ? PROBE_OK : HTTP_OK;
      return { stdout, stderr: "", code: 0 };
    },
  } as never, {
    async runShell(command) {
      state.execCalls.push(command);
      return { stdout: "recon-output", stderr: "", code: 0, timedOut: false };
    },
  });

  function makeCtx(opts: { hasUI?: boolean; confirmResult?: boolean } = {}) {
    const hasUI = opts.hasUI ?? options.hasUI ?? false;
    const confirmResult = opts.confirmResult ?? options.confirmResult ?? false;
    return {
      hasUI,
      ui: {
        confirm: async (title: string, message: string) => {
          state.confirms.push({ title, message });
          return confirmResult;
        },
        notify: (message: string, type?: string) => {
          state.notifies.push({ message, type });
        },
        setStatus: (_key: string, text: string | undefined) => {
          state.statuses.push(text);
        },
      },
    };
  }

  function tool(name: string): ToolExecute {
    const found = tools.get(name);
    if (!found) throw new Error(`${name} was not registered`);
    return found.execute;
  }
  function handler(name: string): Handler {
    const found = handlers.get(name);
    if (!found) throw new Error(`${name} handler was not registered`);
    return found;
  }

  return { state, makeCtx, tool, handler };
}

describe("tool_call hook with unknown scope (snapshot fetch fails)", () => {
  test("blocks bash with a host when no UI is available", async () => {
    const { state, makeCtx, handler } = setup();
    const res = await handler("tool_call")(
      { toolName: "bash", input: { command: "curl -s https://app.acme.test/health" } },
      makeCtx({ hasUI: false }),
    );
    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("scope_unavailable");
    expect(state.confirms).toHaveLength(0);
  });

  test("prompts for bash with a host and blocks when the operator declines", async () => {
    const { state, makeCtx, handler } = setup();
    const res = await handler("tool_call")(
      { toolName: "bash", input: { command: "curl -s https://app.acme.test/health" } },
      makeCtx({ hasUI: true, confirmResult: false }),
    );
    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("scope_unavailable");
    expect(state.confirms).toHaveLength(1);
    expect(state.confirms[0]?.title).toBe("Scope Unavailable");
  });

  test("prompts for bash with a host and allows when the operator confirms", async () => {
    const { state, makeCtx, handler } = setup();
    const res = await handler("tool_call")(
      { toolName: "bash", input: { command: "curl -s https://app.acme.test/health" } },
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(res).toBeUndefined();
    expect(state.confirms).toHaveLength(1);
    expect(state.confirms[0]?.title).toBe("Scope Unavailable");
  });

  test("allows bash without any host while scope is unknown", async () => {
    const { makeCtx, handler } = setup();
    const res = await handler("tool_call")({ toolName: "bash", input: { command: "ls -la && pwd" } }, makeCtx({ hasUI: false }));
    expect(res).toBeUndefined();
  });

  test("blocks Caido sender tools when no UI is available", async () => {
    const { state, makeCtx, handler } = setup();
    const res = await handler("tool_call")(
      { toolName: "caido_send_request", input: { host: "app.acme.test", path: "/health" } },
      makeCtx({ hasUI: false }),
    );
    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("scope_unavailable");
    expect(state.confirms).toHaveLength(0);
  });

  test("prompts for Caido sender tools and allows on confirmation", async () => {
    const { state, makeCtx, handler } = setup();
    const res = await handler("tool_call")(
      { toolName: "caido_send_request", input: { host: "app.acme.test", path: "/health" } },
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(res).toBeUndefined();
    expect(state.confirms).toHaveLength(1);
    expect(state.confirms[0]?.title).toBe("Scope Unavailable");
  });
});

describe("network tools with unknown scope and no UI fail closed", () => {
  test("riftor_http throws scope_unavailable before exec", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_http")("1", { url: "https://app.acme.test/health" }, undefined, undefined, makeCtx({ hasUI: false })),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.execCalls).toHaveLength(0);
    expect(state.confirms).toHaveLength(0);
  });

  test("riftor_recon throws scope_unavailable before exec", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_recon")("2", { task: "headers", target: "app.acme.test" }, undefined, undefined, makeCtx({ hasUI: false })),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.execCalls).toHaveLength(0);
  });

  test("riftor_probe throws scope_unavailable before exec", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_probe")(
        "3",
        { url: "https://app.acme.test/item?id=1", vulnClass: "sqli", param: "id", maxPayloads: 1 },
        undefined,
        undefined,
        makeCtx({ hasUI: false }),
      ),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.execCalls).toHaveLength(0);
  });

  test("riftor_browser navigate throws scope_unavailable before calling the browser action", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_browser")(
        "4",
        { action: "navigate", url: "https://app.acme.test/" },
        undefined,
        undefined,
        makeCtx({ hasUI: false }),
      ),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.fetchCalls.some((u) => u.includes("/browser/action"))).toBe(false);
  });

  test("riftor_burp call without an extractable host still throws scope_unavailable", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_burp")(
        "5b",
        { action: "call", toolName: "send_http1_request", argsJson: JSON.stringify({}) },
        undefined,
        undefined,
        makeCtx({ hasUI: false }),
      ),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.fetchCalls.some((u) => u.includes("/burp/call"))).toBe(false);
  });

  test("riftor_burp call throws scope_unavailable before calling Burp", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_burp")(
        "5",
        { action: "call", toolName: "send_http1_request", argsJson: JSON.stringify({ url: "https://app.acme.test/health" }) },
        undefined,
        undefined,
        makeCtx({ hasUI: false }),
      ),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.fetchCalls.some((u) => u.includes("/burp/call"))).toBe(false);
  });
});

describe("network tools prompt for unknown scope when a UI is available", () => {
  test("riftor_http proceeds after operator confirmation", async () => {
    const { state, makeCtx, tool } = setup();
    const res = await tool("riftor_http")(
      "6",
      { url: "https://app.acme.test/health" },
      undefined,
      undefined,
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(state.confirms).toHaveLength(1);
    expect(state.confirms[0]?.title).toBe("Scope Unavailable");
    expect(state.execCalls).toHaveLength(1);
    expect(res.content[0]?.text).toContain("hello");
  });

  test("riftor_recon proceeds after operator confirmation", async () => {
    const { state, makeCtx, tool } = setup();
    await tool("riftor_recon")(
      "7",
      { task: "headers", target: "app.acme.test" },
      undefined,
      undefined,
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(state.confirms).toHaveLength(1);
    expect(state.execCalls.length).toBeGreaterThan(0);
  });

  test("riftor_probe proceeds after operator confirmation", async () => {
    const { state, makeCtx, tool } = setup();
    await tool("riftor_probe")(
      "8",
      { url: "https://app.acme.test/item?id=1", vulnClass: "sqli", param: "id", maxPayloads: 1 },
      undefined,
      undefined,
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(state.confirms).toHaveLength(1);
    expect(state.execCalls.length).toBeGreaterThan(0);
  });

  test("riftor_browser proceeds after operator confirmation", async () => {
    const { state, makeCtx, tool } = setup();
    await tool("riftor_browser")(
      "9",
      { action: "navigate", url: "https://app.acme.test/" },
      undefined,
      undefined,
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(state.confirms).toHaveLength(1);
    expect(state.fetchCalls.some((u) => u.includes("/browser/action"))).toBe(true);
  });

  test("riftor_burp proceeds after operator confirmation", async () => {
    const { state, makeCtx, tool } = setup();
    await tool("riftor_burp")(
      "10",
      { action: "call", toolName: "send_http1_request", argsJson: JSON.stringify({ url: "https://app.acme.test/health" }) },
      undefined,
      undefined,
      makeCtx({ hasUI: true, confirmResult: true }),
    );
    expect(state.confirms).toHaveLength(1);
    expect(state.fetchCalls.some((u) => u.includes("/burp/call"))).toBe(true);
  });
});

describe("network tools when the operator declines", () => {
  test("riftor_http throws scope_unavailable and does not exec", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_http")("d1", { url: "https://app.acme.test/health" }, undefined, undefined, makeCtx({ hasUI: true, confirmResult: false })),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.confirms).toHaveLength(1);
    expect(state.execCalls).toHaveLength(0);
  });
});

describe("retry, unreadable snapshots, notification, and standalone mode", () => {
  test("retries the snapshot fetch on the next tool call and proceeds once scope is known", async () => {
    const { state, makeCtx, tool } = setup();
    await expect(
      tool("riftor_http")("11", { url: "https://app.acme.test/health" }, undefined, undefined, makeCtx({ hasUI: false })),
    ).rejects.toThrow(/scope_unavailable/);

    state.snapshotMode = "ok";
    const res = await tool("riftor_http")(
      "12",
      { url: "https://app.acme.test/health" },
      undefined,
      undefined,
      makeCtx({ hasUI: false }),
    );
    expect(res.content[0]?.text).toContain("hello");
    expect(state.confirms).toHaveLength(0);
    expect(state.fetchCalls.filter((u) => u.includes("/snapshot")).length).toBeGreaterThanOrEqual(2);
  });

  test("treats an unreadable snapshot response as scope_unavailable", async () => {
    const { state, makeCtx, tool } = setup({ snapshotMode: "unreadable" });
    await expect(
      tool("riftor_http")("13", { url: "https://app.acme.test/health" }, undefined, undefined, makeCtx({ hasUI: false })),
    ).rejects.toThrow(/scope_unavailable/);
    expect(state.execCalls).toHaveLength(0);
  });

  test("surfaces scope_unavailable to the operator once per outage", async () => {
    const { state, makeCtx, handler } = setup();
    const ctx = makeCtx({ hasUI: true });
    await handler("session_start")({}, ctx);
    await handler("session_start")({}, ctx);
    await handler("tool_call")({ toolName: "bash", input: { command: "ls -la" } }, ctx);
    const warnings = () => state.notifies.filter((n) => n.message.includes("scope_unavailable"));
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]?.type).toBe("warning");

    // Recovery caches a usable scope; a later transient failure reuses that
    // cached scope instead of becoming a new scope_unavailable episode.
    state.snapshotMode = "ok";
    await handler("session_start")({}, ctx);
    state.snapshotMode = "fail";
    await handler("session_start")({}, ctx);
    await handler("session_start")({}, ctx);
    expect(warnings()).toHaveLength(1);
  });

  test("riftor_scope reports scope_unavailable instead of 'no scope' while connected but unknown", async () => {
    const { makeCtx, tool } = setup();
    void makeCtx();
    const view = await tool("riftor_scope")("14", { action: "view" });
    expect(view.content[0]?.text).toContain("scope_unavailable");
    const check = await tool("riftor_scope")("15", { action: "check", host: "app.acme.test" });
    expect(check.content[0]?.text).toContain("scope_unavailable");
  });

  test("keeps using the last cached scope on a transient fetch failure", async () => {
    const { state, makeCtx, handler } = setup({ snapshotMode: "ok" });
    const ctx = makeCtx({ hasUI: false });
    await handler("session_start")({}, ctx);

    state.snapshotMode = "fail";
    const blockedRes = await handler("tool_call")(
      { toolName: "bash", input: { command: "curl -s https://evil.outside.test/" } },
      ctx,
    );
    expect(blockedRes?.block).toBe(true);
    expect(blockedRes?.reason).toContain("evil.outside.test");
    expect(blockedRes?.reason).not.toContain("scope_unavailable");

    const allowedRes = await handler("tool_call")(
      { toolName: "bash", input: { command: "curl -s https://app.acme.test/health" } },
      ctx,
    );
    expect(allowedRes).toBeUndefined();
    expect(state.confirms).toHaveLength(0);
  });

  test("standalone mode (no client configured) keeps working without prompts", async () => {
    const { state, makeCtx, handler, tool } = setup({ connected: false });
    const res = await handler("tool_call")(
      { toolName: "bash", input: { command: "curl -s https://app.acme.test/health" } },
      makeCtx({ hasUI: false }),
    );
    expect(res).toBeUndefined();

    const httpRes = await tool("riftor_http")(
      "16",
      { url: "https://app.acme.test/health" },
      undefined,
      undefined,
      makeCtx({ hasUI: false }),
    );
    expect(httpRes.content[0]?.text).toContain("hello");
    expect(state.confirms).toHaveLength(0);
    expect(state.notifies.filter((n) => n.message.includes("scope_unavailable"))).toHaveLength(0);

    const view = await tool("riftor_scope")("17", { action: "view" });
    expect(view.content[0]?.text).toBe("No scope configured.");
  });
});

describe("burp/browser tool deps without the confirmation helper fail closed", () => {
  test("registerBurpTool throws scope_unavailable when isScopeUnknown and no confirmer is wired", async () => {
    let execute: ToolExecute | undefined;
    const burpCalls: string[] = [];
    registerBurpTool({
      pi: {
        registerTool(def) {
          execute = def.execute as ToolExecute;
        },
      },
      client: {
        isConnected: true,
        burpStatus: async () => ({ configured: true, reachable: true, transport: "streamable-http", toolCount: 1 }),
        burpTools: async () => ({ tools: [] }),
        burpCall: async (name: string) => {
          burpCalls.push(name);
          return { result: { ok: true } };
        },
      },
      nonce: "testnonce",
      refreshSnapshot: async () => null,
      assertScopeForHost: () => {},
      isScopeUnknown: () => true,
      wrapUntrusted: (text, n, source) => `<<<RIFTOR_UNTRUSTED_${n} source="${source}">>>\n${text}\n<<<END_RIFTOR_UNTRUSTED_${n}>>>`,
      truncateText: (text) => text,
    });
    await expect(
      execute!("1", {
        action: "call",
        toolName: "send_http1_request",
        argsJson: JSON.stringify({ url: "https://app.acme.test/health" }),
      }),
    ).rejects.toThrow(/scope_unavailable/);
    expect(burpCalls).toHaveLength(0);
  });

  test("registerBrowserTool throws scope_unavailable when getScope is null and no confirmer is wired", async () => {
    let execute: ToolExecute | undefined;
    const actions: Array<Record<string, unknown>> = [];
    registerBrowserTool({
      pi: {
        registerTool(def) {
          execute = def.execute as ToolExecute;
        },
      },
      client: {
        isConnected: true,
        browserAction: async (payload: Record<string, unknown>) => {
          actions.push(payload);
          return { ok: true };
        },
      },
      nonce: "testnonce",
      refreshSnapshot: async () => null,
      getScope: () => null,
      assertScopeForHost: () => {},
      wrapUntrusted: (text, n, source) => `<<<RIFTOR_UNTRUSTED_${n} source="${source}">>>\n${text}\n<<<END_RIFTOR_UNTRUSTED_${n}>>>`,
      truncateText: (text) => text,
    });
    await expect(execute!("2", { action: "navigate", url: "https://app.acme.test/" })).rejects.toThrow(/scope_unavailable/);
    expect(actions).toHaveLength(0);
  });
});
