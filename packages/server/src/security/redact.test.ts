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
    ["/root/.riftor/secrets.json", "/root/.riftor/secrets.json", "LOCAL_PATH"],
    ["/private/var/folders/1t/synthetic/T/riftor/loot.txt", "/private/var/folders/1t/synthetic/T/riftor/loot.txt", "LOCAL_PATH"],
    ["/tmp/riftor-synthetic/creds.txt", "/tmp/riftor-synthetic/creds.txt", "LOCAL_PATH"],
    ["D:\\work\\loot\\creds.txt", "D:\\work\\loot\\creds.txt", "LOCAL_PATH"],
    ["\\\\fileserver\\share\\loot\\creds.txt", "\\\\fileserver\\share\\loot\\creds.txt", "LOCAL_PATH"],
    ["file:///home/operator/loot/secrets.txt", "file:///home/operator/loot/secrets.txt", "LOCAL_PATH"],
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

test("redacts POSIX roots anywhere, Windows drives, UNC shares and file URLs without over-redacting URLs", () => {
  const positives = [
    ["loot saved to /srv/exfil/creds.txt", "/srv/exfil/creds.txt"],
    ["backup /var/backups/riftor.tar", "/var/backups/riftor.tar"],
    ["mounted /Volumes/Loot/creds", "/Volumes/Loot/creds"],
    ["quoted \"C:\\Program Files\\Riftor\\loot file.txt\"", "C:\\Program Files\\Riftor\\loot file.txt"],
    ["escaped \\\\fileserver\\share\\loot\\creds.txt", "\\\\fileserver\\share\\loot\\creds.txt"],
    ["open file:///tmp/operator/loot.txt", "file:///tmp/operator/loot.txt"],
    ["open file://server/share/loot.txt", "file://server/share/loot.txt"],
  ] as const;
  const untouched = [
    "https://app.example.test/home/target",
    "https://cdn.example.test/assets/v1.5.0/app.js",
    "GET /api/v1/orders/SAMPLE-1001 HTTP/1.1",
    "The /admin panel is reachable by any admin user.",
    "Deployed 2026-12-08T10:00:00Z (build 12/08/2026, v1.5.0, 10:00:00)",
    "ssh://cache.internal:6379/0",
    "https://user@target.test/admin",
    "design=modern layout",
    "GET /users/123/profile HTTP/1.1",
    "GET /home/dashboard HTTP/1.1",
    "GET /app/v1/orders HTTP/1.1",
    "GET /data/export HTTP/1.1",
    "GET /login.php HTTP/1.1",
    "GET /.env HTTP/1.1",
    "GET /.git/config HTTP/1.1",
    "GET /robots.txt HTTP/1.1",
    "GET /api/v1/users.json HTTP/1.1",
    '{"redirect":"/users/dashboard","script":"/assets/app.js","endpoint":"/api/v1/orders.json"}',
    "Location: /home/welcome",
    "Path: " + ["/api/v1/accounts", "1234567890", "ProfileViews"].join("/"),
    "Commit: " + ["01234567", "89abcdef", "ABCDEF01", "23456789", "abcdef01"].join(""),
    "Found exposed /etc/passwd via LFI",
  ];
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(positives.map(([value]) => value));
  for (const [index, [, secret]] of positives.entries()) {
    expect(sanitized[index]).not.toContain(secret);
    expect(sanitized[index]).toMatch(/\[REDACTED_LOCAL_PATH_[0-9]+\]/);
  }
  expect(redactor.redact(untouched)).toEqual(untouched);
});

test("redacts URL credentials with an empty username and Azure/SAS key material", () => {
  const fixtures = [
    ["redis://:supersecretpass@cache.internal", "supersecretpass", "PASSWORD"],
    ["mongodb://:obvious-fake-mongo-pass@mongo.internal/db", "obvious-fake-mongo-pass", "PASSWORD"],
    [
      "DefaultEndpointsProtocol=https;AccountName=fixture;AccountKey=ZmFrZUF6dXJlS2V5MTIzNDU2Nzg5MA==;EndpointSuffix=core.windows.net",
      "ZmFrZUF6dXJlS2V5MTIzNDU2Nzg5MA==",
      "API_KEY",
    ],
    ["SharedAccessKey=ZmFrZUF6dXJlU2hhcmVkS2V5MTIzNDU2Nzg5MA==", "ZmFrZUF6dXJlU2hhcmVkS2V5MTIzNDU2Nzg5MA==", "API_KEY"],
    [
      "https://fixture.blob.core.windows.net/c?sv=2022-11-02&sig=ZmFrZVNhc1NpZ25hdHVyZQ%3D%3D&se=2026-01-01",
      "ZmFrZVNhc1NpZ25hdHVyZQ%3D%3D",
      "API_KEY",
    ],
  ] as const;
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(fixtures.map(([value]) => value));
  for (const [index, [, secret, kind]] of fixtures.entries()) {
    expect(sanitized[index]).not.toContain(secret);
    expect(sanitized[index]).toMatch(new RegExp("\\[REDACTED_" + kind + "_[0-9]+\\]"));
  }
});

test("redacts bare cloud key prefixes and unlabelled AWS secret keys", () => {
  const awsSecret = ["AbCd", "0123", "EfGh", "4567", "IjKl", "8901", "MnOp", "2345", "QrSt", "6789"].join("");
  const fixtures = [
    ["GOCSPX-FAKEONLY1234", "GOCSPX-FAKEONLY1234"],
    ["whsec_FAKEONLY1234", "whsec_FAKEONLY1234"],
    ["npm_FAKEONLY1234", "npm_FAKEONLY1234"],
    ["glpat-FAKEONLY1234", "glpat-FAKEONLY1234"],
    ["glpat_FAKEONLY1234", "glpat_FAKEONLY1234"],
    ["the raw key " + awsSecret + " leaked", awsSecret],
  ] as const;
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(fixtures.map(([value]) => value));
  for (const [index, [, secret]] of fixtures.entries()) {
    expect(sanitized[index]).not.toContain(secret);
    expect(sanitized[index]).toMatch(/\[REDACTED_API_KEY_[0-9]+\]/);
  }
});

test("redacts PGP private key blocks and truncated PEM without an END line", () => {
  const pgp = [
    "-----BEGIN PGP PRIVATE KEY BLOCK-----",
    "Version: GnuPG v2",
    "",
    "lQOYBGFUQ0hFRkFLRUtFWU5FVkVSVVNBQkxF",
    "=abcd",
    "-----END PGP PRIVATE KEY BLOCK-----",
  ].join("\n");
  const truncated = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowFAKEONLYTRUNCATEDKEYMATERIAL";
  const redactor = new ReportRedactor();
  const [sanitizedPgp, sanitizedTruncated] = redactor.redact([pgp, truncated]);
  expect(sanitizedPgp).toBe("[REDACTED_PRIVATE_KEY_1]");
  expect(sanitizedTruncated).toBe("[REDACTED_PRIVATE_KEY_2]");
  const publicKey = "-----BEGIN PGP PUBLIC KEY BLOCK-----\nPUBLIC\n-----END PGP PUBLIC KEY BLOCK-----";
  expect(redactor.redact(publicKey)).toBe(publicKey);
});

test("keeps one placeholder per known secret across fields and does not mutate the input", () => {
  const path = "/root/.riftor/secrets.json";
  const original = { markdown: `Evidence at ${path}`, json: [path], sarif: { path } };
  const redactor = new ReportRedactor();
  const sanitized = redactor.redact(original);
  expect(sanitized.markdown).toContain("[REDACTED_LOCAL_PATH_1]");
  expect(sanitized.json[0]).toBe("[REDACTED_LOCAL_PATH_1]");
  expect(sanitized.sarif.path).toBe("[REDACTED_LOCAL_PATH_1]");
  expect(original.markdown).toContain(path);
  expect(redactor.summary).toEqual({ totalReplacements: 3, byCategory: { LOCAL_PATH: 3 } });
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
