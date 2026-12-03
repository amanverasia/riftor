import {
  severityRank,
  type Asset,
  type Engagement,
  type Evidence,
  type Finding,
  type MethodologyItem,
} from "@riftor/contracts";

import type { ReportRedactor } from "./redact.ts";

export type ReviewFilter = "non_rejected" | "approved" | "all";
export type ReportFormat = "markdown" | "hackerone" | "json" | "sarif";

export interface ReportContext {
  engagement: Engagement;
  findings: Finding[];
  assets: Asset[];
  evidence: Evidence[];
  methodology: MethodologyItem[];
  chainValid?: boolean;
  reviewFilter: ReviewFilter;
  redacted?: boolean;
  redactor?: ReportRedactor;
}

function legacyContext(engagement: Engagement, findings: Finding[], evidence: Evidence[] = []): ReportContext {
  return { engagement, findings, evidence, assets: [], methodology: [], reviewFilter: "non_rejected" };
}

export function generateMarkdownReport(engagement: Engagement, findings: Finding[], evidence: Evidence[]): string {
  return generateReport("markdown", legacyContext(engagement, findings, evidence));
}

export function generateHackerOneReport(engagement: Engagement, findings: Finding[]): string {
  return generateReport("hackerone", legacyContext(engagement, findings));
}

export function generateJsonReport(engagement: Engagement, findings: Finding[], evidence: Evidence[]): string {
  return generateReport("json", legacyContext(engagement, findings, evidence));
}

export function generateSarifReport(engagement: Engagement, findings: Finding[]): string {
  return generateReport("sarif", legacyContext(engagement, findings));
}

export function generateReport(format: ReportFormat, context: ReportContext): string {
  const findings = context.findings.filter((finding) => {
    if (context.reviewFilter === "approved") return finding.reviewState === "approved";
    if (finding.reviewState !== "rejected") return true;
    return context.reviewFilter === "all" && format !== "hackerone" && format !== "sarif";
  });
  const includedIds = new Set(findings.map((finding) => finding.id));
  const includedReceipts = new Set(findings.flatMap((finding) => finding.evidenceIds));
  const excludedReceipts = new Set(context.findings
    .filter((finding) => !includedIds.has(finding.id))
    .flatMap((finding) => finding.evidenceIds));
  // A receipt ships when an included finding cites it, or when it is unlinked and not
  // only cited by findings this report leaves out.
  const evidence = context.evidence.filter((receipt) => {
    if (includedReceipts.has(receipt.id)) return true;
    if (receipt.findingId) return includedIds.has(receipt.findingId);
    return context.reviewFilter !== "approved" && !excludedReceipts.has(receipt.id);
  });
  const { redactor, ...snapshot } = context;
  const report = { ...snapshot, findings, evidence };
  const sanitized = redactor?.redact(report) ?? report;

  switch (format) {
    case "hackerone": return renderHackerOne(sanitized);
    case "json": return renderJson(sanitized);
    case "sarif": return renderSarif(sanitized);
    case "markdown": return renderMarkdown(sanitized);
  }
}

function receiptsFor(finding: Finding, evidence: Evidence[]): Evidence[] {
  return evidence.filter((receipt) => receipt.findingId === finding.id || finding.evidenceIds.includes(receipt.id));
}

function reviewDetails(finding: Finding) {
  return {
    reviewState: finding.reviewState ?? "needs_review",
    reviewedBy: finding.reviewedBy,
    reviewedAt: finding.reviewedAt,
    reviewRationale: finding.reviewRationale,
  };
}

function reviewMarkdown(finding: Finding, prefix = ""): string {
  const review = reviewDetails(finding);
  return [
    '**Review state:** ' + review.reviewState,
    review.reviewedBy && '**Reviewer:** ' + review.reviewedBy,
    review.reviewedAt && '**Reviewed at:** ' + review.reviewedAt,
    review.reviewRationale && '**Rationale:** ' + review.reviewRationale,
  ].filter(Boolean).map((line) => prefix + line).join("\n");
}

function cite(receipt: Evidence) {
  return {
    id: receipt.id,
    title: receipt.title,
    kind: receipt.kind,
    createdAt: receipt.createdAt,
    source: receipt.source,
    createdBySessionId: receipt.createdBySessionId,
    machineId: receipt.machineId,
    sha256Prefix: receipt.sha256.slice(0, 16),
    excerpt: receipt.curlCommand || receipt.rawResponse || receipt.rawRequest,
  };
}

function citeMarkdown(receipt: Evidence): string {
  const details = cite(receipt);
  const provenance = [
    details.source,
    details.createdBySessionId && "session " + details.createdBySessionId,
    details.machineId && "machine " + details.machineId,
  ].filter(Boolean);
  const metadata = [details.id, details.kind, details.createdAt, ...provenance, "SHA-256 " + details.sha256Prefix];
  return "- " + details.title + " (" + metadata.join(", ") + ")" +
    (details.excerpt ? "\n\n" + fencedExcerpt(details.excerpt) + "\n" : "");
}

export const MARKDOWN_EXCERPT_LIMIT = 4000;

/**
 * Target-controlled text goes in a fenced block, indented to stay inside the list item,
 * with a fence longer than any backtick run in it so it cannot close the block early.
 */
function fencedExcerpt(excerpt: string): string {
  const omitted = excerpt.length - MARKDOWN_EXCERPT_LIMIT;
  const body = omitted > 0
    ? excerpt.slice(0, MARKDOWN_EXCERPT_LIMIT) + "\n[truncated " + omitted + " characters]"
    : excerpt;
  const longestRun = Math.max(0, ...[...body.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [fence, ...body.split(/\r?\n/), fence].map((line) => "  " + line).join("\n");
}

function renderMarkdown({ engagement, findings, evidence, assets, methodology, chainValid, redacted }: ReportContext): string {
  const sorted = [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  const counts = {
    critical: sorted.filter((f) => f.severity === "critical").length,
    high: sorted.filter((f) => f.severity === "high").length,
    medium: sorted.filter((f) => f.severity === "medium").length,
    low: sorted.filter((f) => f.severity === "low").length,
    info: sorted.filter((f) => f.severity === "info").length,
  };

  let md = `# Security Assessment Report — ${engagement.name}\n\n`;
  md += `**Date:** ${new Date().toISOString().split("T")[0]}\n`;
  md += `**Target:** ${engagement.scope.target}\n`;
  md += `**Platform:** ${engagement.scope.platform || "N/A"}\n`;
  md += `**Engagement status:** ${engagement.status}\n\n`;

  md += `## Executive Summary\n\n`;
  md += `Total findings: **${findings.length}**\n\n`;
  md += `| Severity | Count |\n| --- | --- |\n`;
  md += `| Critical | ${counts.critical} |\n`;
  md += `| High | ${counts.high} |\n`;
  md += `| Medium | ${counts.medium} |\n`;
  md += `| Low | ${counts.low} |\n`;
  md += `| Info | ${counts.info} |\n\n`;

  const reviewStates = ["approved", "needs_review", "needs_more_evidence", "rejected"] as const;
  md += "Review states: " + reviewStates.map((state) =>
    state + " " + sorted.filter((finding) => reviewDetails(finding).reviewState === state).length,
  ).join(", ") + "\n\n";
  const highRisk = sorted.filter((finding) => finding.severity === "critical" || finding.severity === "high");
  md += "High-risk findings: " + (highRisk.map((finding) => "#" + finding.number + " " + finding.title).join(", ") || "None") + "\n\n";
  md += "Stored evidence chain: " + (chainValid === undefined ? "Not verified" : chainValid ? "Verified" : "Integrity alert") + "\n\n";
  if (redacted !== undefined) md += "Report redaction: " + (redacted ? "Enabled" : "Disabled") + "\n\n";

  md += "## Scope & Coverage\n\n";
  md += "In scope: " + (engagement.scope.inScope.join(", ") || "(none)") + "\n\n";
  md += "Out of scope: " + (engagement.scope.outOfScope.join(", ") || "(none)") + "\n\n";
  md += "Assets tested: " + assets.filter((asset) => asset.coverageStatus === "tested").length + " / " + assets.length + "\n\n";
  md += "Methodology checked: " + methodology.filter((item) => item.checked).length + " / " + methodology.length + "\n\n";
  const categories = new Map<string, { checked: number; total: number }>();
  for (const item of methodology) {
    const category = categories.get(item.category) ?? { checked: 0, total: 0 };
    category.total++;
    category.checked += Number(item.checked);
    categories.set(item.category, category);
  }
  for (const [name, category] of categories) {
    md += "- " + name + ": " + category.checked + " / " + category.total + "\n";
  }
  if (categories.size) md += "\n";

  md += `## Findings\n\n`;
  for (const f of sorted) {
    md += `### #${f.number} [${f.severity.toUpperCase()}] ${f.title}\n\n`;
    md += `- **Status:** ${f.status} | **Confidence:** ${f.confidence}\n`;
    md += reviewMarkdown(f, "- ") + "\n";
    if (f.cvss) md += `- **CVSS:** ${f.cvss}\n`;
    if (f.cwe) md += `- **CWE:** ${f.cwe}\n`;
    if (f.endpoint) md += `- **Endpoint:** \`${f.endpoint}\`\n`;
    if (f.tags.length) md += `- **Tags:** ${f.tags.join(", ")}\n`;
    md += `\n**Description**\n\n${f.description || "(none)"}\n\n`;
    if (f.steps.length > 0) {
      md += `**Steps to Reproduce**\n\n`;
      f.steps.forEach((step, idx) => {
        md += `${idx + 1}. ${step}\n`;
      });
      md += `\n`;
    }
    if (f.impact) md += `**Impact**\n\n${f.impact}\n\n`;
    if (f.remediation) md += `**Remediation**\n\n${f.remediation}\n\n`;
    const attached = receiptsFor(f, evidence);
    if (attached.length > 0) {
      md += `**Evidence**\n\n`;
      md += attached.map(citeMarkdown).join("\n") + "\n\n";
    }
    if (f.references.length > 0) {
      md += `**References**\n\n`;
      for (const r of f.references) md += `- ${r}\n`;
      md += `\n`;
    }
    md += `---\n\n`;
  }
  return md;
}

function renderHackerOne({ engagement, findings, evidence }: ReportContext): string {
  const active = [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));

  if (active.length === 0) return `# No matching findings for ${engagement.name}.\n`;

  return active
    .map((f) => {
      const parts = [
        `## ${f.title}`,
        `**Target:** ${engagement.scope.target}`,
        `**Status:** ${f.status}`,
        reviewMarkdown(f),
        `**Severity:** ${f.severity}${f.cvss ? ` (CVSS: ${f.cvss})` : ""}`,
      ];
      if (f.cwe) parts.push(`**Weakness:** ${f.cwe}`);
      if (f.endpoint) parts.push(`**Asset:** ${f.endpoint}`);
      parts.push(`\n### Summary\n\n${f.description}`);
      if (f.steps.length) {
        parts.push(
          `\n### Steps To Reproduce\n\n${f.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
        );
      }
      if (f.impact) parts.push(`\n### Impact\n\n${f.impact}`);
      if (f.remediation) parts.push(`\n### Suggested Remediation\n\n${f.remediation}`);
      const receipts = receiptsFor(f, evidence);
      if (receipts.length) parts.push("\n### Evidence receipts\n\n" + receipts.map(citeMarkdown).join("\n"));
      return parts.join("\n");
    })
    .join("\n\n---\n\n");
}

function renderJson({ engagement, findings, evidence, assets, methodology, chainValid, redacted, reviewFilter }: ReportContext): string {
  return JSON.stringify({
    generatedAt: new Date().toISOString(),
    engagement,
    findings: findings.map((finding) => ({
      ...finding,
      ...reviewDetails(finding),
      receiptCitations: receiptsFor(finding, evidence).map(cite),
    })),
    evidence,
    assets,
    methodology,
    chainValid,
    redacted,
    reviewFilter,
  }, null, 2);
}

function sarifLevel(sev: Finding["severity"]): "error" | "warning" | "note" {
  if (sev === "critical" || sev === "high") return "error";
  if (sev === "medium") return "warning";
  return "note";
}

function renderSarif({ engagement, findings, evidence }: ReportContext): string {
  const activeFindings = findings;
  const rulesById = new Map(activeFindings.map((f) => [f.cwe || `RIFTOR-${f.number}`, {
    id: f.cwe || `RIFTOR-${f.number}`,
    name: f.title,
    shortDescription: { text: f.title },
    fullDescription: { text: f.description || f.title },
    properties: {
      severity: f.severity,
      ...(f.cvss ? { cvss: f.cvss } : {}),
    },
  }]));
  const rules = [...rulesById.values()];

  const results = activeFindings.map((f) => ({
    ruleId: f.cwe || `RIFTOR-${f.number}`,
    level: sarifLevel(f.severity),
    message: {
      text: `${f.title}${f.endpoint ? ` (${f.endpoint})` : ""}: ${f.description || f.impact}`,
    },
    locations: [
      {
        logicalLocations: [
          {
            name: f.endpoint || engagement.scope.target,
            kind: "endpoint",
          },
        ],
      },
    ],
    suppressions:
      f.status === "accepted" || f.status === "wontfix"
        ? [{ kind: "inSource", justification: `Marked ${f.status} in Riftor` }]
        : undefined,
    partialFingerprints: {
      primaryLocationLineHash: `riftor:v1:${engagement.id}:${f.number}`,
    },
    properties: {
      findingId: f.id,
      number: f.number,
      severity: f.severity,
      confidence: f.confidence,
      status: f.status,
      evidenceIds: f.evidenceIds,
      ...reviewDetails(f),
      receiptCitations: receiptsFor(f, evidence).map(cite),
    },
  }));

  return JSON.stringify(
    {
      $schema: "https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "Riftor",
              version: "1.0.0",
              informationUri: "https://github.com/amanverasia/riftor",
              rules,
            },
          },
          results,
        },
      ],
    },
    null,
    2,
  );
}
