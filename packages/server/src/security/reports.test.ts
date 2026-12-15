import { afterAll, beforeAll, expect, test } from "bun:test";
import { openDatabase } from "../db/database.ts";
import { seedSampleEngagement } from "../db/sampleEngagement.ts";
import { RiftorStores } from "../db/stores.ts";
import { tempDirectory } from "../test/tempDirectory.ts";
import { generateReport, MARKDOWN_EXCERPT_LIMIT, type ReportContext, type ReportFormat } from "./reports.ts";

let directory: ReturnType<typeof tempDirectory>;
let stores: RiftorStores;
let context: ReportContext;
const formats: ReportFormat[] = ["markdown", "hackerone", "json", "sarif"];

beforeAll(() => {
  directory = tempDirectory("report-context");
  stores = new RiftorStores(openDatabase(":memory:"), directory.path);
  const sample = seedSampleEngagement(stores);
  context = {
    ...sample,
    methodology: stores.listMethodology(sample.engagement.id),
    chainValid: stores.verifyEvidenceChain(sample.engagement.id).valid,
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

test("uses the same review decisions and receipt citations across the four formats", () => {
  const approved = context.findings.find((finding) => finding.reviewState === "approved")!;
  const rejected = context.findings.find((finding) => finding.reviewState === "rejected")!;
  const receipt = context.evidence.find((evidence) => evidence.findingId === approved.id)!;
  const rejectedReceipt = {
    ...receipt,
    id: "rejected-receipt-fixture",
    findingId: rejected.id,
  };
  const reportContext = { ...context, evidence: [...context.evidence, rejectedReceipt] };
  for (const format of formats) {
    const report = generateReport(format, reportContext);
    expect(report).toContain(approved.title);
    expect(report).toContain(approved.reviewedBy!);
    const receiptId = format === "markdown" || format === "hackerone"
      ? receipt.id.replaceAll("_", "\\_")
      : receipt.id;
    expect(report).toContain(receiptId);
    expect(report).toContain(receipt.sha256.slice(0, 16));
    expect(report).not.toContain(rejected.title);
    expect(report).not.toContain(rejectedReceipt.id);
    const approvedOnly = generateReport(format, { ...reportContext, reviewFilter: "approved" });
    expect(approvedOnly).toContain(approved.title);
    for (const finding of context.findings.filter((finding) => finding !== approved)) {
      expect(approvedOnly).not.toContain(finding.title);
    }
    const all = generateReport(format, { ...reportContext, reviewFilter: "all" });
    expect(all.includes(rejected.title)).toBe(format === "markdown" || format === "json");
  }
});

test("shows coverage denominators and separates review, remediation, and chain status", () => {
  const markdown = generateReport("markdown", context);
  const tested = context.assets.filter((asset) => asset.coverageStatus === "tested").length;
  const checked = context.methodology.filter((item) => item.checked).length;
  expect(markdown).toContain(`Assets tested: ${tested} / ${context.assets.length}`);
  expect(markdown).toContain(`Methodology checked: ${checked} / ${context.methodology.length}`);
  expect(markdown).toContain("Stored evidence chain: Verified");
  expect(markdown).toContain("**Review state:** approved");
  expect(markdown).toContain("**Status:** fixed");
  expect(markdown).toContain("payments.acme-sample.test");
});

test("produces SARIF 2.1.0 runs with unique rules, locations, and result metadata", () => {
  const approved = context.findings.find((finding) => finding.reviewState === "approved")!;
  const report = JSON.parse(generateReport("sarif", {
    ...context,
    findings: [...context.findings, { ...approved, id: "duplicate_rule", number: 100 }],
  }));
  expect(report.version).toBe("2.1.0");
  const run = report.runs[0];
  const ruleIds: string[] = run.tool.driver.rules.map((rule: { id: string }) => rule.id);
  expect(new Set(ruleIds).size).toBe(ruleIds.length);
  for (const result of run.results) {
    expect(ruleIds).toContain(result.ruleId);
    expect(result.message.text).toBeTruthy();
    expect(result.locations[0].logicalLocations[0].name).toBeTruthy();
    expect(result.properties.reviewState).toBeTruthy();
  }
});

test("leaves out unlinked receipts that only excluded findings cite", () => {
  const rejected = context.findings.find((finding) => finding.reviewState === "rejected")!;
  const receipt = context.evidence[0]!;
  const { findingId: _, ...unlinkedReceipt } = receipt;
  const orphan = { ...unlinkedReceipt, id: "rejected-only-orphan-receipt" };
  const unlinked = { ...unlinkedReceipt, id: "unlinked-receipt" };
  const reportContext = {
    ...context,
    findings: context.findings.map((finding) => finding.id === rejected.id
      ? { ...finding, evidenceIds: [...finding.evidenceIds, orphan.id] }
      : finding),
    evidence: [...context.evidence, orphan, unlinked],
  };
  for (const format of formats) {
    expect(generateReport(format, reportContext)).not.toContain(orphan.id);
  }
  expect(generateReport("json", reportContext)).toContain(unlinked.id);
  expect(generateReport("json", { ...reportContext, reviewFilter: "all" })).toContain(orphan.id);
});

test("fences, caps and bullets target-controlled Markdown content", () => {
  const approved = context.findings.find((finding) => finding.reviewState === "approved")!;
  const receipt = context.evidence.find((evidence) => evidence.findingId === approved.id)!;
  const hostile = "<img src=x onerror=alert(1)>\n```\n# Injected heading\n" + "A".repeat(MARKDOWN_EXCERPT_LIMIT);
  const markdown = generateReport("markdown", {
    ...context,
    evidence: context.evidence.map((evidence) => evidence.id === receipt.id
      ? { ...evidence, curlCommand: hostile }
      : evidence),
  });
  expect(markdown).toContain("  ````\n  <img src=x onerror=alert(1)>\n  ```\n  # Injected heading");
  expect(markdown).toMatch(/\[truncated [0-9]+ characters\]\n  ````/);
  expect(markdown).not.toContain("A".repeat(MARKDOWN_EXCERPT_LIMIT));
  expect(markdown).toContain("- **Review state:** approved");
});
