import { describe, expect, test } from "bun:test";
import { ReportRedactor } from "./redact.ts";
import { parseScopeText } from "./scopeParser.ts";

/** A target writes the responses that end up in reports, so it must not be able to stall or break them. */
describe("redaction of hostile and very large text", () => {
  const hostile: Record<string, (length: number) => string> = {
    "dots inside a password": (n) => `password=${".".repeat(n)}x`,
    "commas inside a cookie": (n) => `Cookie: a=${",".repeat(n)}x`,
    "dots inside a path": (n) => `/home/user/${".".repeat(n)}x`,
    ...Object.fromEntries(
      ["a-", "a.", "a_", "eyJa-", "eyJa.b-", "sk-aaaaaaaa-", "/home/u ", "authorization:", "x-api-key:", "set-cookie: ", "cookie: a=1 ", "cookie: a=1; b=2 ", "authorization: digest ", "x://y:z"]
        .map((unit) => [`${JSON.stringify(unit)} repeated`, (n: number) => unit.repeat(Math.ceil(n / unit.length))]),
    ),
  };

  test.each(Object.keys(hostile))("%s", (name) => {
    const body = hostile[name]!(200_000);
    const start = performance.now();
    new ReportRedactor().redact({ body });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("a report with tens of thousands of different secrets", () => {
    const token = (i: number) => `tok${i.toString(36).padStart(8, "0")}`;
    const pages = Array.from({ length: 1_000 }, (_, page) =>
      Array.from({ length: 50 }, (_, link) => `<a href="/post?token=${token(page * 50 + link)}">Read more</a>`).join("\n"),
    );
    const start = performance.now();
    const output = new ReportRedactor().redact({ pages, note: `seen again: ${token(0)} and ${token(49_999)}` });
    expect(performance.now() - start).toBeLessThan(4_000);
    expect(JSON.stringify(output)).not.toContain("tok0");
    expect(output.note).toMatch(/^seen again: \[REDACTED_AUTH_TOKEN_1\] and \[REDACTED_AUTH_TOKEN_50000\]$/);
  });

  test("scope text", () => {
    const start = performance.now();
    const line = "0.".repeat(100_000);
    expect(parseScopeText(`api.example.com\n${line}\n${"a-".repeat(100_000)}\n*.example.org, 10.0.0.0/24`)).toEqual({
      inScope: ["api.example.com", "*.example.org", "10.0.0.0/24"],
      outOfScope: [],
    });
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("what redaction finds", () => {
  const redact = (body: string) => new ReportRedactor().redact({ body }).body;

  test("the value of a cookie, also when its name is the same", () => {
    expect(redact("Cookie: admin=admin; a=a")).toBe("Cookie: admin=[REDACTED_COOKIE_1]; a=[REDACTED_COOKIE_2]");
    expect(redact("curl -b 'a=a' https://x.test")).toBe("curl -b 'a=[REDACTED_COOKIE_1]' https://x.test");
    expect(redact("Authorization: Basic Basic")).toBe("Authorization: Basic [REDACTED_BASIC_AUTH_1]");
  });

  test("names that start with an underscore", () => {
    expect(redact("_token=abcdef123456&_csrf_token=fedcba654321")).toBe("_token=[REDACTED_AUTH_TOKEN_1]&_csrf_token=[REDACTED_AUTH_TOKEN_2]");
  });

  test("several headers on one line, with and without balanced quotes", () => {
    expect(redact("cookie: a=abcdefgh1; b=abcdefgh2 cookie: c=abcdefgh3; d=abcdefgh4")).not.toContain("abcdefgh");
    expect(redact(`"cookie":x=", Cookie: sid=abcdefgh1; uu="abcdefgh2"`)).not.toContain("abcdefgh");
    expect(redact("authorization:x-api-key:abcdefgh1 then abcdefgh1")).not.toContain("abcdefgh");
    expect(redact(`${"set-cookie: s=abcdefgh0 ".repeat(12)}cookie: a=abcdefgh1; b=abcdefgh2`)).not.toContain("abcdefgh");
  });

  test("a long secret everywhere, but not inside a longer word", () => {
    const secret = Array.from({ length: 40 }, (_, i) => `part${i}`).join("-");
    const output = new ReportRedactor().redact({ password: secret, body: `(${secret}) x${secret} ${secret}0 ${secret}-more` });
    expect(output.body).toBe(`([REDACTED_PASSWORD_1]) x${secret} ${secret}0 [REDACTED_PASSWORD_1]-more`);
  });
});
