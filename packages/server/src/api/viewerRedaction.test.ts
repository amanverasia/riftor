import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentSession,
  Engagement,
  EngagementSnapshot,
  Evidence,
  Finding,
  ServerWsEvent,
  SessionMessage,
} from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { redactForViewer, redactWsEventForViewer } from "../security/viewerRedaction.ts";

// Obviously fake, non-live fixture secrets (same style as redact.test.ts).
const BEARER = "obvious-fake-bearer-token-123";
const COOKIE = "obvious-fake-cookie-value";
const PASSWORD = "obvious-fake-password";
const SESSION_COOKIE = "obvious-fake-session-value";
const RESPONSE_TOKEN = "obvious-fake-response-token";
const LOCAL_PATH = "/Users/sample-operator/loot.txt";
const SECRETS = [BEARER, COOKIE, PASSWORD, SESSION_COOKIE, RESPONSE_TOKEN, LOCAL_PATH];

function expectNoSecrets(text: string): void {
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
  expect(text).toContain("[REDACTED_");
}

describe("viewer redaction at read/broadcast time (#134)", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagement: Engagement;
  let evidence: Evidence;
  let finding: Finding;
  let session: AgentSession;
  let viewerToken: string;
  let operatorToken: string;

  async function api(path: string, init: RequestInit = {}, token = srv.config.authToken) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-viewer-redaction-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });

    const created = await api("/api/engagements", {
      method: "POST",
      body: JSON.stringify({
        name: "Viewer Redaction Fixture",
        scope: { target: "target.test", inScope: ["target.test"], outOfScope: [], mode: "strict" },
      }),
    });
    engagement = ((await created.json()) as { engagement: Engagement }).engagement;

    finding = srv.stores.addFinding(engagement.id, {
      title: "Fixture finding title",
      severity: "high",
      description: `Reproduced with Authorization: Bearer ${BEARER} and saved to ${LOCAL_PATH}`,
      endpoint: "https://target.test/login",
      steps: [`curl -H "Authorization: Bearer ${BEARER}" https://target.test/login`],
    }).finding;

    const { id: evidenceId } = srv.stores.addEvidence(engagement.id, {
      findingId: finding.id,
      kind: "http_exchange",
      title: `Login exchange fixture, see ${LOCAL_PATH}`,
      rawRequest:
        `POST /login HTTP/1.1\r\nHost: target.test\r\nAuthorization: Bearer ${BEARER}\r\n` +
        `Cookie: sid=${COOKIE}\r\n\r\npassword=${PASSWORD}`,
      rawResponse:
        `HTTP/1.1 200 OK\r\nSet-Cookie: Session=${SESSION_COOKIE}; HttpOnly\r\n\r\n` +
        `{"token":"${RESPONSE_TOKEN}"}`,
      curlCommand: `curl -H "Authorization: Bearer ${BEARER}" -b "sid=${COOKIE}" https://target.test/login`,
      source: "manual",
    });
    evidence = srv.stores.getEvidence(engagement.id, [evidenceId])[0]!;

    session = srv.stores.createSessionRecord({
      engagementId: engagement.id,
      machineId: "mch_local",
      provider: "omp",
      role: "recon",
      title: "Fixture session",
      workdir: tmpDir,
    });
    srv.stores.appendSessionMessage({
      sessionId: session.id,
      role: "tool",
      kind: "tool_result",
      content: `Tool output Authorization: Bearer ${BEARER}; Cookie: sid=${COOKIE}; loot at ${LOCAL_PATH}`,
      toolName: "curl",
      toolInput: { command: `curl -H "Authorization: Bearer ${BEARER}"`, nested: { cookie: `sid=${COOKIE}` } },
    });

    srv.stores.createApproval({
      engagementId: engagement.id,
      sessionId: session.id,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Fixture approval",
      message: `Run curl with Authorization: Bearer ${BEARER}`,
      details: {
        command: `curl -H "Authorization: Bearer ${BEARER}" https://target.test/login`,
        loot: LOCAL_PATH,
      },
    });

    viewerToken = srv.stores.tokens.createAccessToken({ label: "Fixture viewer", role: "viewer" }).rawToken;
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Fixture operator", role: "operator" }).rawToken;
  }, 60_000);

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("unit: viewer projection redacts a copy, operator gets the same object back, input unmutated", () => {
    const viewer = { isMaster: false, role: "viewer" as const, label: "Fixture viewer" };
    const operator = { isMaster: false, role: "operator" as const, label: "Fixture operator" };
    const projected = redactForViewer(viewer, evidence);
    expect(projected).not.toBe(evidence);
    expectNoSecrets(projected.rawRequest ?? "");
    expectNoSecrets(projected.rawResponse ?? "");
    expectNoSecrets(projected.curlCommand ?? "");
    expect(evidence.rawRequest).toContain(BEARER);
    expect(redactForViewer(operator, evidence)).toBe(evidence);
    expect(redactForViewer(null, evidence)).toBe(evidence);

    const wsProjected = redactWsEventForViewer({ type: "evidence.created", evidence });
    if (wsProjected.type !== "evidence.created") throw new Error("expected evidence.created");
    expectNoSecrets(wsProjected.evidence.title);
    expect(evidence.curlCommand).toContain(BEARER);
  });

  test("GET evidence, snapshot and findings are redacted for viewers, raw for operators, storage untouched", async () => {
    const storedBefore = srv.stores.listEvidence(engagement.id);

    const viewerEvidenceRes = await api(`/api/engagements/${engagement.id}/evidence?ids=${evidence.id}`, {}, viewerToken);
    expect(viewerEvidenceRes.status).toBe(200);
    const viewerEvidenceText = await viewerEvidenceRes.text();
    expectNoSecrets(viewerEvidenceText);
    const viewerEvidence = JSON.parse(viewerEvidenceText) as { evidence: Evidence[]; chainValid: boolean };
    expect(viewerEvidence.chainValid).toBe(true);
    expect(viewerEvidence.evidence.map((e) => [e.id, e.sha256])).toEqual(storedBefore.map((e) => [e.id, e.sha256]));
    expect(viewerEvidence.evidence[0]!.rawRequest).toContain("[REDACTED_BEARER_");

    const operatorEvidenceRes = await api(`/api/engagements/${engagement.id}/evidence?ids=${evidence.id}`, {}, operatorToken);
    const operatorEvidenceText = await operatorEvidenceRes.text();
    expect(operatorEvidenceText).toContain(BEARER);
    expect(operatorEvidenceText).toContain(COOKIE);

    const viewerSnapshotRes = await api(`/api/engagements/${engagement.id}/snapshot`, {}, viewerToken);
    expect(viewerSnapshotRes.status).toBe(200);
    const viewerSnapshotText = await viewerSnapshotRes.text();
    expectNoSecrets(viewerSnapshotText);
    const viewerSnapshot = JSON.parse(viewerSnapshotText) as EngagementSnapshot;
    expect(viewerSnapshot.evidence[0]!.sha256).toBe(evidence.sha256);
    expect(viewerSnapshot.findings[0]!.id).toBe(finding.id);

    const operatorSnapshotRes = await api(`/api/engagements/${engagement.id}/snapshot`, {}, operatorToken);
    expect(await operatorSnapshotRes.text()).toContain(BEARER);

    const viewerFindingsRes = await api(`/api/engagements/${engagement.id}/findings`, {}, viewerToken);
    const viewerFindingsText = await viewerFindingsRes.text();
    expectNoSecrets(viewerFindingsText);
    const viewerFindings = JSON.parse(viewerFindingsText) as { findings: Finding[] };
    expect(viewerFindings.findings[0]!.description).toContain("[REDACTED_");

    // Stored rows and the hash chain are never mutated by the projection.
    expect(srv.stores.listEvidence(engagement.id)).toEqual(storedBefore);
    expect(srv.stores.listEvidence(engagement.id)[0]!.rawRequest).toContain(BEARER);
    expect(srv.stores.verifyEvidenceChain(engagement.id).valid).toBe(true);
    expect(srv.stores.listFindings(engagement.id)[0]!.description).toContain(BEARER);
  });

  test("global listings, approvals and session lists are redacted for viewers, raw for operators", async () => {
    const viewerState = await (await api("/api/state", {}, viewerToken)).text();
    expectNoSecrets(viewerState);
    const operatorState = await (await api("/api/state", {}, operatorToken)).text();
    expect(operatorState).toContain(BEARER);

    const viewerSessions = await (await api("/api/sessions", {}, viewerToken)).text();
    expect(viewerSessions).not.toContain(tmpDir);
    expect(viewerSessions).toContain("[REDACTED_LOCAL_PATH_");
    const operatorSessions = await (await api("/api/sessions", {}, operatorToken)).text();
    expect(operatorSessions).toContain(tmpDir);

    const viewerApprovals = await (await api("/api/approvals", {}, viewerToken)).text();
    expectNoSecrets(viewerApprovals);
    const operatorApprovals = await (await api("/api/approvals", {}, operatorToken)).text();
    expect(operatorApprovals).toContain(BEARER);
    expect(operatorApprovals).toContain(LOCAL_PATH);

    // Engagement listings stay usable for viewers: identifiers and scope are not secrets.
    const viewerEngagements = (await (await api("/api/engagements", {}, viewerToken)).json()) as {
      engagements: Engagement[];
    };
    expect(viewerEngagements.engagements[0]!.id).toBe(engagement.id);
    expect(viewerEngagements.engagements[0]!.scope.inScope).toEqual(["target.test"]);

    // Stored approval details stay raw.
    expect(JSON.stringify(srv.stores.listApprovals())).toContain(BEARER);
  });

  test("session transcripts are redacted for viewers on both message routes, raw for operators", async () => {
    for (const path of [
      `/api/sessions/${session.id}/messages`,
      `/api/agent/sessions/${session.id}/messages`,
    ]) {
      const viewerRes = await api(path, {}, viewerToken);
      expect(viewerRes.status).toBe(200);
      const viewerText = await viewerRes.text();
      expectNoSecrets(viewerText);
      const viewerBody = JSON.parse(viewerText) as { messages: SessionMessage[] };
      expect(viewerBody.messages[0]!.content).toContain("[REDACTED_");
      expect(JSON.stringify(viewerBody.messages[0]!.toolInput)).not.toContain(BEARER);

      const operatorRes = await api(path, {}, operatorToken);
      const operatorText = await operatorRes.text();
      expect(operatorText).toContain(BEARER);
      expect(operatorText).toContain(LOCAL_PATH);
    }

    // Stored transcript rows keep the raw values.
    expect(srv.stores.listSessionMessages(session.id)[0]!.content).toContain(BEARER);
  });

  test("WS broadcasts send viewers redacted copies while operators receive raw events", async () => {
    const connect = (token: string) =>
      new Promise<{ ws: WebSocket; received: ServerWsEvent[] }>((resolve, reject) => {
        const ws = new WebSocket(`${srv.url.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
        const received: ServerWsEvent[] = [];
        ws.onmessage = (m) => received.push(JSON.parse(String(m.data)) as ServerWsEvent);
        ws.onopen = () => resolve({ ws, received });
        ws.onerror = () => reject(new Error("ws failed"));
      });

    const viewer = await connect(viewerToken);
    const operator = await connect(operatorToken);
    try {
      const now = new Date().toISOString();
      const liveMessage: SessionMessage = {
        id: "msg_fixture_live",
        sessionId: session.id,
        seq: 99,
        role: "assistant",
        kind: "text",
        content: `Live reply with Authorization: Bearer ${BEARER}`,
        toolInput: { nested: `Cookie: sid=${COOKIE}` },
        createdAt: now,
      };
      srv.wsHub.broadcast({ type: "evidence.created", evidence });
      srv.wsHub.broadcast({ type: "session.message", message: liveMessage });
      srv.wsHub.broadcast({
        type: "session.delta",
        sessionId: session.id,
        kind: "text",
        delta: `Authorization: Bearer ${BEARER}`,
      });
      srv.wsHub.broadcast({
        type: "finding.upserted",
        finding: { ...finding, description: `Description leaked Bearer ${BEARER}` },
      });
      srv.wsHub.broadcast({
        type: "browser.runtime.updated",
        status: {
          machineId: "mch_local",
          state: "available",
          source: "system",
          executablePath: "/Users/sample-operator/fake/chrome",
          canInstall: true,
          error: `launch failed: Authorization: Bearer ${BEARER}`,
          warmProcessRunning: false,
          activeContextCount: 0,
        },
      });

      await new Promise((r) => setTimeout(r, 300));

      // Viewer: no raw secrets anywhere, placeholders present, browser path stripped.
      const viewerBlob = JSON.stringify(viewer.received);
      expectNoSecrets(viewerBlob);
      expect(viewerBlob).not.toContain("/Users/sample-operator/fake/chrome");
      expect(viewerBlob).toContain("[REDACTED_");

      const viewerEvidence = viewer.received.find((e) => e.type === "evidence.created");
      if (!viewerEvidence || viewerEvidence.type !== "evidence.created") throw new Error("missing viewer evidence event");
      expect(viewerEvidence.evidence.sha256).toBe(evidence.sha256);
      expect(viewerEvidence.evidence.title).toContain("[REDACTED_LOCAL_PATH_");

      const viewerDelta = viewer.received.filter((e) => e.type === "session.delta");
      expect(viewerDelta.length).toBeGreaterThan(0);
      expect(JSON.stringify(viewerDelta)).not.toContain(BEARER);

      const viewerBrowser = viewer.received.find((e) => e.type === "browser.runtime.updated");
      if (!viewerBrowser || viewerBrowser.type !== "browser.runtime.updated") throw new Error("missing viewer browser event");
      expect(viewerBrowser.status.executablePath).toBeUndefined();
      expect(viewerBrowser.status.canInstall).toBe(false);
      expect(viewerBrowser.status.error ?? "").not.toContain(BEARER);

      // Initial WS snapshot on connect is redacted for viewers too.
      const viewerSnap = viewer.received.find((e) => e.type === "snapshot");
      if (!viewerSnap || viewerSnap.type !== "snapshot") throw new Error("missing viewer snapshot event");
      expect(viewerSnap.sessions.find((s) => s.id === session.id)?.workdir).not.toBe(tmpDir);

      // Operator: raw values, including the executable path.
      const operatorBlob = JSON.stringify(operator.received);
      expect(operatorBlob).toContain(BEARER);
      expect(operatorBlob).toContain("/Users/sample-operator/fake/chrome");
      const operatorEvidence = operator.received.find((e) => e.type === "evidence.created");
      if (!operatorEvidence || operatorEvidence.type !== "evidence.created") throw new Error("missing operator evidence event");
      expect(operatorEvidence.evidence.title).toContain(LOCAL_PATH);
      const operatorSnap = operator.received.find((e) => e.type === "snapshot");
      if (!operatorSnap || operatorSnap.type !== "snapshot") throw new Error("missing operator snapshot event");
      expect(operatorSnap.sessions.find((s) => s.id === session.id)?.workdir).toBe(tmpDir);

      // Broadcasting projections never mutated the stored/original objects.
      expect(evidence.rawRequest).toContain(BEARER);
      expect(liveMessage.content).toContain(BEARER);
      expect(srv.stores.listEvidence(engagement.id)[0]!.rawRequest).toContain(BEARER);
    } finally {
      viewer.ws.close();
      operator.ws.close();
    }
  });
});
