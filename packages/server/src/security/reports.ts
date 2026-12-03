import {
  severityRank,
  type Engagement,
  type Evidence,
  type Finding,
} from "@riftor/contracts";

export function generateMarkdownReport(
  engagement: Engagement,
  findings: Finding[],
  evidence: Evidence[],
): string {
  const sorted = [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  const counts = {
    critical: sorted.filter((f) => f.severity === "critical").length,
    high: sorted.filter((f) => f.severity === "high").length,
    medium: sorted.filter((f) => f.severity === "medium").length,
    low: sorted.filter((f) => f.severity === "low").length,
    info: sorted.filter((f) => f.severity === "info").length,
  };
  const evById = new Map(evidence.map((e) => [e.id, e]));

  let md = `# Security Assessment Report — ${engagement.name}\n\n`;
  md += `**Date:** ${new Date().toISOString().split("T")[0]}\n`;
  md += `**Target:** ${engagement.scope.target}\n`;
  md += `**Platform:** ${engagement.scope.platform || "N/A"}\n`;
  md += `**In-Scope:** ${engagement.scope.inScope.join(", ") || "(none)"}\n`;
  md += `**Out-of-Scope:** ${engagement.scope.outOfScope.join(", ") || "(none)"}\n\n`;

  md += `## Executive Summary\n\n`;
  md += `Total findings: **${findings.length}**\n\n`;
  md += `| Severity | Count |\n| --- | --- |\n`;
  md += `| Critical | ${counts.critical} |\n`;
  md += `| High | ${counts.high} |\n`;
  md += `| Medium | ${counts.medium} |\n`;
  md += `| Low | ${counts.low} |\n`;
  md += `| Info | ${counts.info} |\n\n`;

  md += `## Findings\n\n`;
  for (const f of sorted) {
    md += `### #${f.number} [${f.severity.toUpperCase()}] ${f.title}\n\n`;
    md += `- **Status:** ${f.status} | **Confidence:** ${f.confidence}\n`;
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
    const attached = f.evidenceIds.map((id) => evById.get(id)).filter(Boolean) as Evidence[];
    if (attached.length > 0) {
      md += `**Evidence**\n\n`;
      for (const ev of attached) {
        md += `- ${ev.title} (\`${ev.kind}\`, sha256: \`${ev.sha256.slice(0, 16)}\`)\n`;
      }
      md += `\n`;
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

export function generateHackerOneReport(
  engagement: Engagement,
  findings: Finding[],
): string {
  const active = [...findings]
    .filter((f) => f.status === "open" || f.status === "confirmed")
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity));

  if (active.length === 0) return `# No open or confirmed findings for ${engagement.name}.\n`;

  return active
    .map((f) => {
      const parts = [
        `## ${f.title}`,
        `**Target:** ${engagement.scope.target}`,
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
      return parts.join("\n");
    })
    .join("\n\n---\n\n");
}

export function generateJsonReport(
  engagement: Engagement,
  findings: Finding[],
  evidence: Evidence[],
): string {
  return JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      engagement,
      findings,
      evidence,
    },
    null,
    2,
  );
}

function sarifLevel(sev: Finding["severity"]): "error" | "warning" | "note" {
  if (sev === "critical" || sev === "high") return "error";
  if (sev === "medium") return "warning";
  return "note";
}

export function generateSarifReport(
  engagement: Engagement,
  findings: Finding[],
): string {
  const activeFindings = findings.filter((f) => f.status !== "fixed" && f.status !== "duplicate");
  const rules = activeFindings.map((f) => ({
    id: f.cwe || `RIFTOR-${f.number}`,
    name: f.title,
    shortDescription: { text: f.title },
    fullDescription: { text: f.description || f.title },
    properties: {
      severity: f.severity,
      ...(f.cvss ? { cvss: f.cvss } : {}),
    },
  }));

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
    },
  }));

  return JSON.stringify(
    {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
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
