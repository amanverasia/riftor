import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AuthPrincipal, ServerWsEvent } from "@riftor/contracts";
import { openDatabase } from "../db/database.ts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { RiftorStores } from "../db/stores.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { ReportRedactor, sensitiveKeyCategory } from "./redact.ts";
import { generateReport, type ReportContext } from "./reports.ts";
import { redactForViewer, redactWsEventForViewer } from "./viewerRedaction.ts";

// Obviously fake, non-live fixtures. Several deliberately do not look like tokens,
// so only their key identifies them as secrets (#196).
const OPAQUE = "opaque-fixture-value";

describe("sensitive key matcher", () => {
  test("matches exact names after normalising case, '-', '_' and camelCase", () => {
    for (const key of [
      "password", "PASSWORD", "passwd", "pwd", "passphrase",
      "secret", "client_secret", "clientSecret", "token", "access_token", "accessToken",
      "refresh_token", "id_token", "auth_token", "Authorization", "proxy-authorization",
      "Proxy-Authorization", "cookie", "Cookie", "set-cookie", "Set-Cookie", "api_key", "apiKey",
      "api-key", "X-Api-Key", "x_api_key", "private_key", "privateKey", "credential", "credentials",
      "sessionid", "session_id", "SESSIONID", "PHPSESSID", "JSESSIONID", "bearer",
      // Compound keys ending in a sensitive word.
      "dbPassword", "DB_PASSWORD", "githubToken", "GITHUB_TOKEN", "shodanApiKey", "aws_secret_access_key",
      "webhook_secret", "sshPrivateKey",
    ]) {
      expect([key, sensitiveKeyCategory(key)]).not.toEqual([key, undefined]);
    }
  });

  test("leaves riftor internal identifiers, metrics and states alone", () => {
    for (const key of [
      "sessionId", "parentSessionId", "authorSessionId", "createdBySessionId", "activeSessionIds",
      "session", "sessions", "auth", "author", "key", "tokens", "tokenCount", "tokens_used",
      "inputTokens", "outputTokens", "maxTokens", "costUsd", "reviewState", "reviewedBy",
    ]) {
      expect([key, sensitiveKeyCategory(key)]).toEqual([key, undefined]);
    }
  });
});

describe("key-aware redaction (#196)", () => {
  test("redacts values identified only by their key", () => {
    const redactor = new ReportRedactor();
    const out = redactor.redact({
      toolInput: { password: "hunter2", user: "fixture-user" },
      headers: { Authorization: OPAQUE, "X-Api-Key": "abc", Accept: "application/json" },
      config: { apiKey: "not-a-pattern", client_secret: "also-not-a-pattern" },
    });
    expect(out.toolInput.password).toBe("[REDACTED_PASSWORD_1]");
    expect(out.toolInput.user).toBe("fixture-user");
    expect(out.headers.Authorization).toBe("[REDACTED_AUTH_TOKEN_1]");
    expect(out.headers["X-Api-Key"]).toBe("[REDACTED_API_KEY_1]");
    expect(out.headers.Accept).toBe("application/json");
    expect(out.config.apiKey).toBe("[REDACTED_API_KEY_2]");
    expect(out.config.client_secret).toBe("[REDACTED_SECRET_1]");
    expect(redactor.summary.totalReplacements).toBe(5);
  });

  test("redacts every string leaf nested below a sensitive key, keeping non-strings", () => {
    const out = new ReportRedactor().redact({
      credentials: { username: "fixture-admin", password: "fixture-pass", mfa: { seed: "fixture-seed" } },
      cookies: [{ name: "sid", value: "fixture-cookie-one" }, "fixture-cookie-two"],
      token: { expiresIn: 3600, valid: true, value: null },
    });
    expect(JSON.stringify(out)).not.toMatch(/fixture-(admin|pass|seed|cookie)/);
    expect(out.credentials.mfa.seed).toMatch(/^\[REDACTED_SECRET_\d+\]$/);
    expect(out.cookies[1]).toMatch(/^\[REDACTED_COOKIE_\d+\]$/);
    expect(out.token).toEqual({ expiresIn: 3600, valid: true, value: null });
  });

  test("redacts name/value header pairs (HAR / Playwright style)", () => {
    const out = new ReportRedactor().redact({
      headers: [
        { name: "Authorization", value: "Opaque fixture" },
        { name: "Accept", value: "text/html" },
        { name: "Set-Cookie", value: "a=b" },
      ],
    });
    expect(out.headers[0]).toEqual({ name: "Authorization", value: "[REDACTED_AUTH_TOKEN_1]" });
    expect(out.headers[1]).toEqual({ name: "Accept", value: "text/html" });
    expect(out.headers[2]).toEqual({ name: "Set-Cookie", value: "[REDACTED_COOKIE_1]" });
  });

  test("is deterministic: the same value gets the same placeholder within one redactor", () => {
    const redactor = new ReportRedactor();
    const out = redactor.redact({
      a: { password: "repeat-fixture-value" },
      b: [{ passwd: "repeat-fixture-value" }],
      prose: "Login used repeat-fixture-value as the password.",
      other: { password: "another-fixture-value" },
    });
    expect(out.a.password).toBe("[REDACTED_PASSWORD_1]");
    expect(out.b[0]!.passwd).toBe("[REDACTED_PASSWORD_1]");
    // Strong (long) key-identified values are also replaced where they recur in text.
    expect(out.prose).toBe("Login used [REDACTED_PASSWORD_1] as the password.");
    expect(out.other.password).toBe("[REDACTED_PASSWORD_2]");
    // A second redactor run on the same input yields the same output.
    expect(new ReportRedactor().redact({
      a: { password: "repeat-fixture-value" },
      b: [{ passwd: "repeat-fixture-value" }],
      prose: "Login used repeat-fixture-value as the password.",
      other: { password: "another-fixture-value" },
    })).toEqual(out);
  });

  test("short key-identified values are only replaced at their key, not in prose", () => {
    const out = new ReportRedactor().redact({ password: "admin", note: "the admin panel" });
    expect(out.password).toBe("[REDACTED_PASSWORD_1]");
    expect(out.note).toBe("the admin panel");
  });

  test("leaves empty, literal and already-masked values alone", () => {
    const input = { password: "", token: "null", secret: "********", apiKey: "[REDACTED_API_KEY_1]" };
    expect(new ReportRedactor().redact(input)).toEqual(input);
  });

  test("never mutates its input", () => {
    const input = { toolInput: { password: "hunter2", nested: [{ token: OPAQUE }] } };
    const snapshot = structuredClone(input);
    const out = new ReportRedactor().redact(input);
    expect(input).toEqual(snapshot);
    expect(out).not.toBe(input);
    expect(out.toolInput.nested[0]!.token).toBe("[REDACTED_AUTH_TOKEN_1]");
  });

  test("keeps riftor's own session ids and usage metrics visible", () => {
    const input = {
      sessionId: "sess_fixture_internal_id",
      parentSessionId: "sess_fixture_parent",
      authorSessionId: "sess_fixture_author",
      session: { id: "sess_fixture_internal_id", status: "running" },
      tokens: { input: 1200, output: 340 },
      inputTokens: 1200,
      outputTokens: 340,
      tokenCount: 1540,
      tokens_used: 1540,
      costUsd: 0.42,
      reviewState: "needs_review",
      auth: "ok",
    };
    expect(new ReportRedactor().redact(input)).toEqual(input);
  });

  test("redacts key/value pairs embedded in strings (forms, query strings, JSON)", () => {
    const fixtures = [
      ["password=hunter2&user=fixture", "hunter2", "PASSWORD"],
      ["user=fixture&pwd=hunter2", "hunter2", "PASSWORD"],
      ['{"password":"hunter2","user":"fixture"}', "hunter2", "PASSWORD"],
      ['{"clientSecret":"opaque-fixture-secret"}', "opaque-fixture-secret", "API_KEY"],
      ["accessToken=opaque-fixture-access&x=1", "opaque-fixture-access", "AUTH_TOKEN"],
      ["dbPassword: hunter2", "hunter2", "PASSWORD"],
    ] as const;
    const out = new ReportRedactor().redact(fixtures.map(([text]) => text));
    for (const [index, [text, secret, category]] of fixtures.entries()) {
      expect([text, out[index]]).not.toEqual([text, expect.stringContaining(secret)]);
      expect(out[index]).toMatch(new RegExp("\\[REDACTED_" + category + "_\\d+\\]"));
      if (text.includes("user=fixture")) expect(out[index]).toContain("user=fixture");
    }
    // Metrics in strings are untouched.
    const metrics = '{"inputTokens":1200,"maxTokens":4096,"tokenCount":5}';
    expect(new ReportRedactor().redact(metrics)).toBe(metrics);
    // Inside text (raw target responses), a camelCase sessionId is a target session and stays redacted.
    expect(new ReportRedactor().redact('{"sessionId":"obvious-fake-target-session"}'))
      .toBe('{"sessionId":"[REDACTED_COOKIE_1]"}');
  });

  test("values nested below a sensitive key are hidden in place, not rewritten everywhere", () => {
    const out = new ReportRedactor().redact({
      state: { cookies: [{ name: "sid", value: "fixture-cookie-one", domain: "target.test", path: "/" }] },
      credentials: { username: "admin@target.test" },
      endpoint: "https://target.test/login",
      contact: "admin@target.test",
    });
    expect(out.state.cookies[0]!.domain).toMatch(/^\[REDACTED_COOKIE_\d+\]$/);
    expect(out.credentials.username).toMatch(/^\[REDACTED_SECRET_\d+\]$/);
    expect(out.endpoint).toBe("https://target.test/login");
    expect(out.contact).toBe("admin@target.test");
  });
});

describe("key-aware redaction reaches viewer projections and report exports", () => {
  const viewer = { role: "viewer" } as AuthPrincipal;

  test("viewer projections of transcripts redact tool inputs by key", () => {
    const messages = [{
      id: "msg_fixture",
      sessionId: "sess_fixture",
      seq: 1,
      role: "assistant",
      kind: "tool_call",
      content: "calling riftor_http",
      toolName: "riftor_http",
      toolInput: { url: "https://target.test/login", body: { password: "hunter2" }, headers: { Authorization: OPAQUE } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }];
    const out = redactForViewer(viewer, { messages });
    expect(JSON.stringify(out)).not.toContain("hunter2");
    expect(JSON.stringify(out)).not.toContain(OPAQUE);
    expect(out.messages[0]!.sessionId).toBe("sess_fixture");
    expect(out.messages[0]!.toolInput.url).toBe("https://target.test/login");
    // Operators see the original.
    expect(redactForViewer({ role: "operator" } as AuthPrincipal, { messages })).toEqual({ messages });
  });

  test("viewer WS events redact by key", () => {
    const event = {
      type: "session.message",
      message: { id: "m", sessionId: "sess_fixture", toolInput: { api_key: OPAQUE } },
    } as unknown as ServerWsEvent;
    const text = JSON.stringify(redactWsEventForViewer(event));
    expect(text).not.toContain(OPAQUE);
    expect(text).toContain("sess_fixture");
  });

  describe("reports", () => {
    let directory: ReturnType<typeof tempDirectory>;
    let stores: RiftorStores;
    let context: ReportContext;

    beforeAll(() => {
      directory = tempDirectory("key-redaction");
      stores = new RiftorStores(openDatabase(":memory:"), directory.path);
      const sample = seedSampleEngagement(stores);
      context = {
        ...sample,
        assets: sample.assets.map((asset, index) => index === 0
          ? { ...asset, metadata: { ...asset.metadata, loginForm: { password: "hunter2-fixture", Authorization: OPAQUE } } }
          : asset),
        methodology: stores.listMethodology(sample.engagement.id),
        chainValid: true,
        reviewFilter: "non_rejected",
      };
    });

    afterAll(() => {
      try {
        stores?.db.close();
      } finally {
        directory?.remove();
      }
    });

    test("JSON export redacts asset metadata by key without touching the input", () => {
      const before = JSON.stringify(context.assets);
      const report = generateReport("json", { ...context, redacted: true, redactor: new ReportRedactor() });
      expect(report).not.toContain("hunter2-fixture");
      expect(report).not.toContain(OPAQUE);
      expect(report).toContain("[REDACTED_PASSWORD_");
      expect(JSON.stringify(context.assets)).toBe(before);
      // Unredacted exports are unchanged.
      expect(generateReport("json", context)).toContain("hunter2-fixture");
    });
  });
});
