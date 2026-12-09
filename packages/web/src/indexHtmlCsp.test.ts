import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The served Mission Control UI gets a strict CSP (script-src 'self', no
// 'unsafe-inline'). Vite keeps the entry script external, so guard against a
// future inline <script>, inline event handler or javascript: URL sneaking in.
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

describe("web index.html stays compatible with the strict CSP", () => {
  test("every script tag has a src", () => {
    const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) {
      expect(tag).toMatch(/\ssrc=/);
    }
  });

  test("no inline event handlers or javascript: URLs", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
  });
});
