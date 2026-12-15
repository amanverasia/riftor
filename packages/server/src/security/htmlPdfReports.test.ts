import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/database.ts";
import { SAMPLE_JWT, seedSampleEngagement } from "../db/sampleEngagement.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { ReportRedactor } from "./redact.ts";
import {
  generateHtmlReport,
  generatePdfReport,
  generateReport,
  type ReportContext,
} from "./reports.ts";

function verifyPdfStructure(bytes: Uint8Array): { text: string; objectCount: number; pageCount: number } {
  const text = Buffer.from(bytes).toString("latin1");
  expect(text.startsWith("%PDF-1.4\n")).toBe(true);
  expect(text.endsWith("%%EOF\n")).toBe(true);

  const startxrefMatch = text.match(/startxref\n(\d+)\n%%EOF\n$/);
  expect(startxrefMatch).not.toBeNull();
  const xrefOffset = Number(startxrefMatch![1]);
  expect(text.slice(xrefOffset, xrefOffset + 5)).toBe("xref\n");

  const trailerIndex = text.indexOf("\ntrailer\n", xrefOffset);
  expect(trailerIndex).toBeGreaterThan(xrefOffset);
  const xrefSection = text.slice(xrefOffset, trailerIndex);
  const xrefLines = xrefSection.split("\n");
  expect(xrefLines[0]).toBe("xref");
  const [firstId, countStr] = xrefLines[1]!.split(" ");
  expect(Number(firstId)).toBe(0);
  const size = Number(countStr);
  expect(xrefLines[2]).toBe("0000000000 65535 f ");

  for (let objId = 1; objId < size; objId++) {
    const entry = xrefLines[2 + objId]!;
    expect(entry).toMatch(/^\d{10} 00000 n $/);
    const offset = Number(entry.slice(0, 10));
    expect(text.slice(offset, offset + `${objId} 0 obj\n`.length)).toBe(`${objId} 0 obj\n`);
  }

  const trailerSection = text.slice(trailerIndex);
  expect(trailerSection).toContain(`/Size ${size}`);
  expect(trailerSection).toContain("/Root 1 0 R");

  const countMatch = text.match(/\/Type \/Pages \/Kids \[[^\]]+\] \/Count (\d+)/);
  expect(countMatch).not.toBeNull();
  return { text, objectCount: size - 1, pageCount: Number(countMatch![1]) };
}

describe("HTML and PDF report exports", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let context: ReportContext;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-html-pdf-unit-"));
    stores = new RiftorStores(openDatabase(":memory:"), tmpDir);
    const sample = seedSampleEngagement(stores);
    context = {
      ...sample,
      methodology: stores.listMethodology(sample.engagement.id),
      chainValid: stores.verifyEvidenceChain(sample.engagement.id).valid,
      reviewFilter: "non_rejected",
    };
  });

  afterAll(() => {
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("renders self-contained HTML with XSS escaping, coverage, review decisions, and receipt provenance", () => {
    const approved = context.findings.find((f) => f.reviewState === "approved")!;
    const rejected = context.findings.find((f) => f.reviewState === "rejected")!;
    const receipt = context.evidence.find((e) => e.findingId === approved.id)!;

    const hostileContext: ReportContext = {
      ...context,
      findings: context.findings.map((f) =>
        f.id === approved.id
          ? {
              ...f,
              title: `${f.title} <script>alert(1)</script>`,
              description: `${f.description} <img src=x onerror=alert(1)>`,
            }
          : f,
      ),
    };

    const html = generateReport("html", hostileContext);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("Stored evidence chain:");
    expect(html).toContain("Verified");
    expect(html).toContain(approved.reviewedBy!);
    expect(html).toContain(receipt.id);
    expect(html).toContain(receipt.sha256.slice(0, 16));
    expect(html).not.toContain(rejected.title);

    const allHtml = generateReport("html", { ...context, reviewFilter: "all" });
    expect(allHtml).toContain(rejected.title);

    const approvedOnlyHtml = generateReport("html", { ...context, reviewFilter: "approved" });
    expect(approvedOnlyHtml).toContain(approved.title);
    for (const f of context.findings.filter((item) => item !== approved)) {
      expect(approvedOnlyHtml).not.toContain(f.title);
    }

    const legacyHtml = generateHtmlReport(context.engagement, context.findings, context.evidence);
    expect(legacyHtml).toContain("<!DOCTYPE html>");
    expect(legacyHtml).toContain(approved.title);
  });

  test("renders valid multi-page PDF 1.4 with exact xref offsets, escaping, and receipt citations", () => {
    const approved = context.findings.find((f) => f.reviewState === "approved")!;
    const rejected = context.findings.find((f) => f.reviewState === "rejected")!;
    const receipt = context.evidence.find((e) => e.findingId === approved.id)!;

    const extraFindings = Array.from({ length: 10 }, (_, idx) => ({
      ...approved,
      id: `fnd_extra_${idx}`,
      number: 50 + idx,
      title: `Paginated Check #${idx} (parens & backslash \\ test)`,
      description: `Detailed reproduction text for check ${idx} across multiple paragraphs and controls.\n` +
        "Repeats verification metadata across lines to exercise PDF pagination boundaries reliably.",
      steps: [
        `Send request ${idx} with header (X-Probe: \\test-${idx})`,
        `Observe response status 200 and verify evidence reference`,
      ],
    }));

    const pdfBytes = generatePdfReport({
      ...context,
      findings: [...context.findings, ...extraFindings],
    });
    const parsed = verifyPdfStructure(pdfBytes);
    expect(parsed.pageCount).toBeGreaterThanOrEqual(2);
    expect(parsed.text).toContain("Security Assessment Report");
    expect(parsed.text).toContain("Executive Summary");
    expect(parsed.text).toContain("Scope & Coverage");
    expect(parsed.text).toContain(approved.reviewedBy!);
    expect(parsed.text).toContain(receipt.id);
    expect(parsed.text).toContain(receipt.sha256.slice(0, 16));
    expect(parsed.text).toContain("\\(parens & backslash \\\\ test\\)");
    expect(parsed.text).toContain(`Page 1 of ${parsed.pageCount}`);
    expect(parsed.text).toContain(`Page ${parsed.pageCount} of ${parsed.pageCount}`);
    expect(parsed.text).not.toContain(rejected.title);

    const allPdf = Buffer.from(generatePdfReport({ ...context, reviewFilter: "all" })).toString("latin1");
    expect(allPdf).toContain(rejected.title);
  });

  test("applies shared deterministic redactor to HTML and PDF without mutating evidence", () => {
    for (const format of ["html", "pdf"] as const) {
      const redactor = new ReportRedactor();
      const output = generateReport(format, { ...context, redacted: true, redactor });
      expect(redactor.summary.totalReplacements).toBeGreaterThan(0);
      expect(output).not.toContain("rft_fake_bearer_token_1234567890");
      expect(output).not.toContain("riftor_sample_cookie_9f8e7d6c");
      expect(output).not.toContain("sk_test_fake_riftor_key_0001");
      expect(output).not.toContain("/Users/sample-operator");
      expect(output).not.toContain(SAMPLE_JWT);
      expect(output).toContain("[REDACTED_BEARER_1]");
    }
    expect(stores.verifyEvidenceChain(context.engagement.id)).toEqual({ valid: true, count: 5 });
  });
});

describe("HTTP /api/engagements/:id/report HTML & PDF routes", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagementId: string;
  let engagementSlug: string;
  let viewerToken: string;
  let operatorToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-html-pdf-http-"));
    srv = await startRiftorServer({ dataDir: tmpDir, host: "127.0.0.1", port: 0, authToken: "html-pdf-admin-token" });
    const sample = seedSampleEngagement(srv.stores);
    engagementId = sample.engagement.id;
    engagementSlug = sample.engagement.slug;
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Report Viewer", role: "viewer" }).rawToken;
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Report Operator", role: "operator" }).rawToken;
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const getReport = (query: string, token: string) =>
    fetch(`${srv.url}/api/engagements/${engagementId}/report${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

  test("serves redacted HTML & PDF JSON/raw downloads and enforces viewer 403 on unredacted requests", async () => {
    expect((await getReport("?format=html&redacted=false", viewerToken)).status).toBe(403);
    expect((await getReport("?format=pdf&redacted=false", viewerToken)).status).toBe(403);
    expect((await getReport("?format=pdf&raw=1&redacted=false", viewerToken)).status).toBe(403);

    const htmlRes = await getReport("?format=html", viewerToken);
    expect(htmlRes.status).toBe(200);
    const htmlJson = (await htmlRes.json()) as {
      format: string;
      content: string;
      redacted: boolean;
      redactionSummary: { totalReplacements: number };
    };
    expect(htmlJson.format).toBe("html");
    expect(htmlJson.redacted).toBe(true);
    expect(htmlJson.redactionSummary.totalReplacements).toBeGreaterThan(0);
    expect(htmlJson.content).toContain("<!DOCTYPE html>");
    expect(htmlJson.content).not.toContain("rft_fake_bearer_token_1234567890");
    expect(htmlJson.content).toContain("[REDACTED_BEARER_1]");

    const pdfRes = await getReport("?format=pdf", viewerToken);
    expect(pdfRes.status).toBe(200);
    const pdfJson = (await pdfRes.json()) as {
      format: string;
      encoding: string;
      content: string;
      redacted: boolean;
      redactionSummary: { totalReplacements: number };
    };
    expect(pdfJson.format).toBe("pdf");
    expect(pdfJson.encoding).toBe("base64");
    expect(pdfJson.redacted).toBe(true);
    expect(pdfJson.redactionSummary.totalReplacements).toBeGreaterThan(0);

    const decodedPdf = Buffer.from(pdfJson.content, "base64");
    const parsedPdf = verifyPdfStructure(decodedPdf);
    expect(parsedPdf.text).not.toContain("rft_fake_bearer_token_1234567890");
    expect(parsedPdf.text).toContain("[REDACTED_BEARER_1]");

    const rawPdfRes = await getReport("?format=pdf&raw=1", operatorToken);
    expect(rawPdfRes.status).toBe(200);
    expect(rawPdfRes.headers.get("Content-Type")).toBe("application/pdf");
    expect(rawPdfRes.headers.get("Content-Disposition")).toBe(
      `attachment; filename="${engagementSlug}-report.pdf"`,
    );
    const rawPdfBytes = new Uint8Array(await rawPdfRes.arrayBuffer());
    const parsedRaw = verifyPdfStructure(rawPdfBytes);
    expect(parsedRaw.text).not.toContain("rft_fake_bearer_token_1234567890");

    const unredactedHtml = (await (await getReport("?format=html&redacted=false", operatorToken)).json()) as {
      content: string;
      redacted: boolean;
    };
    expect(unredactedHtml.redacted).toBe(false);
    expect(unredactedHtml.content).toContain("rft_fake_bearer_token_1234567890");

    expect(srv.stores.verifyEvidenceChain(engagementId)).toEqual({ valid: true, count: 5 });
  });
});
