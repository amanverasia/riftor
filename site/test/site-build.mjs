import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (file) => readFile(new URL(`../dist/${file}`, import.meta.url), "utf8");
const headers = await read("_headers");
const policy = headers.match(/Content-Security-Policy: (.+)/)?.[1];
assert.ok(policy, "Missing production content security policy");
const scriptSources = policy.match(/script-src ([^;]+)/)?.[1].split(/\s+/);

for (const page of ["index.html", "404.html"]) {
  test(`${page} can run under the static asset CSP`, async () => {
    const html = await read(page);
    assert.doesNotMatch(policy, /'unsafe-inline'/);
    assert.doesNotMatch(html, /<style\b|\sstyle=|\son\w+=/i, "Inline styles and event handlers are blocked");
    for (const [, attrs, source] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc=/.test(attrs)) {
        assert.match(attrs, /\bsrc="\/_astro\/[^"]+\.js"/);
        continue;
      }
      // The browser hashes the emitted text, including all whitespace.
      const hash = createHash("sha256").update(source).digest("base64");
      assert.ok(scriptSources?.includes(`'sha256-${hash}'`), `CSP would block inline script: sha256-${hash}`);
    }
  });
}
