import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apiRequest,
  fetchTranscript,
  friendlyConnectionError,
  normalizeBaseUrl,
  readAuthTokenFromConfig,
  resolveClientTarget,
} from "./client.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "riftor-cli-client-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(content: unknown): string {
  const dataDir = join(dir, ".riftor");
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, "config.json");
  writeFileSync(path, JSON.stringify(content), "utf8");
  return path;
}

describe("normalizeBaseUrl", () => {
  test("adds a scheme and strips trailing slashes", () => {
    expect(normalizeBaseUrl("127.0.0.1:4777/")).toBe("http://127.0.0.1:4777");
    expect(normalizeBaseUrl("https://riftor.example.ts.net///")).toBe("https://riftor.example.ts.net");
  });
});

describe("resolveClientTarget", () => {
  test("uses defaults without creating the data dir or config file", () => {
    const target = resolveClientTarget({ flags: {}, env: {}, home: dir });
    expect(target.baseUrl).toBe("http://127.0.0.1:4777");
    expect(target.token).toBe("");
    expect(target.timeoutMs).toBe(15_000);
    expect(existsSync(join(dir, ".riftor"))).toBe(false);
  });

  test("reads an existing auth token but never rewrites it", () => {
    const path = writeConfig({ authToken: "abc123" });
    const target = resolveClientTarget({ flags: {}, env: {}, home: dir });
    expect(target.token).toBe("abc123");
    expect(existsSync(path)).toBe(true);
  });

  test("explicit flags and environment beat the config file", () => {
    writeConfig({ authToken: "from-config" });
    const target = resolveClientTarget({
      flags: { token: "from-flag", url: "http://example.test:9999/", timeout: "2.5" },
      env: { RIFTOR_AUTH_TOKEN: "from-env" },
      home: dir,
    });
    expect(target.token).toBe("from-flag");
    expect(target.baseUrl).toBe("http://example.test:9999");
    expect(target.timeoutMs).toBe(2500);
  });

  test("maps 0.0.0.0 to loopback and honours RIFTOR_PORT", () => {
    const target = resolveClientTarget({
      flags: { host: "0.0.0.0" },
      env: { RIFTOR_PORT: "5000" },
      home: dir,
    });
    expect(target.baseUrl).toBe("http://127.0.0.1:5000");
  });

  test("rejects a corrupt config with an actionable message", () => {
    const dataDir = join(dir, ".riftor");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), "{not json", "utf8");
    expect(() => resolveClientTarget({ flags: {}, env: {}, home: dir })).toThrow(/not valid JSON[\s\S]*mint a new token/);
  });

  test("rejects a config without an authToken", () => {
    writeConfig({ other: true });
    expect(() => readAuthTokenFromConfig(join(dir, ".riftor"))).toThrow(/missing a non-empty "authToken"/);
  });
});

describe("friendlyConnectionError", () => {
  test("explains connection refused and points at riftor start", () => {
    const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    const message = friendlyConnectionError("http://127.0.0.1:4777", err);
    expect(message).toContain("connection refused");
    expect(message).toContain("Is the control plane running?");
    expect(message).toContain("riftor start");
  });

  test("recognises Bun's ConnectionRefused code", () => {
    const err = Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), {
      code: "ConnectionRefused",
    });
    expect(friendlyConnectionError("http://127.0.0.1:4777", err)).toContain("connection refused");
  });

  test("explains timeouts with the configured limit", () => {
    const err = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
    const message = friendlyConnectionError("http://127.0.0.1:4777", err, 2500);
    expect(message).toContain("timed out after 3s");
    expect(message).toContain("--timeout");
  });

  test("explains DNS failures", () => {
    const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    expect(friendlyConnectionError("http://nope.invalid:4777", err)).toContain("Cannot resolve");
  });

  test("falls back to the raw detail for unknown errors", () => {
    expect(friendlyConnectionError("http://127.0.0.1:4777", new Error("boom"))).toContain("boom");
  });
});

describe("fetchTranscript", () => {
  test("follows the cursor and returns the whole transcript in order", async () => {
    const requested: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        requested.push(`${url.pathname}${url.search}`);
        const end = Number(url.searchParams.get("before") ?? 6);
        const messages = [end - 2, end - 1].filter((seq) => seq > 0).map((seq) => ({ seq }));
        return Response.json({ messages, nextBefore: end > 3 ? end - 2 : undefined });
      },
    });
    try {
      const conn = { baseUrl: `http://127.0.0.1:${server.port}`, token: "test-token", timeoutMs: 1000 };
      const transcript = await fetchTranscript(conn, "ses/1");
      expect(transcript.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5]);
      const path = "/api/sessions/ses%2F1/messages?limit=1000";
      expect(requested).toEqual([path, `${path}&before=4`, `${path}&before=2`]);
    } finally {
      server.stop(true);
    }
  });
});

describe("apiRequest", () => {
  test("times out by default on slow requests but allows disabling the timeout for long prompts", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise((r) => setTimeout(r, 80));
        return Response.json({ ok: true });
      },
    });
    try {
      const conn = { baseUrl: `http://127.0.0.1:${server.port}`, token: "test-token", timeoutMs: 25 };
      await expect(apiRequest(conn, "POST", "/api/sessions/s1/prompt", { message: "hi" })).rejects.toThrow(
        /timed out/,
      );
      const res = await apiRequest<{ ok: boolean }>(
        conn,
        "POST",
        "/api/sessions/s1/prompt",
        { message: "hi" },
        { timeoutMs: null },
      );
      expect(res.ok).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("machines add accepts --no-auth and forwards checkAuth=false", async () => {
    let readinessBody: unknown;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/machines" && req.method === "POST") {
          return Response.json({
            machine: { id: "mch_1", sshTarget: "op@10.0.0.5" },
          });
        }
        if (url.pathname === "/api/machines/mch_1/readiness" && req.method === "POST") {
          readinessBody = await req.json();
          return Response.json({
            machine: { id: "mch_1", capabilities: { os: "linux", isKali: false } },
            readiness: {
              status: "ready",
              online: true,
              providers: [],
              tools: { ok: [], broken: [] },
              issues: [],
            },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const proc = Bun.spawn(
        [
          process.execPath,
          "run",
          join(import.meta.dir, "index.ts"),
          "machines",
          "add",
          "kali",
          "--ssh",
          "op@10.0.0.5",
          "--no-auth",
          "--url",
          `http://127.0.0.1:${server.port}`,
          "--token",
          "test-token",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(readinessBody).toEqual({ checkAuth: false });
    } finally {
      server.stop(true);
    }
  });

  test("machines add --ssh-port is the SSH port, --port stays the control plane", async () => {
    const addBodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/machines" && req.method === "POST") {
          addBodies.push((await req.json()) as Record<string, unknown>);
          return Response.json({ machine: { id: "mch_1", sshTarget: "op@10.0.0.5" } });
        }
        if (url.pathname === "/api/machines/mch_1/readiness" && req.method === "POST") {
          return Response.json({
            machine: { id: "mch_1", capabilities: { os: "linux", isKali: false } },
            readiness: { status: "ready", online: true, providers: [], tools: { ok: [], broken: [] }, issues: [] },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    const add = async (extra: string[]) => {
      const proc = Bun.spawn(
        [
          process.execPath,
          "run",
          join(import.meta.dir, "index.ts"),
          "machines",
          "add",
          "kali",
          "--ssh",
          "op@10.0.0.5",
          "--no-auth",
          // Control-plane port only; must not leak into the SSH port.
          "--port",
          String(server.port),
          "--token",
          "test-token",
          ...extra,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await proc.exited).toBe(0);
    };
    try {
      await add(["--ssh-port", "2222"]);
      await add([]);
      expect(addBodies.map((b) => b.sshPort)).toEqual([2222, 22]);
    } finally {
      server.stop(true);
    }
  });
});
