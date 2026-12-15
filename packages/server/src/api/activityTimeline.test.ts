import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityEvent, ActivityPage, AgentSession, Engagement, Finding, ServerWsEvent } from "@riftor/contracts";
import { ActivityRecorder } from "../activity/activityRecorder.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

describe("engagement activity timeline", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engA: Engagement;
  let engB: Engagement;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-activity-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    engA = await createEngagement("Activity A", "a.activity.test");
    engB = await createEngagement("Activity B", "b.activity.test");
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, init: RequestInit = {}, token = srv.config.authToken) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  }

  async function createEngagement(name: string, target: string): Promise<Engagement> {
    const res = await api("/api/engagements", {
      method: "POST",
      body: JSON.stringify({ name, scope: { target, inScope: [target], outOfScope: [], mode: "strict" } }),
    });
    return ((await res.json()) as { engagement: Engagement }).engagement;
  }

  async function activity(engId: string, query = "", token?: string): Promise<ActivityPage> {
    const res = await api(`/api/engagements/${engId}/activity${query}`, {}, token);
    expect(res.status).toBe(200);
    return (await res.json()) as ActivityPage;
  }

  function makeSession(engagementId: string, title: string): AgentSession {
    return srv.stores.createSessionRecord({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role: "recon",
      title,
      workdir: tmpDir,
    });
  }

  test("records engagement creation", async () => {
    const page = await activity(engA.id, "?type=engagement.created");
    expect(page.events.map((e) => e.type)).toEqual(["engagement.created"]);
    expect(page.events[0]!.summary).toContain("Activity A");
    expect(page.events[0]!.actorKind).toBe("operator");
  });

  test("records finding creation, review decisions, and status changes with attribution", async () => {
    const created = await api(`/api/engagements/${engA.id}/findings`, {
      method: "POST",
      body: JSON.stringify({ title: "Reflected XSS in search", severity: "medium" }),
    });
    const { finding } = (await created.json()) as { finding: Finding };

    await api(`/api/engagements/${engA.id}/findings/${finding.id}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: "needs_more_evidence", reviewRationale: "Need a working PoC" }),
    });
    await api(`/api/engagements/${engA.id}/findings/${finding.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "fixed" }),
    });
    // A no-op save must not add an entry.
    await api(`/api/engagements/${engA.id}/findings/${finding.id}`, {
      method: "PATCH",
      body: JSON.stringify({ description: "edited text only" }),
    });

    const page = await activity(engA.id, "?type=finding.created,finding.reviewed,finding.status");
    expect(page.events.map((e) => e.type)).toEqual(["finding.status", "finding.reviewed", "finding.created"]);
    const reviewed = page.events[1]!;
    expect(reviewed.actor).toBe("Operator (Master)");
    expect(reviewed.summary).toContain("needs more evidence: Need a working PoC");
    expect(reviewed).toMatchObject({ targetKind: "finding", targetId: finding.id });
    expect(page.events[0]!.summary).toContain("from open to fixed");
  });

  test("records session lifecycle, connection warnings, orchestration, approvals, and evidence", async () => {
    const parent = makeSession(engA.id, "Recon lead");
    const child = makeSession(engA.id, "Subdomain sweep");
    srv.wsHub.broadcast({ type: "session.updated", session: parent });
    srv.wsHub.broadcast({ type: "session.updated", session: { ...parent, status: "working" } }); // churn: ignored
    srv.wsHub.broadcast({
      type: "session.updated",
      session: { ...parent, status: "working", connectionWarning: "machine_offline" },
    });
    srv.wsHub.broadcast({ type: "session.updated", session: { ...parent, status: "error", statusDetail: "provider auth expired" } });
    srv.wsHub.broadcast({ type: "session.updated", session: { ...parent, status: "idle" } });
    srv.wsHub.broadcast({
      type: "orchestration.event",
      event: {
        id: "oev_test",
        engagementId: engA.id,
        kind: "delegate",
        fromSessionId: parent.id,
        toSessionId: child.id,
        label: "Enumerate subdomains",
        createdAt: new Date().toISOString(),
      },
    });
    const approval = srv.stores.createApproval({
      engagementId: engA.id,
      sessionId: child.id,
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "Allow scan of out-of-scope host?",
      message: "nmap other.test",
      details: {},
    });
    srv.wsHub.broadcast({ type: "approval.created", approval });
    srv.wsHub.broadcast({ type: "approval.resolved", approval: { ...approval, status: "denied", decisionNote: "not in scope" } });
    await api(`/api/engagements/${engA.id}/evidence`, {
      method: "POST",
      body: JSON.stringify({ kind: "command_output", title: "nmap top ports", rawResponse: "22/tcp open" }),
    });

    const page = await activity(engA.id, `?sessionId=${parent.id}`);
    const types = page.events.map((e) => e.type).reverse();
    expect(types).toEqual(["session.started", "session.connection", "session.error", "session.status", "orchestration"]);
    expect(page.events.find((e) => e.type === "session.error")!.summary).toContain("provider auth expired");
    expect(page.events.find((e) => e.type === "session.status")!.summary).toContain("resumed");
    expect(page.events.find((e) => e.type === "orchestration")!.summary).toBe(
      'Recon lead delegated to "Subdomain sweep": Enumerate subdomains',
    );

    const approvals = await activity(engA.id, "?type=approval.requested,approval.resolved");
    expect(approvals.events.map((e) => e.summary)).toEqual([
      "Approval denied: Allow scan of out-of-scope host? (not in scope)",
      "Approval requested: Allow scan of out-of-scope host?",
    ]);
    expect(approvals.events[1]!.actor).toBe("Subdomain sweep");

    const evidence = await activity(engA.id, "?type=evidence.captured");
    expect(evidence.events[0]!.summary).toBe("Captured command output evidence: nmap top ports");
  });

  test("searches, paginates without gaps or duplicates, and filters by time", async () => {
    const search = await activity(engA.id, "?q=SUBDOMAIN");
    expect(search.events.length).toBeGreaterThan(0);
    expect(search.events.every((e) => JSON.stringify(e).toLowerCase().includes("subdomain"))).toBe(true);
    expect((await activity(engA.id, "?q=%25")).events).toEqual([]); // literal %, not a wildcard

    const all = await activity(engA.id, "?limit=200");
    const seen: ActivityEvent[] = [];
    let cursor: string | undefined;
    do {
      const page = await activity(engA.id, `?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      seen.push(...page.events);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.map((e) => e.id)).toEqual(all.events.map((e) => e.id));

    const future = await activity(engA.id, `?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`);
    expect(future.events).toEqual([]);
    expect((await api(`/api/engagements/${engA.id}/activity?type=bogus`)).status).toBe(400);
    expect((await api(`/api/engagements/${engA.id}/activity?since=yesterday`)).status).toBe(400);
  });

  test("a restarted recorder does not replay existing state as new activity", async () => {
    const before = (await activity(engA.id, "?limit=200")).events.length;
    const published: ActivityEvent[] = [];
    const fresh = new ActivityRecorder(srv.stores, (e) => published.push(e));
    for (const f of srv.stores.listFindings(engA.id)) fresh.observe({ type: "finding.upserted", finding: f });
    for (const s of srv.stores.listSessions(engA.id)) fresh.observe({ type: "session.updated", session: s });
    fresh.observe({ type: "engagement.updated", engagement: srv.stores.getEngagement(engA.id)! });
    expect(published).toEqual([]);
    expect((await activity(engA.id, "?limit=200")).events.length).toBe(before);
  });

  test("content seeded without broadcasts is a baseline, not new activity", async () => {
    const res = await api("/api/engagements/sample", { method: "POST" });
    const { engagement } = (await res.json()) as { engagement: Engagement };
    const [finding] = srv.stores.listFindings(engagement.id);
    // Re-saving the same review state is a no-op; changing it is a real review decision.
    await api(`/api/engagements/${engagement.id}/findings/${finding!.id}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: finding!.reviewState }),
    });
    expect((await activity(engagement.id)).events.map((e) => e.type)).toEqual(["engagement.created"]);
    await api(`/api/engagements/${engagement.id}/findings/${finding!.id}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewState: "rejected", reviewRationale: "Duplicate of an earlier report" }),
    });
    expect((await activity(engagement.id)).events.map((e) => e.type)).toEqual(["finding.reviewed", "engagement.created"]);
  });

  test("viewers can read; tokens scoped to another engagement cannot", async () => {
    const viewer = await api("/api/access/tokens", {
      method: "POST",
      body: JSON.stringify({ label: "activity-viewer-b", role: "viewer", engagementId: engB.id }),
    });
    const { rawToken } = (await viewer.json()) as { rawToken: string };
    expect((await activity(engB.id, "", rawToken)).events.length).toBeGreaterThan(0);
    expect((await api(`/api/engagements/${engA.id}/activity`, {}, rawToken)).status).toBe(403);
  });

  test("websocket keeps orchestration, activity, and session transcripts inside the token's engagement", async () => {
    const tokRes = await api("/api/access/tokens", {
      method: "POST",
      body: JSON.stringify({ label: "ws-viewer-b", role: "viewer", engagementId: engB.id }),
    });
    const { rawToken } = (await tokRes.json()) as { rawToken: string };
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/ws?token=${encodeURIComponent(rawToken)}`);
    const received: ServerWsEvent[] = [];
    ws.onmessage = (m) => received.push(JSON.parse(String(m.data)) as ServerWsEvent);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("ws failed"));
    });

    const sesA = makeSession(engA.id, "A-only session");
    const sesB = makeSession(engB.id, "B session");
    const now = new Date().toISOString();
    for (const s of [sesA, sesB]) {
      srv.wsHub.broadcast({
        type: "session.message",
        message: { id: `msg_${s.id}`, sessionId: s.id, seq: 1, role: "assistant", kind: "text", content: `secret from ${s.title}`, createdAt: now },
      });
      srv.wsHub.broadcast({ type: "session.delta", sessionId: s.id, kind: "text", delta: `delta ${s.title}` });
      srv.wsHub.broadcast({
        type: "orchestration.event",
        event: { id: `oev_${s.id}`, engagementId: s.engagementId, kind: "guide", fromSessionId: s.id, label: `guide ${s.title}`, createdAt: now },
      });
    }
    srv.wsHub.broadcast({ type: "session.delta", sessionId: "ses_unknown", kind: "text", delta: "unattributed" });
    await new Promise((r) => setTimeout(r, 150));
    ws.close();

    const blob = JSON.stringify(received);
    expect(blob).toContain("B session");
    expect(blob).not.toContain("A-only session");
    expect(blob).not.toContain("unattributed");
    const activityEngs = received
      .filter((e): e is Extract<ServerWsEvent, { type: "activity.created" }> => e.type === "activity.created")
      .map((e) => e.event.engagementId);
    expect(activityEngs.length).toBeGreaterThan(0);
    expect(new Set(activityEngs)).toEqual(new Set([engB.id]));
  });
});
