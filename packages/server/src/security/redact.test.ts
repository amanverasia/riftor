import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer } from "../index.ts";
import { SAMPLE_JWT, seedSampleEngagement } from "../db/sampleEngagement.ts";
import { ReportRedactor } from "./redact.ts";

test("redacts supported credential classes, quoted cURL flags, and operator paths", () => {
  const fixtures = [
    ["Authorization: Bearer obvious-fake-bearer", "obvious-fake-bearer", "BEARER"],
    ["Proxy-Authorization: Basic ZmFrZTpmYWtl", "ZmFrZTpmYWtl", "BASIC_AUTH"],
    ['{"X-Auth-Token": "obvious-fake-auth"}', "obvious-fake-auth", "AUTH_TOKEN"],
    ['Cookie: AcmeCookie="obvious-fake-cookie"', "obvious-fake-cookie", "COOKIE"],
    ["Set-Cookie: Session=obvious-fake-session; Secure; HttpOnly", "obvious-fake-session", "COOKIE"],
    ["curl -H 'X-Api-Key: obvious-fake-api'", "obvious-fake-api", "API_KEY"],
    ["curl -b 'tenant=obvious-fake-tenant'", "obvious-fake-tenant", "COOKIE"],
    ['curl --cookie "sid=obvious-fake-sid"', "obvious-fake-sid", "COOKIE"],
    ['curl -u "fake-user:fake-password"', "fake-user:fake-password", "BASIC_AUTH"],
    ["token=obvious-fake-query-token&next=fixture", "obvious-fake-query-token", "AUTH_TOKEN"],
    ['{"password":"clearly fake password"}', "clearly fake password", "PASSWORD"],
    [SAMPLE_JWT, SAMPLE_JWT, "JWT"],
    ["fake AWS ID AKIAFAKEFAKEFAKEFAKE", "AKIAFAKEFAKEFAKEFAKE", "API_KEY"],
    ["fake GitHub PAT github_pat_FAKEONLY", "github_pat_FAKEONLY", "API_KEY"],
    ["fake OpenAI key sk-proj-FAKEONLY1234", "sk-proj-FAKEONLY1234", "API_KEY"],
    ["fake Anthropic key sk-ant-FAKEONLY1234", "sk-ant-FAKEONLY1234", "API_KEY"],
    ["fake Slack token xoxb-FAKE-ONLY-1234", "xoxb-FAKE-ONLY-1234", "API_KEY"],
    ["fake Stripe key sk_test_FAKEONLY1234", "sk_test_FAKEONLY1234", "API_KEY"],
    ["-----BEGIN PRIVATE KEY-----\nFAKE-KEY-NEVER-USABLE\n-----END PRIVATE KEY-----", "FAKE-KEY-NEVER-USABLE", "PRIVATE_KEY"],
    ["/Users/sample-operator/synthetic-fixture", "/Users/sample-operator/synthetic-fixture", "LOCAL_PATH"],
    ["/home/sample-operator/synthetic-fixture", "/home/sample-operator/synthetic-fixture", "LOCAL_PATH"],
    ['"C:\\Users\\sample-operator\\file with spaces.txt"', "C:\\Users\\sample-operator\\file with spaces.txt", "LOCAL_PATH"],
  ] as const;

  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(fixtures.map(([value]) => value));
  for (const [index, [, secret, kind]] of fixtures.entries()) {
    expect(sanitized[index]).not.toContain(secret);
    expect(sanitized[index]).toMatch(new RegExp("\\[REDACTED_" + kind + "_[0-9]+\\]"));
  }
  expect(sanitized[4]).toContain("Secure; HttpOnly");
  expect(redactor.summary.totalReplacements).toBe(fixtures.length);
});

test("discovers secrets before replacing bare repeats across nested strings", () => {
  const original = {
    description: "Display fixture: fake-shared-token.",
    steps: ["Label fake-shared-token"],
    request: "AUTHORIZATION: bearer fake-shared-token\r\n",
    endpoint: "https://app.example.test/home/target",
  };
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(original);
  const placeholder = "[REDACTED_BEARER_1]";
  expect(sanitized.description).toContain(placeholder);
  expect(sanitized.steps[0]).toContain(placeholder);
  expect(sanitized.request).toContain(placeholder);
  expect(sanitized.endpoint).toBe(original.endpoint);
  expect(original.request).toContain("fake-shared-token");
  expect(redactor.summary).toEqual({ totalReplacements: 3, byCategory: { BEARER: 3 } });
});

test("redacts short and common values only where they were found", () => {
  const original = {
    login: "POST /login password: admin",
    prose: "The /admin panel is reachable by any admin user.",
    literal: "config password: true; the check returned true",
    typed: "interface Login { password: string } returns a string",
    session: "session_id=1 was reused across finding 1 and step 1",
    cookie: "Cookie: theme=dark; sid=obvious-fake-long-cookie",
    repeat: "Prose mentions obvious-fake-long-cookie and dark mode",
  };
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(original);
  expect(sanitized.login).toBe("POST /login password: [REDACTED_PASSWORD_1]");
  expect(sanitized.prose).toBe(original.prose);
  expect(sanitized.literal).toBe(original.literal);
  expect(sanitized.typed).toBe(original.typed);
  expect(sanitized.session).toBe("session_id=[REDACTED_COOKIE_1] was reused across finding 1 and step 1");
  expect(sanitized.cookie).toBe("Cookie: theme=[REDACTED_COOKIE_2]; sid=[REDACTED_COOKIE_3]");
  expect(sanitized.repeat).toBe("Prose mentions [REDACTED_COOKIE_3] and dark mode");
  expect(redactor.summary).toEqual({ totalReplacements: 5, byCategory: { PASSWORD: 1, COOKIE: 4 } });
});

test("redacts cloud secrets, prefixed keys, Google keys and credentials in URLs", () => {
  // Built at runtime so secret scanners do not flag these invented fixtures.
  const googleKey = ["AIza", "Sy", "FAKE".repeat(8), "0"].join("");
  const awsSecretName = ["AWS", "SECRET", "ACCESS", "KEY"].join("_");
  const fixtures = [
    [awsSecretName + "=fake/aws/secret/FIXTURE+value0000", "fake/aws/secret/FIXTURE+value0000", "API_KEY"],
    ["secret=obvious-fake-secret&next=1", "obvious-fake-secret", "API_KEY"],
    ["DB_PASSWORD=obvious-fake-db-pass", "obvious-fake-db-pass", "PASSWORD"],
    ["GITHUB_TOKEN: obvious-fake-gh-token", "obvious-fake-gh-token", "AUTH_TOKEN"],
    ["maps key " + googleKey + " loaded", googleKey, "API_KEY"],
    [["postgres://fixture", "obvious-fake-db@db.example.test/app"].join(":"), "obvious-fake-db", "PASSWORD"],
    ["GET https://user:pw@target.test/admin", "pw@", "PASSWORD"],
  ] as const;
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(fixtures.map(([value]) => value));
  for (const [index, [, secret, kind]] of fixtures.entries()) {
    expect(sanitized[index]).not.toContain(secret);
    expect(sanitized[index]).toMatch(new RegExp("\\[REDACTED_" + kind + "_[0-9]+\\]"));
  }
  expect(sanitized[6]).toBe("GET https://user:[REDACTED_PASSWORD_3]@target.test/admin");
  expect(redactor.redact("next_token_id=5; the secret sauce; password reset")).toBe(
    "next_token_id=5; the secret sauce; password reset",
  );
});

test("redacts by default on all formats, enforces the viewer opt-out rule, and preserves stored evidence", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "riftor-redaction-http-"));
  const authToken = "local-test-fixture-admin-token";
  const server = await startRiftorServer({ dataDir, host: "127.0.0.1", port: 0, authToken });
  try {
    const sample = seedSampleEngagement(server.stores);
    const viewer = server.stores.createAccessToken({ label: "Fixture viewer", role: "viewer" });
    const operator = server.stores.createAccessToken({ label: "Fixture operator", role: "operator" });
    const path = `/api/engagements/${sample.engagement.id}/report`;
    const get = (query: string, token: string) => fetch(server.url + path + query, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect((await get("?redacted=false", viewer.rawToken)).status).toBe(403);
    expect((await get("?reviewFilter=invalid", operator.rawToken)).status).toBe(400);
    for (const format of ["markdown", "hackerone", "json", "sarif"]) {
      const res = await get(`?format=${format}`, viewer.rawToken);
      expect(res.status).toBe(200);
      const report = await res.json() as {
        content: string;
        redacted: boolean;
        redactionSummary: { totalReplacements: number };
      };
      expect(report.redacted).toBe(true);
      expect(report.redactionSummary.totalReplacements).toBeGreaterThan(0);
      expect(report.content).not.toContain("rft_fake_bearer_token_1234567890");
      expect(report.content).not.toContain("riftor_sample_cookie_9f8e7d6c");
      expect(report.content).not.toContain("sk_test_fake_riftor_key_0001");
      expect(report.content).not.toContain("/Users/sample-operator");
      expect(report.content).not.toContain(SAMPLE_JWT);
      expect(report.content).toContain("[REDACTED_BEARER_1]");
      if (format === "json" || format === "sarif") expect(() => JSON.parse(report.content)).not.toThrow();
    }
    const raw = await (await get("?redacted=false", operator.rawToken)).json() as { content: string; redacted: boolean };
    expect(raw.redacted).toBe(false);
    expect(raw.content).toContain("rft_fake_bearer_token_1234567890");
    expect(server.stores.listEvidence(sample.engagement.id)).toEqual(sample.evidence);
    expect(server.stores.listFindings(sample.engagement.id)).toEqual(sample.findings);
    expect(server.stores.verifyEvidenceChain(sample.engagement.id)).toEqual({ valid: true, count: 5 });
  } finally {
    server.stop();
  }
}, 20000);
