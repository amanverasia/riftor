import type {
  Asset,
  AssetCoverageStatus,
  Engagement,
  Evidence,
  EvidenceSummary,
  Finding,
  FindingConfidence,
  FindingReviewState,
  FindingSeverity,
  FindingStatus,
} from "@riftor/contracts";
import type { RiftorStores } from "./stores.ts";
import { scaffoldEngagementWorkdir } from "./workdir.ts";

export const SAMPLE_ENGAGEMENT_NAME = "Sample Engagement — Acme Corp";

const SYNTHETIC_NOTE =
  "SYNTHETIC FIXTURE: invented records for the reserved .test namespace. No target was contacted and no capture was observed.";
const FAKE_BEARER = "rft_fake_bearer_token_1234567890";
const FAKE_COOKIE = "riftor_sample_cookie_9f8e7d6c";
// This fixture uses an unsupported algorithm and has no cryptographic signature.
export const SAMPLE_JWT = [
  Buffer.from(JSON.stringify({ typ: "JWT", alg: "RIFTOR_FIXTURE_ONLY" })).toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "sample-user", purpose: "redaction-fixture" })).toString("base64url"),
  "INVALID_SIGNATURE",
].join(".");
const FAKE_API_KEY = "sk_test_fake_riftor_key_0001";
const FAKE_POC_PATH = "/Users/sample-operator/engagements/acme/poc.py";

export interface SeedSampleEngagementResult {
  engagement: Engagement;
  assets: Asset[];
  findings: Finding[];
  evidence: Evidence[];
}

interface FindingFixture {
  title: string;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  status: FindingStatus;
  reviewState: FindingReviewState;
  reviewRationale?: string;
  description: string;
  endpoint: string;
  steps: string[];
  impact: string;
  remediation?: string;
  cvss?: string;
  cwe: string;
  references: string[];
  tags: string[];
  assetId: string;
}

function samplePocArtifact(): string {
  // Documentation only: deliberately no imports, network calls, or executable statements.
  return `# INERT SAMPLE ARTIFACT — DO NOT USE
# This is a prose-only, synthetic .test record, not a live capture or runnable PoC.
# No request was sent and no target was contacted.

Synthetic record path: ${FAKE_POC_PATH}
Invented credential labels: ${FAKE_BEARER}; ${FAKE_API_KEY}
Comparison record A: GET /api/v1/orders/SAMPLE-1001 with account A -> 200, account A only.
Comparison record B: same request with account B -> 200, account A data (invented).
Inert placeholder: "requests" is deliberately not imported and no code is provided.
${SYNTHETIC_NOTE}
`;
}

function sampleCurl(path: string): string {
  return [
    "# SYNTHETIC DISPLAY STRING — not executed by the seeder",
    `curl --request GET --url 'https://app.acme-sample.test${path}'`,
    `  --header 'Authorization: Bearer ${FAKE_BEARER}'`,
    `  --header 'Cookie: session_id=${FAKE_COOKIE}'`,
  ].join(" \\\n");
}

export function seedSampleEngagement(stores: RiftorStores): SeedSampleEngagementResult {
  const result = stores.db.transaction((): SeedSampleEngagementResult => {
    const engagement = stores.createEngagement(
      {
        name: SAMPLE_ENGAGEMENT_NAME,
        noiseProfile: "quiet",
        scope: {
          target: "*.acme-sample.test",
          platform: "Synthetic fixture",
          inScope: ["*.acme-sample.test"],
          outOfScope: ["payments.acme-sample.test", "*.internal.acme-sample.test"],
          mode: "strict",
          notes: SYNTHETIC_NOTE,
        },
      },
      { skipScaffold: true },
    );

    const root = stores.listAssets(engagement.id).find((asset) => asset.kind === "root_domain");
    if (!root) throw new Error("Sample engagement root asset was not created");
    stores.updateAssetCoverage(root.id, "in_progress");

    const added = stores.bulkAddAssets(engagement.id, [
      {
        kind: "subdomain",
        value: "app.acme-sample.test",
        parentValue: root.value,
        tags: ["sample", "web"],
        metadata: { synthetic: true, note: "Invented web application label" },
      },
      {
        kind: "subdomain",
        value: "api.acme-sample.test",
        parentValue: root.value,
        tags: ["sample", "api"],
        metadata: { synthetic: true, note: "Invented API label" },
      },
      {
        kind: "app",
        value: "https://app.acme-sample.test",
        parentValue: root.value,
        tags: ["sample", "portal"],
        metadata: { synthetic: true, note: "Reserved .test application URL" },
      },
      {
        kind: "endpoint",
        value: "https://app.acme-sample.test/api/v1/orders/SAMPLE-1001",
        parentValue: root.value,
        tags: ["sample", "comparison-pair"],
        metadata: { synthetic: true, capture: "invented" },
      },
      {
        kind: "endpoint",
        value: "https://app.acme-sample.test/api/v1/profile",
        parentValue: root.value,
        tags: ["sample", "profile"],
        metadata: { synthetic: true, capture: "invented" },
      },
      {
        kind: "subdomain",
        value: "payments.acme-sample.test",
        parentValue: root.value,
        tags: ["sample", "out-of-scope"],
        metadata: { synthetic: true, excluded: true },
      },
    ]);
    const app = added.assets.find((asset) => asset.kind === "subdomain" && asset.value === "app.acme-sample.test");
    const api = added.assets.find((asset) => asset.value === "api.acme-sample.test");
    const portal = added.assets.find((asset) => asset.kind === "app");
    const order = added.assets.find((asset) => asset.value.includes("/orders/"));
    const profile = added.assets.find((asset) => asset.value.endsWith("/profile"));
    const payments = added.assets.find((asset) => asset.value === "payments.acme-sample.test");
    if (!app || !api || !portal || !order || !profile || !payments) {
      throw new Error("Sample engagement assets were not created");
    }
    const coverage: Array<[string, AssetCoverageStatus]> = [
      [app.id, "tested"],
      [api.id, "in_progress"],
      [portal.id, "tested"],
      [order.id, "tested"],
      [profile.id, "untested"],
      [payments.id, "out_of_scope"],
    ];
    for (const [assetId, status] of coverage) stores.updateAssetCoverage(assetId, status);

    const methodologyNotes: Record<string, string> = {
      "Subdomain enumeration": "Synthetic labels only; no enumeration was run.",
      "Technology fingerprinting": "Invented web/API labels for UI review; no service was fingerprinted.",
      "API endpoint enumeration": "Two invented endpoint records; no discovery traffic was generated.",
      "IDOR (horizontal privilege escalation)": "Prewritten account A/B comparison receipts; not a live validation.",
      "Security headers review": "Header observations are invented for the sample report.",
      "Cookie flags (Secure, HttpOnly, SameSite)": "Fake cookie fixture only; no browser or server was used.",
      "JWT vulnerabilities": "The token is an unsigned, obviously fake display fixture.",
      "Default credentials": "Not assessed; no authentication attempt is represented.",
    };
    for (const item of stores.listMethodology(engagement.id)) {
      const note = methodologyNotes[item.name];
      if (note) stores.toggleMethodology(engagement.id, item.id, true, note);
    }

    const findings: Finding[] = [];
    const finding = (fixture: FindingFixture): Finding => {
      const created = stores.addFinding(engagement.id, {
        ...fixture,
        assetIds: [fixture.assetId],
        description: `${fixture.description}\n\n${SYNTHETIC_NOTE}`,
        steps: [...fixture.steps, `Fixture credential label: ${FAKE_BEARER}.`],
        references: [...fixture.references, "https://example.invalid/riftor/synthetic-fixture"],
        tags: [...fixture.tags, "synthetic", "sample-only"],
        reviewState: fixture.reviewState,
        reviewRationale: fixture.reviewRationale,
        reviewedBy: fixture.reviewState === "needs_review" ? undefined : "Sample reviewer",
        reviewedAt: fixture.reviewState === "needs_review" ? undefined : engagement.createdAt,
      });
      findings.push(created.finding);
      return created.finding;
    };

    const idor = finding({
      title: "Synthetic IDOR: order records visible across sample accounts",
      severity: "critical",
      confidence: "high",
      status: "confirmed",
      reviewState: "approved",
      reviewRationale: "The two synthetic receipts illustrate the same decision.",
      description:
        "The invented comparison records show account B receiving account A's sample order. This is a UI/report fixture, not a verified vulnerability.",
      endpoint: "https://app.acme-sample.test/api/v1/orders/SAMPLE-1001",
      steps: [
        "Read the two attached prewritten comparison records; do not send them.",
        `Compare the invented owner fields while noting the fake Authorization value ${FAKE_BEARER}.`,
        `The display cookie session_id=${FAKE_COOKIE} is synthetic and non-live.`,
      ],
      impact: "In this invented scenario, one sample account could read another sample order.",
      remediation: "Enforce ownership on every order lookup; add an authorization regression test.",
      cvss: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:L/A:N",
      cwe: "CWE-639",
      references: ["https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/"],
      tags: ["idor", "comparison-pair"],
      assetId: order.id,
    });
    const headers = finding({
      title: "Synthetic sample: missing browser security headers",
      severity: "high",
      confidence: "medium",
      status: "open",
      reviewState: "needs_more_evidence",
      reviewRationale: "A second invented receipt would illustrate consistent coverage.",
      description: "An invented response omits Content-Security-Policy and Strict-Transport-Security for report formatting.",
      endpoint: "https://app.acme-sample.test/",
      steps: [
        "Inspect the attached invented response; no HTTP request is required or implied.",
        `The display API key ${FAKE_API_KEY} is intentionally non-live.`,
      ],
      impact: "The fictional application would have less defense-in-depth against browser attacks.",
      remediation: "Set a tested CSP and HSTS policy after deployment review.",
      cwe: "CWE-693",
      references: ["https://owasp.org/www-project-secure-headers/"],
      tags: ["headers"],
      assetId: app.id,
    });
    const jwt = finding({
      title: "Synthetic sample: long-lived sample session token",
      severity: "medium",
      confidence: "low",
      status: "fixed",
      reviewState: "needs_review",
      description: `An invented token ${SAMPLE_JWT} illustrates token redaction and remediation-state rendering.`,
      endpoint: "https://app.acme-sample.test/api/v1/profile",
      steps: [
        "Review the fake JWT text in this fixture; it is not accepted by any service.",
        `The sample operator path ${FAKE_POC_PATH} is included solely for redaction testing.`,
      ],
      impact: "No real impact: this is a fixed, invented session-lifetime example.",
      remediation: "The sample marks token lifetime reduced and rotation complete.",
      cwe: "CWE-613",
      references: ["https://cwe.mitre.org/data/definitions/613.html"],
      tags: ["session", "redaction"],
      assetId: profile.id,
    });
    const verbose = finding({
      title: "Synthetic sample: verbose error detail in an invented response",
      severity: "low",
      confidence: "medium",
      status: "duplicate",
      reviewState: "rejected",
      reviewRationale: "This synthetic record duplicates the expected diagnostic behavior.",
      description: "A made-up error body demonstrates informational disclosure wording without representing a real defect.",
      endpoint: "https://api.acme-sample.test/api/v1/status",
      steps: [
        "Read the attached invented error response as display data only.",
        `No live service uses ${FAKE_BEARER} or the cookie ${FAKE_COOKIE}.`,
      ],
      impact: "Only fictional diagnostic detail is exposed in this duplicate sample.",
      remediation: "Use a generic client error and keep diagnostics in access-controlled logs.",
      cwe: "CWE-209",
      references: ["https://cwe.mitre.org/data/definitions/209.html"],
      tags: ["error-handling"],
      assetId: api.id,
    });
    if (findings.length !== 4 || !idor || !headers || !jwt || !verbose) {
      throw new Error("Sample engagement findings were not created");
    }

    const addEvidence = (
      findingRecord: Finding,
      input: {
        kind: "http_exchange" | "caido_request" | "poc_script";
        title: string;
        rawRequest?: string;
        rawResponse?: string;
        curlCommand?: string;
        content?: string;
        filename?: string;
        filePath?: string;
        caidoRequestId?: string;
        assetId?: string;
      },
    ): EvidenceSummary => stores.addEvidence(engagement.id, {
      ...input,
      findingId: findingRecord.id,
      source: input.kind === "caido_request" ? "caido" : input.kind === "http_exchange" ? "http" : "manual",
    });

    const baselineRequest = [
      "GET /api/v1/orders/SAMPLE-1001 HTTP/1.1",
      "Host: app.acme-sample.test",
      `Authorization: Bearer ${FAKE_BEARER}`,
      `Cookie: session_id=${FAKE_COOKIE}`,
      `X-Api-Key: ${FAKE_API_KEY}`,
      "X-Sample-Account: account-a",
      "X-Synthetic-Fixture: true",
      "",
    ].join("\r\n");
    const baselineResponse = [
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "X-Synthetic-Fixture: true",
      "",
      JSON.stringify({ orderId: "SAMPLE-1001", owner: "account-a", total: "42.00", synthetic: true }),
    ].join("\r\n");
    addEvidence(idor, {
      kind: "http_exchange",
      title: "INVENTED baseline — sample account A reads its own order",
      rawRequest: baselineRequest,
      rawResponse: baselineResponse,
      curlCommand: sampleCurl("/api/v1/orders/SAMPLE-1001"),
      assetId: order.id,
    });
    const comparisonRequest = baselineRequest.replace("X-Sample-Account: account-a", "X-Sample-Account: account-b");
    const comparisonResponse = [
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "X-Synthetic-Fixture: true",
      "",
      JSON.stringify({ orderId: "SAMPLE-1001", owner: "account-a", viewer: "account-b", synthetic: true }),
    ].join("\r\n");
    addEvidence(idor, {
      kind: "http_exchange",
      title: "INVENTED comparison — sample account B receives account A order",
      rawRequest: comparisonRequest,
      rawResponse: comparisonResponse,
      curlCommand: sampleCurl("/api/v1/orders/SAMPLE-1001"),
      assetId: order.id,
    });
    addEvidence(idor, {
      kind: "poc_script",
      title: "INERT prose-only sample comparison record (not a runnable PoC)",
      filename: "sample-inert-record.py",
      filePath: FAKE_POC_PATH,
      content: samplePocArtifact(),
    });
    addEvidence(headers, {
      kind: "caido_request",
      title: "INVENTED Caido receipt — sample response headers",
      caidoRequestId: "sample-caido-acme-0001",
      rawRequest: [
        "GET / HTTP/1.1",
        "Host: app.acme-sample.test",
        `Authorization: Bearer ${FAKE_BEARER}`,
        `X-Api-Key: ${FAKE_API_KEY}`,
        "X-Synthetic-Fixture: true",
        "",
      ].join("\r\n"),
      rawResponse: [
        "HTTP/1.1 200 OK",
        "Content-Type: text/html",
        "Set-Cookie: session_id=riftor_sample_cookie_9f8e7d6c; Path=/",
        "X-Synthetic-Fixture: true",
        "",
        "<html><body>Synthetic Acme sample</body></html>",
      ].join("\r\n"),
      curlCommand: sampleCurl("/"),
      assetId: app.id,
    });
    addEvidence(jwt, {
      kind: "http_exchange",
      title: "INVENTED profile response with an obviously fake JWT",
      rawRequest: [
        "GET /api/v1/profile HTTP/1.1",
        "Host: app.acme-sample.test",
        `Authorization: Bearer ${SAMPLE_JWT}`,
        `Cookie: session_id=${FAKE_COOKIE}`,
        "X-Synthetic-Fixture: true",
        "",
      ].join("\r\n"),
      rawResponse: [
        "HTTP/1.1 200 OK",
        "Content-Type: application/json",
        "X-Synthetic-Fixture: true",
        "",
        JSON.stringify({ user: "sample-user", tokenState: "invented", synthetic: true }),
      ].join("\r\n"),
      assetId: profile.id,
    });

    stores.addExplorationNode(engagement.id, {
      kind: "goal",
      title: "Review the synthetic Acme sample dataset",
      detail: `${SYNTHETIC_NOTE} This goal exercises graph and report views only.`,
      status: "in_progress",
      anchorAssetIds: [root.id, app.id],
    });
    stores.addExplorationNode(engagement.id, {
      kind: "fact",
      title: "Prewritten account A/B comparison pair",
      detail: "Two invented HTTP receipts support side-by-side evidence comparison; neither is a live capture.",
      status: "proven",
      anchorAssetIds: [order.id],
    });
    stores.addExplorationNode(engagement.id, {
      kind: "finding",
      title: "Synthetic findings cover four severity levels",
      detail: "Critical, high, medium, and low records demonstrate mixed remediation statuses.",
      status: "completed",
      anchorAssetIds: [order.id, app.id, profile.id, api.id],
    });

    stores.addNote(engagement.id, `${SYNTHETIC_NOTE} Use this engagement to explore Mission Control and exports.`, "sample-seeder");
    stores.addNote(
      engagement.id,
      `Redaction fixture labels: ${FAKE_BEARER}; ${FAKE_COOKIE}; ${FAKE_API_KEY}; ${FAKE_POC_PATH}.`,
      "sample-seeder",
    );
    stores.addNote(engagement.id, "Out-of-scope sample label: payments.acme-sample.test. No testing is implied.", "sample-seeder");

    const evidence = stores.listEvidence(engagement.id);
    const chain = stores.verifyEvidenceChain(engagement.id);
    if (evidence.length < 4 || !chain.valid) {
      throw new Error(`Sample evidence chain is invalid${chain.brokenAtId ? ` at ${chain.brokenAtId}` : ""}`);
    }
    return {
      engagement,
      assets: stores.listAssets(engagement.id),
      findings: stores.listFindings(engagement.id),
      evidence,
    };
  }).immediate();

  void scaffoldEngagementWorkdir(result.engagement.workdir, result.engagement.scope);
  return result;
}
