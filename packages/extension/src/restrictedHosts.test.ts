import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { evaluateScopeHost, type HostAddressResolver, type Scope } from "@riftor/contracts";
import { registerBrowserTool } from "./browserTool.ts";
import riftorExtension from "./index.ts";

// ── riftor_browser: literal + resolved private-host gate ─────────────────────

const flexibleScope: Scope = {
  target: "*.acme.test",
  inScope: ["*.acme.test"],
  outOfScope: ["payments.acme.test"],
  mode: "flexible",
};

type BrowserExecute = (
  id: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: unknown,
  ctx?: unknown,
) => Promise<any>;

function setupBrowserTool(opts: {
  scope: Scope | null;
  resolver: HostAddressResolver;
}) {
  let execute: BrowserExecute | undefined;
  const calls: Array<Record<string, unknown>> = [];
  registerBrowserTool({
    pi: {
      registerTool(def) {
        execute = def.execute as BrowserExecute;
      },
    },
    client: {
      isConnected: true,
      browserAction: async (payload) => {
        calls.push(payload);
        return {
          ok: true,
          context: { contextId: "bctx_1", url: String(payload.url ?? "") },
          snapshot: { url: String(payload.url ?? ""), title: "T", textExcerpt: "hi" },
        };
      },
    },
    nonce: "testnonce",
    refreshSnapshot: async () => null,
    getScope: () => opts.scope,
    resolveHostAddresses: opts.resolver,
    // Mimics the factory's verdict assert (out-of-scope / strict-unlisted only);
    // the private-host decision under test lives in browserTool itself.
    assertScopeForHost: (host) => {
      if (!opts.scope) return;
      const res = evaluateScopeHost(host, opts.scope);
      if (res.verdict === "out_of_scope" || (res.verdict === "unlisted" && opts.scope.mode === "strict")) {
        throw new Error(`BLOCKED: ${res.message}`);
      }
    },
    // Standalone (scope: null) means "no control plane scope to fetch", not
    // scope_unavailable; the factory's real unknown-scope gate is covered in
    // scopeUnavailable.test.ts.
    requireScopeKnownOrConfirmed: async () => false,
    wrapUntrusted: (text, n, source) => `<<<RIFTOR_UNTRUSTED_${n} source="${source}">>>\n${text}\n<<<END_RIFTOR_UNTRUSTED_${n}>>>`,
    truncateText: (text) => text,
  });
  return { execute: execute!, calls };
}

const rebindingResolver: HostAddressResolver = async (hostname) =>
  hostname === "sneaky.acme.test" ? ["127.0.0.1"] : ["93.184.215.14"];

describe("riftor_browser private-host gate (#132)", () => {
  test("blocks a flexible-scope navigation whose hostname resolves to loopback (rebinding)", async () => {
    const { execute, calls } = setupBrowserTool({ scope: flexibleScope, resolver: rebindingResolver });
    await expect(execute("1", { action: "navigate", url: "https://sneaky.acme.test/" })).rejects.toThrow(/BLOCKED/);
    expect(calls).toHaveLength(0);
  });

  test("blocks literals the old extension copy missed: CGNAT, metadata names, fec0::/10", async () => {
    const { execute, calls } = setupBrowserTool({ scope: flexibleScope, resolver: rebindingResolver });
    for (const url of [
      "http://100.64.0.1:4777/",
      "http://100.100.100.200/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[fec0::1]/",
      "http://[fd00:ec2::254]/latest/meta-data/",
    ]) {
      await expect(execute("2", { action: "navigate", url }), url).rejects.toThrow(/BLOCKED/);
    }
    expect(calls).toHaveLength(0);
  });

  test("allows the rebinding hostname when 127.0.0.0/8 is explicitly in-scope, and public resolutions", async () => {
    const labScope: Scope = { ...flexibleScope, inScope: ["*.acme.test", "127.0.0.0/8"] };
    const lab = setupBrowserTool({ scope: labScope, resolver: rebindingResolver });
    await lab.execute("3", { action: "navigate", url: "https://sneaky.acme.test/" });
    expect(lab.calls).toHaveLength(1);

    const pub = setupBrowserTool({ scope: flexibleScope, resolver: rebindingResolver });
    await pub.execute("4", { action: "navigate", url: "https://app.acme.test/" });
    expect(pub.calls).toHaveLength(1);
  });

  test("standalone (no scope) prompts with a UI and allows headless instead of crashing", async () => {
    const declined = setupBrowserTool({ scope: null, resolver: rebindingResolver });
    const noCtx = { hasUI: true, ui: { confirm: async () => false, notify: () => {} } };
    await expect(
      declined.execute("5", { action: "navigate", url: "http://127.0.0.1:8080/" }, undefined, undefined, noCtx),
    ).rejects.toThrow(/BLOCKED/);
    expect(declined.calls).toHaveLength(0);

    const approved = setupBrowserTool({ scope: null, resolver: rebindingResolver });
    const yesCtx = { hasUI: true, ui: { confirm: async () => true, notify: () => {} } };
    await approved.execute("6", { action: "navigate", url: "http://127.0.0.1:8080/" }, undefined, undefined, yesCtx);
    expect(approved.calls).toHaveLength(1);

    const headless = setupBrowserTool({ scope: null, resolver: rebindingResolver });
    await headless.execute("7", { action: "navigate", url: "http://127.0.0.1:8080/" });
    expect(headless.calls).toHaveLength(1);
  });
});

// ── Extension tool_call bash gate + riftor_http gate (standalone) ────────────

const CLIENT_ENV_KEYS = ["RIFTOR_API_URL", "RIFTOR_SESSION_TOKEN", "RIFTOR_ENGAGEMENT_ID", "RIFTOR_SESSION_ID"] as const;
const savedEnv = new Map<string, string | undefined>();

beforeAll(() => {
  for (const key of CLIENT_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterAll(() => {
  for (const key of CLIENT_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type ToolCallHandler = (event: any, ctx: any) => Promise<{ block: boolean; reason: string } | undefined>;
type AnyExecute = (
  id: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: unknown,
  ctx?: unknown,
) => Promise<any>;

function setupExtension(resolver: HostAddressResolver) {
  const handlers = new Map<string, ToolCallHandler>();
  const tools = new Map<string, { execute: AnyExecute }>();
  const execCommands: string[] = [];
  riftorExtension(
    {
      on(event: string, handler: ToolCallHandler) {
        handlers.set(event, handler);
      },
      registerCommand() {},
      registerTool(def: { name: string; execute: AnyExecute }) {
        tools.set(def.name, def);
      },
      async exec(_cmd: string, args: string[]) {
        execCommands.push(args[args.length - 1] ?? "");
        return {
          stdout: "HTTP/2 200\n\n---RIFTOR_HTTP_CODE:200---\n---RIFTOR_REDIRECT_URL:---\n---RIFTOR_TIME_TOTAL:0.010---",
          stderr: "",
          code: 0,
        };
      },
    } as never,
    { resolveHostAddresses: resolver },
  );
  const toolCall = handlers.get("tool_call");
  if (!toolCall) throw new Error("tool_call handler was not registered");
  return { toolCall, tools, execCommands };
}

const uiCtx = (confirm: () => Promise<boolean>) => ({
  hasUI: true,
  ui: { confirm, notify: () => {} },
});

describe("bash gate private hosts (#132)", () => {
  const resolver: HostAddressResolver = async (hostname) =>
    hostname === "sneaky.example.test" ? ["169.254.169.254"] : ["93.184.215.14"];

  test("prompts and blocks a loopback curl in standalone mode when the operator declines (no loopback exemption)", async () => {
    const { toolCall } = setupExtension(resolver);
    const result = await toolCall(
      { toolName: "bash", input: { command: "curl -s http://127.0.0.1:8080/admin" } },
      uiCtx(async () => false),
    );
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("127.0.0.1");
  });

  test("allows the same command when the operator confirms", async () => {
    const { toolCall } = setupExtension(resolver);
    const result = await toolCall(
      { toolName: "bash", input: { command: "curl -s http://127.0.0.1:8080/admin" } },
      uiCtx(async () => true),
    );
    expect(result).toBeUndefined();
  });

  test("blocks a hostname that resolves to the cloud metadata address when declined", async () => {
    const { toolCall } = setupExtension(resolver);
    const result = await toolCall(
      { toolName: "bash", input: { command: "curl -s https://sneaky.example.test/latest/meta-data/" } },
      uiCtx(async () => false),
    );
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("169.254.169.254");
  });

  test("allows headless standalone loopback commands (keep working) and public hosts", async () => {
    const { toolCall } = setupExtension(resolver);
    const headless = { hasUI: false, ui: { confirm: async () => false, notify: () => {} } };
    expect(
      await toolCall({ toolName: "bash", input: { command: "curl -s http://localhost:3000/health" } }, headless),
    ).toBeUndefined();
    expect(
      await toolCall({ toolName: "bash", input: { command: "curl -s https://example.com/" } }, uiCtx(async () => false)),
    ).toBeUndefined();
  });
});

describe("riftor_http private-host gate (#132)", () => {
  const resolver: HostAddressResolver = async (hostname) =>
    hostname === "sneaky.example.test" ? ["127.0.0.1"] : ["93.184.215.14"];

  test("blocks a loopback URL before exec when the operator declines", async () => {
    const { tools, execCommands } = setupExtension(resolver);
    const http = tools.get("riftor_http");
    if (!http) throw new Error("riftor_http was not registered");
    await expect(
      http.execute("h1", { url: "http://127.0.0.1:9876/" }, undefined, undefined, uiCtx(async () => false)),
    ).rejects.toThrow(/BLOCKED/);
    expect(execCommands).toHaveLength(0);
  });

  test("blocks a hostname resolving to loopback when declined; allows when confirmed", async () => {
    const declined = setupExtension(resolver);
    const httpDeclined = declined.tools.get("riftor_http")!;
    await expect(
      httpDeclined.execute("h2", { url: "https://sneaky.example.test/" }, undefined, undefined, uiCtx(async () => false)),
    ).rejects.toThrow(/BLOCKED/);
    expect(declined.execCommands).toHaveLength(0);

    const approved = setupExtension(resolver);
    const httpApproved = approved.tools.get("riftor_http")!;
    await httpApproved.execute("h3", { url: "https://sneaky.example.test/" }, undefined, undefined, uiCtx(async () => true));
    expect(approved.execCommands).toHaveLength(1);
  });

  test("standalone headless requests still execute", async () => {
    const { tools, execCommands } = setupExtension(resolver);
    const http = tools.get("riftor_http")!;
    await http.execute("h4", { url: "http://127.0.0.1:8080/" });
    expect(execCommands).toHaveLength(1);
  });
});
