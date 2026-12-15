import {
  severityRank,
  type Asset,
  type Engagement,
  type Evidence,
  type Finding,
  type MethodologyItem,
} from "@riftor/contracts";

import { RIFTOR_VERSION } from "../version.ts";
import type { ReportRedactor } from "./redact.ts";

export type ReviewFilter = "non_rejected" | "approved" | "all";
export type ReportFormat = "markdown" | "hackerone" | "json" | "sarif" | "html" | "pdf";

export interface ReportContext {
  engagement: Engagement;
  findings: Finding[];
  assets: Asset[];
  evidence: Evidence[];
  methodology: MethodologyItem[];
  chainValid?: boolean;
  reviewFilter: ReviewFilter;
  redacted?: boolean;
  redactor?: ReportRedactor | undefined;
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

export function generateHtmlReport(engagement: Engagement, findings: Finding[], evidence: Evidence[] = []): string {
  return generateReport("html", legacyContext(engagement, findings, evidence));
}

export function generatePdfReport(context: ReportContext): Uint8Array {
  return new Uint8Array(Buffer.from(generateReport("pdf", context), "ascii"));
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
    case "html": return renderHtml(sanitized);
    case "pdf": return renderPdf(sanitized);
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

function escapeMarkdown(text: string): string {
  // Keep redaction markers readable. Escaping brackets, parentheses and link
  // definition colons around them prevents the markers becoming links.
  return text
    .replace(/\[REDACTED_[A-Z_]+_[0-9]+\]|[\\`*_\[\]()#+!|<>&~]/g, (token) =>
      token.length === 1 ? "\\" + token : token,
    )
    .replace(/^[-=:]/gm, "\\$&")
    .replace(/^(\d{1,9})\.(?=[ \t]|$)/gm, "$1\\.")
    // Entities keep the separators visible without triggering GFM autolinks.
    .replace(/:(?=\/\/)|(?<=\bwww)\.|@|(?<=\]):/gi, (separator) => "&#" + separator.charCodeAt(0) + ";");
}

function inlineMarkdown(text: string): string {
  const lines = text.split(/[\r\n\u2028\u2029]+/).map((line) => line.trim()).filter(Boolean);
  return escapeMarkdown(lines.join(" "));
}

function proseMarkdown(text: string): string {
  return escapeMarkdown(text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/^[ \t]+/gm, ""));
}

function stepsMarkdown(steps: string[]): string {
  return steps.map((step, index) => {
    const marker = `${index + 1}. `;
    return marker + proseMarkdown(step).replace(/\n/g, "\n" + " ".repeat(marker.length));
  }).join("\n");
}

function referencesMarkdown(references: string[]): string {
  return references.map((reference) => "- " + inlineMarkdown(reference)).join("\n");
}

function reviewMarkdown(finding: Finding, prefix = ""): string {
  const review = reviewDetails(finding);
  return [
    '**Review state:** ' + review.reviewState,
    review.reviewedBy && '**Reviewer:** ' + inlineMarkdown(review.reviewedBy),
    review.reviewedAt && '**Reviewed at:** ' + inlineMarkdown(review.reviewedAt),
    review.reviewRationale && '**Rationale:** ' + inlineMarkdown(review.reviewRationale),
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
  ].filter((value): value is string => Boolean(value));
  const metadata = [details.id, details.kind, details.createdAt, ...provenance, "SHA-256 " + details.sha256Prefix];
  return "- " + inlineMarkdown(details.title) + " (" + metadata.map(inlineMarkdown).join(", ") + ")" +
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
  return [fence, ...body.split(/\r\n?|\n/), fence].map((line) => "  " + line).join("\n");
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

  let md = `# Security Assessment Report — ${inlineMarkdown(engagement.name)}\n\n`;
  md += `**Date:** ${new Date().toISOString().split("T")[0]}\n`;
  md += `**Target:** ${inlineMarkdown(engagement.scope.target)}\n`;
  md += `**Platform:** ${inlineMarkdown(engagement.scope.platform || "N/A")}\n`;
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
  md += "High-risk findings: " + (highRisk.map((finding) => "#" + finding.number + " " + inlineMarkdown(finding.title)).join(", ") || "None") + "\n\n";
  md += "Stored evidence chain: " + (chainValid === undefined ? "Not verified" : chainValid ? "Verified" : "Integrity alert") + "\n\n";
  if (redacted !== undefined) md += "Report redaction: " + (redacted ? "Enabled" : "Disabled") + "\n\n";

  md += "## Scope & Coverage\n\n";
  md += "In scope: " + (engagement.scope.inScope.map(inlineMarkdown).join(", ") || "(none)") + "\n\n";
  md += "Out of scope: " + (engagement.scope.outOfScope.map(inlineMarkdown).join(", ") || "(none)") + "\n\n";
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
    md += "- " + inlineMarkdown(name) + ": " + category.checked + " / " + category.total + "\n";
  }
  if (categories.size) md += "\n";

  md += `## Findings\n\n`;
  for (const f of sorted) {
    md += `### #${f.number} [${f.severity.toUpperCase()}] ${inlineMarkdown(f.title)}\n\n`;
    md += `- **Status:** ${f.status} | **Confidence:** ${f.confidence}\n`;
    md += reviewMarkdown(f, "- ") + "\n";
    if (f.cvss) md += `- **CVSS:** ${inlineMarkdown(f.cvss)}\n`;
    if (f.cwe) md += `- **CWE:** ${inlineMarkdown(f.cwe)}\n`;
    if (f.endpoint) md += `- **Endpoint:** ${inlineMarkdown(f.endpoint)}\n`;
    if (f.tags.length) md += `- **Tags:** ${f.tags.map(inlineMarkdown).join(", ")}\n`;
    md += `\n**Description**\n\n${f.description ? proseMarkdown(f.description) : "(none)"}\n\n`;
    if (f.steps.length > 0) {
      md += `**Steps to Reproduce**\n\n${stepsMarkdown(f.steps)}\n\n`;
    }
    if (f.impact) md += `**Impact**\n\n${proseMarkdown(f.impact)}\n\n`;
    if (f.remediation) md += `**Remediation**\n\n${proseMarkdown(f.remediation)}\n\n`;
    const attached = receiptsFor(f, evidence);
    if (attached.length > 0) {
      md += `**Evidence**\n\n`;
      md += attached.map(citeMarkdown).join("\n") + "\n\n";
    }
    if (f.references.length > 0) {
      md += `**References**\n\n${referencesMarkdown(f.references)}\n\n`;
    }
    md += `---\n\n`;
  }
  return md;
}

function renderHackerOne({ engagement, findings, evidence }: ReportContext): string {
  const active = [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));

  if (active.length === 0) return `# No matching findings for ${inlineMarkdown(engagement.name)}.\n`;

  return active
    .map((f) => {
      const parts = [
        `## ${inlineMarkdown(f.title)}`,
        `**Target:** ${inlineMarkdown(engagement.scope.target)}`,
        `**Status:** ${f.status}`,
        reviewMarkdown(f),
        `**Severity:** ${f.severity}${f.cvss ? ` (CVSS: ${inlineMarkdown(f.cvss)})` : ""}`,
      ];
      if (f.cwe) parts.push(`**Weakness:** ${inlineMarkdown(f.cwe)}`);
      if (f.endpoint) parts.push(`**Asset:** ${inlineMarkdown(f.endpoint)}`);
      parts.push(`\n### Summary\n\n${proseMarkdown(f.description)}`);
      if (f.steps.length) {
        parts.push(
          `\n### Steps To Reproduce\n\n${stepsMarkdown(f.steps)}`,
        );
      }
      if (f.impact) parts.push(`\n### Impact\n\n${proseMarkdown(f.impact)}`);
      if (f.remediation) parts.push(`\n### Suggested Remediation\n\n${proseMarkdown(f.remediation)}`);
      const receipts = receiptsFor(f, evidence);
      if (receipts.length) parts.push("\n### Evidence receipts\n\n" + receipts.map(citeMarkdown).join("\n"));
      if (f.references.length) parts.push("\n### References\n\n" + referencesMarkdown(f.references));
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
              version: RIFTOR_VERSION,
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

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function truncateExcerpt(excerpt: string): string {
  const omitted = excerpt.length - MARKDOWN_EXCERPT_LIMIT;
  return omitted > 0
    ? excerpt.slice(0, MARKDOWN_EXCERPT_LIMIT) + "\n[truncated " + omitted + " characters]"
    : excerpt;
}

function computeSummaryStats(context: ReportContext) {
  const sorted = [...context.findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  const counts = {
    critical: sorted.filter((f) => f.severity === "critical").length,
    high: sorted.filter((f) => f.severity === "high").length,
    medium: sorted.filter((f) => f.severity === "medium").length,
    low: sorted.filter((f) => f.severity === "low").length,
    info: sorted.filter((f) => f.severity === "info").length,
  };
  const reviewStates = ["approved", "needs_review", "needs_more_evidence", "rejected"] as const;
  const reviewCounts = reviewStates.map((state) => ({
    state,
    count: sorted.filter((finding) => reviewDetails(finding).reviewState === state).length,
  }));
  const highRisk = sorted.filter((finding) => finding.severity === "critical" || finding.severity === "high");
  const categories = new Map<string, { checked: number; total: number }>();
  for (const item of context.methodology) {
    const category = categories.get(item.category) ?? { checked: 0, total: 0 };
    category.total++;
    category.checked += Number(item.checked);
    categories.set(item.category, category);
  }
  return { sorted, counts, reviewCounts, highRisk, categories };
}

function renderHtml(context: ReportContext): string {
  const { engagement, evidence, assets, methodology, chainValid, redacted } = context;
  const { sorted, counts, reviewCounts, highRisk, categories } = computeSummaryStats(context);
  const generatedDate = new Date().toISOString().split("T")[0]!;
  const chainLabel = chainValid === undefined ? "Not verified" : chainValid ? "Verified" : "Integrity alert";

  const severityRows = (["critical", "high", "medium", "low", "info"] as const)
    .map((sev) => `<tr><td><span class="pill sev-${sev}">${sev.toUpperCase()}</span></td><td>${counts[sev]}</td></tr>`)
    .join("");

  const categoryItems = [...categories.entries()]
    .map(([name, cat]) => `<li><strong>${escapeHtml(name)}:</strong> ${cat.checked} / ${cat.total}</li>`)
    .join("");

  const findingCards = sorted.length === 0
    ? `<p class="muted">No matching findings for this report filter.</p>`
    : sorted
        .map((f) => {
          const review = reviewDetails(f);
          const attached = receiptsFor(f, evidence);
          const metaLines = [
            `<li><strong>Status:</strong> ${escapeHtml(f.status)} | <strong>Confidence:</strong> ${escapeHtml(f.confidence)}</li>`,
            `<li><strong>Review state:</strong> ${escapeHtml(review.reviewState)}</li>`,
            review.reviewedBy ? `<li><strong>Reviewer:</strong> ${escapeHtml(review.reviewedBy)}</li>` : "",
            review.reviewedAt ? `<li><strong>Reviewed at:</strong> ${escapeHtml(review.reviewedAt)}</li>` : "",
            review.reviewRationale ? `<li><strong>Rationale:</strong> ${escapeHtml(review.reviewRationale)}</li>` : "",
            f.cvss ? `<li><strong>CVSS:</strong> ${escapeHtml(f.cvss)}</li>` : "",
            f.cwe ? `<li><strong>CWE:</strong> ${escapeHtml(f.cwe)}</li>` : "",
            f.endpoint ? `<li><strong>Endpoint:</strong> <code>${escapeHtml(f.endpoint)}</code></li>` : "",
            f.tags.length ? `<li><strong>Tags:</strong> ${escapeHtml(f.tags.join(", "))}</li>` : "",
          ].filter(Boolean).join("");

          const stepsHtml = f.steps.length
            ? `<h4>Steps to Reproduce</h4><ol>${f.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ol>`
            : "";

          const evidenceHtml = attached.length
            ? `<h4>Evidence</h4><ul>${attached
                .map((receipt) => {
                  const d = cite(receipt);
                  const provenance = [
                    d.source,
                    d.createdBySessionId && `session ${d.createdBySessionId}`,
                    d.machineId && `machine ${d.machineId}`,
                  ].filter(Boolean);
                  const meta = [d.id, d.kind, d.createdAt, ...provenance, `SHA-256 ${d.sha256Prefix}`];
                  const excerpt = d.excerpt ? `<pre>${escapeHtml(truncateExcerpt(d.excerpt))}</pre>` : "";
                  return `<li><div><strong>${escapeHtml(d.title)}</strong> <span class="muted">(${escapeHtml(meta.join(", "))})</span></div>${excerpt}</li>`;
                })
                .join("")}</ul>`
            : "";

          const refsHtml = f.references.length
            ? `<h4>References</h4><ul>${f.references.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`
            : "";

          return `<article class="finding">
  <h3>#${f.number} <span class="pill sev-${escapeHtml(f.severity)}">${escapeHtml(f.severity.toUpperCase())}</span> ${escapeHtml(f.title)}</h3>
  <ul class="meta">${metaLines}</ul>
  <h4>Description</h4>
  <p>${escapeHtml(f.description || "(none)")}</p>
  ${stepsHtml}
  ${f.impact ? `<h4>Impact</h4><p>${escapeHtml(f.impact)}</p>` : ""}
  ${f.remediation ? `<h4>Remediation</h4><p>${escapeHtml(f.remediation)}</p>` : ""}
  ${evidenceHtml}
  ${refsHtml}
</article>`;
        })
        .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Security Assessment Report — ${escapeHtml(engagement.name)}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { margin: 0 auto; max-width: 920px; padding: 32px 24px 48px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #171717; background: #faf9f5; line-height: 1.55; }
    h1, h2, h3, h4 { color: #111827; margin-top: 1.4em; margin-bottom: 0.5em; }
    h1 { margin-top: 0; font-size: 1.75rem; border-bottom: 2px solid #e5e2d9; padding-bottom: 0.4rem; }
    h2 { font-size: 1.25rem; border-bottom: 1px solid #e5e2d9; padding-bottom: 0.25rem; }
    .header-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px 16px; background: #ffffff; border: 1px solid #e5e2d9; border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; font-size: 0.9rem; }
    table { border-collapse: collapse; width: 100%; max-width: 360px; margin: 12px 0 16px; background: #ffffff; }
    th, td { border: 1px solid #e5e2d9; padding: 6px 10px; text-align: left; font-size: 0.9rem; }
    th { background: #f3f1ea; }
    .finding { background: #ffffff; border: 1px solid #e5e2d9; border-radius: 10px; padding: 16px 20px; margin: 16px 0; }
    .finding h3 { margin-top: 0; }
    .meta { list-style: none; padding: 0; margin: 8px 0 12px; font-size: 0.88rem; color: #374151; }
    .meta li { margin: 2px 0; }
    .muted { color: #525252; font-size: 0.88rem; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.84rem; }
    pre { background: #f4f2ec; border: 1px solid #e5e2d9; border-radius: 6px; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; overflow-x: auto; }
    .pill { display: inline-block; border-radius: 999px; padding: 1px 8px; font-size: 0.72rem; font-weight: 700; letter-spacing: 0.03em; border: 1px solid #d1d5db; }
    .sev-critical { background: #fee2e2; color: #991b1b; border-color: #fecaca; }
    .sev-high { background: #ffedd5; color: #9a3412; border-color: #fed7aa; }
    .sev-medium { background: #fef3c7; color: #92400e; border-color: #fde68a; }
    .sev-low { background: #dbeafe; color: #1e40af; border-color: #bfdbfe; }
    .sev-info { background: #f3f4f6; color: #374151; border-color: #e5e7eb; }
    p { white-space: pre-wrap; word-break: break-word; }
    @media print {
      body { background: #ffffff; padding: 0; max-width: none; }
      .finding { break-inside: avoid-page; }
    }
  </style>
</head>
<body>
  <h1>Security Assessment Report — ${escapeHtml(engagement.name)}</h1>
  <div class="header-meta">
    <div><strong>Date:</strong> ${escapeHtml(generatedDate)}</div>
    <div><strong>Target:</strong> ${escapeHtml(engagement.scope.target)}</div>
    <div><strong>Platform:</strong> ${escapeHtml(engagement.scope.platform || "N/A")}</div>
    <div><strong>Engagement status:</strong> ${escapeHtml(engagement.status)}</div>
  </div>

  <h2>Executive Summary</h2>
  <p>Total findings: <strong>${sorted.length}</strong></p>
  <table>
    <thead><tr><th>Severity</th><th>Count</th></tr></thead>
    <tbody>${severityRows}</tbody>
  </table>
  <p><strong>Review states:</strong> ${escapeHtml(reviewCounts.map((r) => `${r.state} ${r.count}`).join(", "))}</p>
  <p><strong>High-risk findings:</strong> ${escapeHtml(highRisk.map((f) => `#${f.number} ${f.title}`).join(", ") || "None")}</p>
  <p><strong>Stored evidence chain:</strong> ${escapeHtml(chainLabel)}</p>
  ${redacted !== undefined ? `<p><strong>Report redaction:</strong> ${redacted ? "Enabled" : "Disabled"}</p>` : ""}

  <h2>Scope &amp; Coverage</h2>
  <p><strong>In scope:</strong> ${escapeHtml(engagement.scope.inScope.join(", ") || "(none)")}</p>
  <p><strong>Out of scope:</strong> ${escapeHtml(engagement.scope.outOfScope.join(", ") || "(none)")}</p>
  <p><strong>Assets tested:</strong> ${assets.filter((a) => a.coverageStatus === "tested").length} / ${assets.length}</p>
  <p><strong>Methodology checked:</strong> ${methodology.filter((item) => item.checked).length} / ${methodology.length}</p>
  ${categoryItems ? `<ul>${categoryItems}</ul>` : ""}

  <h2>Findings</h2>
  ${findingCards}
</body>
</html>
`;
}

function toPdfAscii(text: string): string {
  const normalized = text
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2022\u00B7]/g, "*")
    .replace(/\u2192/g, "->")
    .replace(/\u2026/g, "...")
    .replace(/\t/g, "  ");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 10 || code === 13 || (code >= 0x20 && code <= 0x7e)) {
      out += normalized[i];
    } else {
      out += "?";
    }
  }
  return out;
}

function escapePdfLiteral(line: string): string {
  return line
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

function wrapPdfParagraph(text: string, maxChars: number): string[] {
  const ascii = toPdfAscii(text);
  const rawLines = ascii.split(/\r?\n/);
  const wrapped: string[] = [];
  for (const raw of rawLines) {
    if (!raw) {
      wrapped.push("");
      continue;
    }
    const words = raw.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!word) continue;
      if (!current) {
        if (word.length <= maxChars) {
          current = word;
        } else {
          for (let i = 0; i < word.length; i += maxChars) {
            const chunk = word.slice(i, i + maxChars);
            if (chunk.length === maxChars && i + maxChars < word.length) wrapped.push(chunk);
            else current = chunk;
          }
        }
      } else if (current.length + 1 + word.length <= maxChars) {
        current += " " + word;
      } else {
        wrapped.push(current);
        if (word.length <= maxChars) {
          current = word;
        } else {
          current = "";
          for (let i = 0; i < word.length; i += maxChars) {
            const chunk = word.slice(i, i + maxChars);
            if (chunk.length === maxChars && i + maxChars < word.length) wrapped.push(chunk);
            else current = chunk;
          }
        }
      }
    }
    if (current) wrapped.push(current);
  }
  return wrapped.length > 0 ? wrapped : [""];
}

function wrapPdfCode(text: string, maxChars: number): string[] {
  const ascii = toPdfAscii(text);
  const out: string[] = [];
  for (const raw of ascii.split(/\r?\n/)) {
    if (!raw) {
      out.push("");
      continue;
    }
    for (let i = 0; i < raw.length; i += maxChars) {
      out.push(raw.slice(i, i + maxChars));
    }
  }
  return out.length > 0 ? out : [""];
}

function renderPdf(context: ReportContext): string {
  const { engagement, evidence, assets, methodology, chainValid, redacted } = context;
  const { sorted, counts, reviewCounts, highRisk, categories } = computeSummaryStats(context);
  const generatedDate = new Date().toISOString().split("T")[0]!;
  const chainLabel = chainValid === undefined ? "Not verified" : chainValid ? "Verified" : "Integrity alert";

  const PAGE_TOP = 744;
  const PAGE_BOTTOM = 56;
  const LEFT_MARGIN = 48;
  const RIGHT_X = 564;

  const pageStreams: string[][] = [];
  let ops: string[] = [];
  let y = PAGE_TOP;

  const flushPage = () => {
    pageStreams.push(ops);
    ops = [];
    y = PAGE_TOP;
  };

  const ensureSpace = (height: number) => {
    if (y - height < PAGE_BOTTOM) {
      flushPage();
    }
  };

  const writeText = (
    text: string,
    opts: {
      font?: "F1" | "F2" | "F3";
      size?: number;
      leading?: number;
      maxChars?: number;
      indent?: number;
      spaceAfter?: number;
      code?: boolean;
    } = {},
  ) => {
    const font = opts.font ?? "F1";
    const size = opts.size ?? 10;
    const leading = opts.leading ?? Math.round(size * 1.4);
    const maxChars = opts.maxChars ?? (font === "F3" ? 82 : size >= 13 ? 62 : 86);
    const indent = opts.indent ?? 0;
    const lines = opts.code ? wrapPdfCode(text, maxChars) : wrapPdfParagraph(text, maxChars);

    for (const line of lines) {
      ensureSpace(leading);
      if (line.length > 0) {
        ops.push(`BT /${font} ${size} Tf 1 0 0 1 ${LEFT_MARGIN + indent} ${y} Tm (${escapePdfLiteral(line)}) Tj ET`);
      }
      y -= leading;
    }
    if (opts.spaceAfter) y -= opts.spaceAfter;
  };

  const drawRule = (spaceBefore = 2, spaceAfter = 8) => {
    y -= spaceBefore;
    ensureSpace(12);
    ops.push(`q 0.5 w 0.80 0.82 0.85 RG ${LEFT_MARGIN} ${y} m ${RIGHT_X} ${y} l S Q`);
    y -= spaceAfter;
  };

  writeText(`Security Assessment Report - ${engagement.name}`, {
    font: "F2",
    size: 16,
    leading: 21,
    maxChars: 54,
    spaceAfter: 4,
  });
  writeText(`Date: ${generatedDate}  |  Target: ${engagement.scope.target}`, { size: 9.5, leading: 13 });
  writeText(
    `Platform: ${engagement.scope.platform || "N/A"}  |  Engagement status: ${engagement.status}`,
    { size: 9.5, leading: 13, spaceAfter: 4 },
  );
  drawRule();

  writeText("Executive Summary", { font: "F2", size: 13, leading: 18, spaceAfter: 2 });
  writeText(`Total findings: ${sorted.length}`, { font: "F2", size: 10, leading: 14 });
  writeText(
    `Severity breakdown: Critical ${counts.critical}, High ${counts.high}, Medium ${counts.medium}, Low ${counts.low}, Info ${counts.info}`,
  );
  writeText(`Review states: ${reviewCounts.map((r) => `${r.state} ${r.count}`).join(", ")}`);
  writeText(`High-risk findings: ${highRisk.map((f) => `#${f.number} ${f.title}`).join(", ") || "None"}`);
  writeText(`Stored evidence chain: ${chainLabel}`);
  if (redacted !== undefined) {
    writeText(`Report redaction: ${redacted ? "Enabled" : "Disabled"}`);
  }
  drawRule(4, 8);

  writeText("Scope & Coverage", { font: "F2", size: 13, leading: 18, spaceAfter: 2 });
  writeText(`In scope: ${engagement.scope.inScope.join(", ") || "(none)"}`);
  writeText(`Out of scope: ${engagement.scope.outOfScope.join(", ") || "(none)"}`);
  writeText(`Assets tested: ${assets.filter((a) => a.coverageStatus === "tested").length} / ${assets.length}`);
  writeText(`Methodology checked: ${methodology.filter((item) => item.checked).length} / ${methodology.length}`);
  for (const [name, cat] of categories) {
    writeText(`- ${name}: ${cat.checked} / ${cat.total}`, { indent: 10 });
  }
  drawRule(4, 8);

  writeText("Findings", { font: "F2", size: 13, leading: 18, spaceAfter: 4 });
  if (sorted.length === 0) {
    writeText("No matching findings for this report filter.");
  }

  for (const f of sorted) {
    const review = reviewDetails(f);
    ensureSpace(48);
    writeText(`#${f.number} [${f.severity.toUpperCase()}] ${f.title}`, {
      font: "F2",
      size: 11.5,
      leading: 15,
      maxChars: 72,
      spaceAfter: 2,
    });
    writeText(`Status: ${f.status}  |  Confidence: ${f.confidence}  |  Review state: ${review.reviewState}`, {
      size: 9.5,
      leading: 13,
      indent: 6,
    });
    if (review.reviewedBy) writeText(`Reviewer: ${review.reviewedBy}`, { size: 9.5, leading: 13, indent: 6 });
    if (review.reviewedAt) writeText(`Reviewed at: ${review.reviewedAt}`, { size: 9.5, leading: 13, indent: 6 });
    if (review.reviewRationale) writeText(`Rationale: ${review.reviewRationale}`, { size: 9.5, leading: 13, indent: 6 });
    if (f.cvss) writeText(`CVSS: ${f.cvss}`, { size: 9.5, leading: 13, indent: 6 });
    if (f.cwe) writeText(`CWE: ${f.cwe}`, { size: 9.5, leading: 13, indent: 6 });
    if (f.endpoint) writeText(`Endpoint: ${f.endpoint}`, { size: 9.5, leading: 13, indent: 6 });
    if (f.tags.length) writeText(`Tags: ${f.tags.join(", ")}`, { size: 9.5, leading: 13, indent: 6 });

    writeText("Description", { font: "F2", size: 10, leading: 14, spaceAfter: 1 });
    writeText(f.description || "(none)", { indent: 6, spaceAfter: 3 });

    if (f.steps.length > 0) {
      writeText("Steps to Reproduce", { font: "F2", size: 10, leading: 14, spaceAfter: 1 });
      f.steps.forEach((step, idx) => writeText(`${idx + 1}. ${step}`, { indent: 10 }));
      y -= 3;
    }
    if (f.impact) {
      writeText("Impact", { font: "F2", size: 10, leading: 14, spaceAfter: 1 });
      writeText(f.impact, { indent: 6, spaceAfter: 3 });
    }
    if (f.remediation) {
      writeText("Remediation", { font: "F2", size: 10, leading: 14, spaceAfter: 1 });
      writeText(f.remediation, { indent: 6, spaceAfter: 3 });
    }

    const attached = receiptsFor(f, evidence);
    if (attached.length > 0) {
      writeText("Evidence", { font: "F2", size: 10, leading: 14, spaceAfter: 1 });
      for (const receipt of attached) {
        const d = cite(receipt);
        const provenance = [
          d.source,
          d.createdBySessionId && `session ${d.createdBySessionId}`,
          d.machineId && `machine ${d.machineId}`,
        ].filter(Boolean);
        const meta = [d.id, d.kind, d.createdAt, ...provenance, `SHA-256 ${d.sha256Prefix}`];
        writeText(`- ${d.title}`, { font: "F2", size: 9.5, leading: 13, indent: 8 });
        writeText(`(${meta.join(", ")})`, { size: 9, leading: 12, indent: 14 });
        if (d.excerpt) {
          writeText(truncateExcerpt(d.excerpt), {
            font: "F3",
            size: 8.5,
            leading: 11,
            maxChars: 80,
            indent: 14,
            spaceAfter: 3,
            code: true,
          });
        }
      }
    }

    if (f.references.length > 0) {
      writeText("References", { font: "F2", size: 10, leading: 14, spaceAfter: 1 });
      for (const r of f.references) writeText(`- ${r}`, { indent: 10 });
    }
    drawRule(4, 8);
  }

  if (ops.length > 0 || pageStreams.length === 0) {
    flushPage();
  }

  const totalPages = pageStreams.length;
  const pageCount = totalPages;
  const firstPageObj = 6;
  const kidsRefs = Array.from({ length: pageCount }, (_, i) => `${firstPageObj + i * 2} 0 R`).join(" ");

  const objects: Array<{ id: number; body: string }> = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: `<< /Type /Pages /Kids [${kidsRefs}] /Count ${pageCount} >>` },
    { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    { id: 4, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>" },
    { id: 5, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>" },
  ];

  for (let i = 0; i < pageCount; i++) {
    const pageId = firstPageObj + i * 2;
    const contentId = pageId + 1;
    const footer = `BT /F1 8 Tf 1 0 0 1 ${LEFT_MARGIN} 32 Tm (${escapePdfLiteral(`Page ${i + 1} of ${totalPages} - Riftor Security Assessment Report`)}) Tj ET`;
    const stream = [...pageStreams[i]!, footer].join("\n");
    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentId} 0 R >>`,
    });
    objects.push({
      id: contentId,
      body: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    });
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets[obj.id] = pdf.length;
    pdf += `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
  }

  const xrefOffset = pdf.length;
  const size = objects.length + 1;
  pdf += `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objects.length; id++) {
    pdf += `${String(offsets[id]!).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return pdf;
}
