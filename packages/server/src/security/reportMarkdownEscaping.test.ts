import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/database.ts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { RiftorStores } from "../db/stores.ts";
import { ReportRedactor } from "./redact.ts";
import { generateReport } from "./reports.ts";

test.each(["markdown", "hackerone"] as const)("renders untrusted fields as text in %s", (format) => {
  const directory = mkdtempSync(join(tmpdir(), "riftor-report-markdown-"));
  const stores = new RiftorStores(openDatabase(":memory:"), directory);
  try {
    const sample = seedSampleEngagement(stores);
    const original = sample.findings.find((f) => f.reviewState === "approved")!;
    const receipt = sample.evidence.find((e) => e.findingId === original.id)!;
    const secret = "riftor_fake_bearer_markdown_fixture";
    const literalProse = [
      "First paragraph.", "", "  # Fixture heading", "Fixture setext", "===",
      "1. Fixture list", "> Fixture quote", "```", "~~~", "<b>Fixture HTML</b>",
      "[Fixture link](https://example.invalid)", "![Fixture image](https://example.invalid/icon.png)",
      "https://example.invalid www.example.invalid fixture@example.invalid",
      "", "[REDACTED_BEARER_1]: https://example.invalid",
    ].join("\r\n");
    const markdown = generateReport(format, {
      ...sample,
      methodology: [],
      reviewFilter: "approved",
      redactor: new ReportRedactor(),
      findings: [{
        ...original,
        title: "Fixture title\n# Fixture title continuation",
        description: literalProse + `\nAuthorization: Bearer ${secret}`,
        steps: [literalProse, "Second step."],
        impact: literalProse,
        remediation: literalProse,
        references: ["javascript:fixture", "data:text/plain,fixture", "https://example.invalid"],
      }],
      evidence: [{
        ...receipt,
        title: "Fixture evidence\r# Fixture evidence continuation",
        curlCommand: "Fixture excerpt\r```\r# Fixture excerpt heading",
      }],
    });

    const html = Bun.markdown.html(markdown, { autolinks: true, strikethrough: true, tables: true });
    expect(html).toContain("Fixture title # Fixture title continuation</h");
    expect(html).toContain("Fixture evidence # Fixture evidence continuation");
    expect(html).toContain("<p>First paragraph.</p>");
    expect(html).toContain("# Fixture heading");
    expect(html).toContain("<ol>");
    expect(html).toContain("<li>\n<p>Second step.</p>\n</li>");
    expect(html).toContain("[Fixture link](https://example.invalid)");
    expect(html).toContain("![Fixture image](https://example.invalid/icon.png)");
    expect(html).toContain("&lt;b&gt;Fixture HTML&lt;/b&gt;");
    expect(html).toContain("<pre><code>Fixture excerpt\n```\n# Fixture excerpt heading\n</code></pre>");
    expect(html.match(/<pre>/g)).toHaveLength(1);
    expect(html).toContain("<li>javascript:fixture</li>");
    expect(html).toContain("<li>data:text/plain,fixture</li>");
    expect(html).toContain("<li>https://example.invalid</li>");
    expect(html).not.toMatch(/<h[1-6]>Fixture (heading|setext)|<a\b|<img\b|<b>Fixture|<blockquote>/);
    expect(markdown).toContain("[REDACTED_BEARER_1]");
    expect(html).toContain("[REDACTED_BEARER_1]");
    expect(markdown).not.toContain(secret);
    expect(stores.listFindings(sample.engagement.id)).toEqual(sample.findings);
    expect(stores.listEvidence(sample.engagement.id)).toEqual(sample.evidence);
  } finally {
    stores.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
