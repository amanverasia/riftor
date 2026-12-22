import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { evaluateScopeHost, type Scope } from "@riftor/contracts";
import {
  buildScopedCurlCommand,
  isRedirectStatus,
  parseCurlRedirectMeta,
  planRedirectHop,
  type ScopedHttpRequest,
} from "./index.ts";
import riftorExtension from "./index.ts";

const scope: Scope = {
  target: "*.acme.test",
  inScope: ["*.acme.test"],
  outOfScope: ["payments.acme.test"],
  mode: "strict",
};

function assertInScope(host: string): void {
  const res = evaluateScopeHost(host, scope);
  if (res.verdict === "out_of_scope" || (res.verdict === "unlisted" && scope.mode === "strict")) {
    throw new Error(`BLOCKED: ${res.message}`);
  }
}

function request(overrides: Partial<ScopedHttpRequest> = {}): ScopedHttpRequest {
  return {
    url: "https://app.acme.test/api/login",
    method: "POST",
    headers: [
      "Authorization: Bearer secret",
      "Cookie: sid=abc",
      "X-Api-Key: key-123",
      "Accept: application/json",
      "Content-Type: application/json",
    ],
    body: '{"user":"admin"}',
    cookie: "sid=abc",
    ...overrides,
  };
}

describe("planRedirectHop", () => {
  test("blocks a redirect from an in-scope host to an out-of-scope host", () => {
    expect(() => planRedirectHop(request(), 302, "https://evil.outside.test/collect", assertInScope)).toThrow(/BLOCKED/);
  });

  test("blocks a redirect to an explicitly out-of-scope host", () => {
    expect(() => planRedirectHop(request(), 307, "https://payments.acme.test/checkout", assertInScope)).toThrow(/BLOCKED/);
  });

  test("allows an in-scope redirect and keeps method, body, headers and cookie on the same host", () => {
    const next = planRedirectHop(request(), 307, "https://app.acme.test/api/continue", assertInScope);
    expect(next).not.toBeNull();
    expect(next!.url).toBe("https://app.acme.test/api/continue");
    expect(next!.method).toBe("POST");
    expect(next!.body).toBe('{"user":"admin"}');
    expect(next!.headers).toContain("Authorization: Bearer secret");
    expect(next!.headers).toContain("Cookie: sid=abc");
    expect(next!.cookie).toBe("sid=abc");
  });

  test("strips credentials, cookies and body when the redirect crosses hosts", () => {
    const next = planRedirectHop(request(), 307, "https://cdn.acme.test/upload", assertInScope);
    expect(next).not.toBeNull();
    expect(next!.url).toBe("https://cdn.acme.test/upload");
    expect(next!.headers).toContain("Accept: application/json");
    expect(next!.headers.some((h) => /^authorization:/i.test(h))).toBe(false);
    expect(next!.headers.some((h) => /^cookie:/i.test(h))).toBe(false);
    expect(next!.headers.some((h) => /^x-api-key:/i.test(h))).toBe(false);
    expect(next!.headers.some((h) => /^content-type:/i.test(h))).toBe(false);
    expect(next!.body).toBeUndefined();
    expect(next!.cookie).toBeUndefined();
  });

  test("downgrades 303 (and 301/302 after POST) to GET without a body", () => {
    for (const status of [301, 302, 303]) {
      const next = planRedirectHop(request(), status, "/next", assertInScope);
      expect(next!.method).toBe("GET");
      expect(next!.body).toBeUndefined();
      expect(next!.headers.some((h) => /^content-type:/i.test(h))).toBe(false);
    }
  });

  test("keeps PUT and its body on a same-host 308", () => {
    const next = planRedirectHop(request({ method: "PUT" }), 308, "/next", assertInScope);
    expect(next!.method).toBe("PUT");
    expect(next!.body).toBe('{"user":"admin"}');
  });

  test("resolves a relative Location against the current URL", () => {
    const next = planRedirectHop(request(), 302, "/login?next=1", assertInScope);
    expect(next!.url).toBe("https://app.acme.test/login?next=1");
  });

  test("returns null for non-redirects, missing Location, and non-http(s) targets", () => {
    expect(planRedirectHop(request(), 200, "https://app.acme.test/", assertInScope)).toBeNull();
    expect(planRedirectHop(request(), 302, null, assertInScope)).toBeNull();
    expect(planRedirectHop(request(), 302, "file:///etc/passwd", assertInScope)).toBeNull();
  });
});

describe("parseCurlRedirectMeta", () => {
  test("reads the curl trailer and lets the real marker win over look-alikes in the body", () => {
    const output = [
      "HTTP/2 302",
      "location: https://app.acme.test/after",
      "",
      "---RIFTOR_REDIRECT_URL:https://evil.outside.test/forged---",
      "",
      "---RIFTOR_HTTP_CODE:302---",
      "---RIFTOR_REDIRECT_URL:https://app.acme.test/after---",
      "---RIFTOR_TIME_TOTAL:0.123---",
    ].join("\n");
    expect(parseCurlRedirectMeta(output)).toEqual({
      status: 302,
      redirectUrl: "https://app.acme.test/after",
    });
  });

  test("returns nulls when the trailer is absent", () => {
    expect(parseCurlRedirectMeta("plain body")).toEqual({ status: null, redirectUrl: null });
  });
});

describe("buildScopedCurlCommand", () => {
  test("builds a single-hop curl command that never follows redirects", () => {
    const cmd = buildScopedCurlCommand(request(), { insecure: true });
    expect(cmd).not.toMatch(/(^|\s)-L(\s|$)/);
    expect(cmd).toContain("-H 'Authorization: Bearer secret'");
    expect(cmd).toContain("-b 'sid=abc'");
    expect(cmd).toContain(`--data-raw '{"user":"admin"}'`);
    expect(cmd).toContain(" -k");
    expect(cmd).toContain("'https://app.acme.test/api/login'");
  });
});

describe("isRedirectStatus", () => {
  test("accepts only the redirect statuses curl can follow", () => {
    for (const status of [301, 302, 303, 307, 308]) expect(isRedirectStatus(status)).toBe(true);
    for (const status of [200, 201, 304, 400, 401, 500]) expect(isRedirectStatus(status)).toBe(false);
  });
});

// --- Tool-level wiring: the loop must actually walk hops and sanitize them ---

interface FakeExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function curlHop(status: number, redirectUrl = ""): FakeExecResult {
  const lines = [`HTTP/2 ${status}`];
  if (redirectUrl) lines.push(`location: ${redirectUrl}`);
  lines.push(
    "",
    `---RIFTOR_HTTP_CODE:${status}---`,
    `---RIFTOR_REDIRECT_URL:${redirectUrl}---`,
    "---RIFTOR_TIME_TOTAL:0.050---",
  );
  return { stdout: lines.join("\n"), stderr: "", code: 0 };
}

type HttpExecute = (
  id: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }>;

function setupHttpTool(respond: (command: string) => FakeExecResult): { execute: HttpExecute; commands: string[] } {
  const tools = new Map<string, { execute: HttpExecute }>();
  const commands: string[] = [];
  riftorExtension({
    on() {},
    registerCommand() {},
    registerTool(def: { name: string; execute: HttpExecute }) {
      tools.set(def.name, def);
    },
    async exec(_cmd: string, args: string[]) {
      const command = args[args.length - 1] ?? "";
      commands.push(command);
      return respond(command);
    },
  } as never);
  const tool = tools.get("riftor_http");
  if (!tool) throw new Error("riftor_http was not registered");
  return { execute: tool.execute, commands };
}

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

describe("riftor_http redirect loop", () => {
  test("makes a single request and never passes -L when followRedirects is false", async () => {
    const { execute, commands } = setupHttpTool(() => curlHop(302, "https://app.acme.test/login"));
    await execute("http-1", { url: "https://app.acme.test/start", followRedirects: false });
    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toMatch(/(^|\s)-L(\s|$)/);
  });

  test("follows an in-scope redirect and strips credentials, cookie and body across hosts", async () => {
    const { execute, commands } = setupHttpTool((command) =>
      command.includes("app.acme.test/start") ? curlHop(307, "https://cdn.acme.test/upload") : curlHop(200),
    );
    const res = await execute("http-2", {
      url: "https://app.acme.test/start",
      method: "POST",
      headers: ["Authorization: Bearer secret", "Accept: application/json"],
      body: "secret-body",
      cookie: "sid=abc",
      followRedirects: true,
    });
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain("'https://cdn.acme.test/upload'");
    expect(commands[1]).not.toContain("Authorization");
    expect(commands[1]).not.toContain("sid=abc");
    expect(commands[1]).not.toContain("secret-body");
    expect(commands[1]).toContain("Accept: application/json");
    expect(res.details?.redirects).toBe(1);
  });

  test("keeps credentials and body on a same-host redirect", async () => {
    const { execute, commands } = setupHttpTool((command) =>
      command.includes("app.acme.test/start") ? curlHop(307, "https://app.acme.test/continue") : curlHop(200),
    );
    await execute("http-3", {
      url: "https://app.acme.test/start",
      method: "POST",
      headers: ["Authorization: Bearer secret"],
      body: "payload",
      followRedirects: true,
    });
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain("Authorization: Bearer secret");
    expect(commands[1]).toContain("payload");
  });
});
