import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type {
  ApprovalRequest,
  Engagement,
  EngagementSnapshot,
  Evidence,
  ServerWsEvent,
  SessionMessagePage,
} from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const CAPTURED = { rawRequest: "GET /captured-request", rawResponse: "captured-response-body", curlCommand: "curl captured-command" };

describe("bounded list payloads (#147)", () => {
  const dir = tempDirectory("payload-limits");
  let srv: RiftorServerHandle;
  let engagement: Engagement;

  async function get<T>(path: string, token = srv.config.authToken): Promise<{ status: number; text: string; body: T }> {
    const res = await fetch(`${srv.url}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as T };
  }

  function createEngagement(name: string): Engagement {
    const target = `${name}.test`;
    return srv.stores.createEngagement({ name, scope: { target, inScope: [target], outOfScope: [], mode: "strict" } });
  }

  function createSession(engagementId = engagement.id): string {
    return srv.stores.createSessionRecord({
      engagementId, machineId: "mch_local", provider: "omp", role: "recon", title: "Payload fixture", workdir: dir.path,
    }).id;
  }

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
  });

  beforeEach(() => {
    engagement = createEngagement("payload");
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  describe("transcripts", () => {
    function write(count: number): string {
      const sessionId = createSession();
      for (let n = 1; n <= count; n++) {
        srv.stores.appendSessionMessage({ sessionId, role: "assistant", kind: "text", content: `message ${n}` });
      }
      return sessionId;
    }

    test("a long transcript arrives newest page first, and the cursor reaches every message once", async () => {
      const sessionId = write(450);
      const seen: number[] = [];
      let before: number | undefined;
      const sizes: number[] = [];
      do {
        const { body } = await get<SessionMessagePage>(
          `/api/sessions/${sessionId}/messages${before === undefined ? "" : `?before=${before}`}`,
        );
        sizes.push(body.messages.length);
        seen.unshift(...body.messages.map((m) => m.seq));
        before = body.nextBefore;
      } while (before !== undefined);
      expect(sizes).toEqual([200, 200, 50]);
      expect(seen).toEqual(Array.from({ length: 450 }, (_, i) => i + 1));
    });

    test("a page that ends exactly at the first message has no cursor", async () => {
      const sessionId = write(3);
      const { body } = await get<SessionMessagePage>(`/api/sessions/${sessionId}/messages?limit=3`);
      expect(body.messages).toHaveLength(3);
      expect(body.nextBefore).toBeUndefined();
    });

    test("both routes cap the page size and reject a malformed cursor", async () => {
      const sessionId = write(1100);
      for (const [path, fallback, max] of [
        [`/api/sessions/${sessionId}/messages`, 200, 1000],
        [`/api/agent/sessions/${sessionId}/messages`, 40, 100],
      ] as const) {
        expect((await get<SessionMessagePage>(`${path}?limit=999999`)).body.messages).toHaveLength(max);
        for (const limit of ["0", "-5", "many", ""]) {
          expect((await get<SessionMessagePage>(`${path}?limit=${limit}`)).body.messages).toHaveLength(fallback);
        }
        for (const before of ["abc", "-1", "1.5", ""]) {
          expect((await get(`${path}?before=${before}`)).status).toBe(400);
        }
      }
    });
  });

  describe("evidence", () => {
    test("lists, snapshots, live events and creation leave out what was captured", async () => {
      const events: ServerWsEvent[] = [];
      const stopListening = srv.wsHub.addListener((event) => events.push(event));
      const finding = srv.stores.addFinding(engagement.id, { title: "Fixture", severity: "low" }).finding;
      const created = await fetch(`${srv.url}/api/engagements/${engagement.id}/evidence`, {
        method: "POST",
        headers: { Authorization: `Bearer ${srv.config.authToken}` },
        body: JSON.stringify({ kind: "http_exchange", title: "Receipt", findingId: finding.id, ...CAPTURED }),
      });
      expect(created.status).toBe(201);
      const createdText = await created.text();
      stopListening();
      const { id, sha256 } = (JSON.parse(createdText) as { evidence: Evidence }).evidence;

      const list = await get<{ evidence: Evidence[]; chainValid: boolean }>(`/api/engagements/${engagement.id}/evidence`);
      const snapshot = await get<EngagementSnapshot>(`/api/engagements/${engagement.id}/snapshot`);
      expect(list.body.evidence).toMatchObject([{ id, sha256, title: "Receipt", findingId: finding.id, hashVersion: 2 }]);
      expect(list.body.chainValid).toBe(true);
      expect(snapshot.body.evidence).toEqual(list.body.evidence);
      expect(events.map((event) => event.type)).toContain("evidence.created");
      for (const payload of [createdText, list.text, snapshot.text, JSON.stringify(events)]) {
        expect(payload).not.toContain("captured");
      }
    });

    test("receipts asked for by ID include their captures, but never another engagement's", async () => {
      const other = createEngagement("other");
      const mine = srv.stores.addEvidence(engagement.id, { kind: "http_exchange", title: "Mine", ...CAPTURED });
      const also = srv.stores.addEvidence(engagement.id, { kind: "http_exchange", title: "Also mine", ...CAPTURED });
      const foreign = srv.stores.addEvidence(other.id, { kind: "http_exchange", title: "Foreign", ...CAPTURED });

      const path = `/api/engagements/${engagement.id}/evidence`;
      const { body } = await get<{ evidence: Evidence[] }>(`${path}?ids=${also.id},${foreign.id},${mine.id},ev_missing`);
      expect(body.evidence.map((receipt) => receipt.title)).toEqual(["Mine", "Also mine"]);
      expect(body.evidence[0]).toMatchObject(CAPTURED);
      expect((await get<{ evidence: Evidence[] }>(`${path}?ids=`)).body.evidence).toEqual([]);
    });

    test("a viewer comparing receipts can tell different secrets apart", async () => {
      const { rawToken } = srv.stores.tokens.createAccessToken({ label: "Comparing viewer", role: "viewer" });
      const exchange = (secret: string) => srv.stores.addEvidence(engagement.id, {
        kind: "http_exchange", title: "Exchange", rawRequest: `GET /\r\nAuthorization: Bearer ${secret}\r\n`,
      }).id;
      const ids = [exchange("obvious-fake-token-account-a"), exchange("obvious-fake-token-account-b"), exchange("obvious-fake-token-account-a")];
      const { text, body } = await get<{ evidence: Evidence[] }>(
        `/api/engagements/${engagement.id}/evidence?ids=${ids.join(",")}`, rawToken,
      );
      expect(text).not.toContain("obvious-fake-token");
      const [a, b, aAgain] = body.evidence.map((receipt) => receipt.rawRequest);
      expect(a).toContain("[REDACTED_BEARER_");
      expect(b).not.toBe(a);
      expect(aAgain).toBe(a!);
    });

    test("the snapshot carries the chain verdict", async () => {
      srv.stores.addEvidence(engagement.id, { kind: "command_output", title: "First", rawResponse: "one" });
      const second = srv.stores.addEvidence(engagement.id, { kind: "command_output", title: "Second", rawResponse: "two" });
      const verdict = async () =>
        (await get<EngagementSnapshot>(`/api/engagements/${engagement.id}/snapshot`)).body.evidenceChain;
      expect(await verdict()).toEqual({ valid: true });
      srv.stores.db.query("UPDATE evidence SET raw_response = 'edited' WHERE id = ?").run(second.id);
      expect(await verdict()).toEqual({ valid: false, brokenAtId: second.id });
    });
  });

  test("a pending approval stays listed however many newer ones were resolved", async () => {
    const busy = createEngagement("busy");
    const request = (engagementId: string, sessionId: string, title: string) => srv.stores.createApproval({
      engagementId, sessionId, machineId: "mch_local", kind: "dangerous_command", title, message: title,
    });
    const waiting = request(engagement.id, createSession(), "Waiting");
    srv.stores.db.query("UPDATE approvals SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(waiting.id);
    const busySession = createSession(busy.id);
    for (let i = 0; i < 130; i++) {
      srv.stores.resolveApproval(request(busy.id, busySession, `Resolved ${i}`).id, "approved");
    }

    for (const path of ["/api/state", "/api/approvals"]) {
      const { approvals } = (await get<{ approvals: ApprovalRequest[] }>(path)).body;
      expect(approvals[0]!.id).toBe(waiting.id);
      expect(approvals.filter((approval) => approval.status !== "pending")).toHaveLength(100);
    }
    const { rawToken } = srv.stores.tokens.createAccessToken({ label: "Scoped", role: "operator", engagementId: engagement.id });
    for (const path of ["/api/state", "/api/approvals", "/api/approvals?status=pending"]) {
      const { approvals } = (await get<{ approvals: ApprovalRequest[] }>(path, rawToken)).body;
      expect(approvals.map((approval) => approval.id)).toEqual([waiting.id]);
    }
  });
});
