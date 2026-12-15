import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engagement, Finding, Machine } from "@riftor/contracts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import {
  DEFAULT_WEBHOOK_EVENTS,
  formatWebhookPayload,
  WebhookNotifier,
  type WebhookAlert,
} from "./webhookNotifier.ts";

describe("formatWebhookPayload", () => {
  const sampleAlert: WebhookAlert = {
    event: "approval.created",
    severity: "warning",
    title: "Approval required: Run masscan",
    message: "Kind: dangerous command · Session: ses_123",
    engagementId: "eng_1",
    engagementName: "Acme Web",
    timestamp: "2026-06-01T12:00:00.000Z",
  };

  test("formats Slack, Discord, ntfy, and generic payloads cleanly", () => {
    const discord = formatWebhookPayload("https://discord.com/api/webhooks/123/abc", sampleAlert);
    const discordJson = JSON.parse(discord.body) as { content: string; embeds: Array<{ title: string }> };
    expect(discordJson.content).toContain("[WARNING]");
    expect(discordJson.embeds[0]!.title).toBe(sampleAlert.title);

    const slack = formatWebhookPayload("https://hooks.slack.com/services/T0/B0/XX", sampleAlert);
    const slackJson = JSON.parse(slack.body) as { text: string; blocks: unknown[] };
    expect(slackJson.text).toContain("*[WARNING]");
    expect(slackJson.blocks.length).toBeGreaterThan(0);

    // Another host that only contains the name gets the generic payload.
    const other = formatWebhookPayload("https://hooks.slack.com.example.test/hook", sampleAlert);
    expect(JSON.parse(other.body)).not.toHaveProperty("blocks");

    const ntfy = formatWebhookPayload("https://ntfy.sh/riftor-alerts", sampleAlert);
    expect(ntfy.headers.Title).toBe(sampleAlert.title);
    expect(ntfy.headers.Priority).toBe("4");

    const generic = formatWebhookPayload("https://alerts.internal.test/hook", sampleAlert);
    expect(JSON.parse(generic.body)).toMatchObject({ event: "approval.created", title: sampleAlert.title });
  });
});

describe("WebhookNotifier event dispatch and deduplication", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let eng: Engagement;
  let receiverServer: ReturnType<typeof Bun.serve>;
  let received: Array<{ headers: Record<string, string>; body: Record<string, unknown> }>;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-webhook-unit-"));
    stores = new RiftorStores(openDatabase(":memory:"), tmpDir);
    eng = stores.createEngagement({
      name: "Webhook Unit",
      scope: { target: "hook.test", inScope: ["hook.test"], outOfScope: [], mode: "strict" },
      budgetUsd: 10,
    });
    received = [];
    receiverServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k] = v;
        });
        received.push({ headers, body });
        return new Response("ok", { status: 200 });
      },
    });
  });

  afterAll(() => {
    receiverServer.stop(true);
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("dispatches approvals, new critical/high findings once, offline nodes, and budget exceeded once", async () => {
    let allowedEvents = [...DEFAULT_WEBHOOK_EVENTS];
    const notifier = new WebhookNotifier(
      () => ({ url: `http://127.0.0.1:${receiverServer.port}/hook`, events: allowedEvents }),
      stores,
    );

    const ses = stores.createSessionRecord({
      engagementId: eng.id,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Tester 1",
      workdir: tmpDir,
    });

    const apr = stores.createApproval({
      engagementId: eng.id,
      sessionId: ses.id,
      machineId: "mch_local",
      kind: "out_of_scope",
      title: "Scan extra.hook.test",
      message: "curl https://extra.hook.test",
    });
    notifier.observe({ type: "approval.created", approval: apr });

    const critFinding: Finding = stores.addFinding(eng.id, {
      title: "SQL Injection in login",
      severity: "critical",
      endpoint: "/login",
    }).finding;
    const lowFinding: Finding = stores.addFinding(eng.id, {
      title: "Verbose server header",
      severity: "low",
    }).finding;
    notifier.observe({ type: "finding.upserted", finding: critFinding });
    notifier.observe({ type: "finding.upserted", finding: { ...critFinding, status: "confirmed" } }); // duplicate suppressed
    notifier.observe({ type: "finding.upserted", finding: lowFinding }); // low severity skipped

    const remote: Machine = stores.upsertRemoteNodeMachine({
      name: "kali-worker",
      capabilities: { hostname: "kali", os: "linux", isKali: true, providers: {}, tools: [], wordlists: [], caidoDetected: false },
    });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "online" } });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "offline" } });

    const spent = stores.updateSessionState(ses.id, { costUsd: 10.5 })!;
    notifier.observe({ type: "session.updated", session: spent });
    notifier.observe({ type: "session.updated", session: stores.updateSessionState(ses.id, { costUsd: 12 })! }); // budget deduped

    // Respect event filter
    allowedEvents = ["approval.created"];
    const highFinding = stores.addFinding(eng.id, { title: "Stored XSS", severity: "high" }).finding;
    notifier.observe({ type: "finding.upserted", finding: highFinding });

    await notifier.flush();
    expect(received.map((r) => r.body.event)).toEqual([
      "approval.created",
      "finding.critical_high",
      "machine.offline",
      "budget.exceeded",
    ]);
  });
});

describe("Webhook secrets and /api/notifications/test RBAC", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let receiverServer: ReturnType<typeof Bun.serve>;
  let receiverHits = 0;
  let viewerToken: string;
  let operatorToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-webhook-http-"));
    receiverServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        receiverHits++;
        return new Response("ok", { status: 200 });
      },
    });
    srv = await startRiftorServer({ dataDir: tmpDir, host: "127.0.0.1", port: 0, authToken: "webhook-admin" });
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Viewer", role: "viewer" }).rawToken;
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Operator", role: "operator" }).rawToken;
  });

  afterAll(() => {
    srv.stop();
    receiverServer.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("never leaks webhookUrl over /api/secrets, enforces admin RBAC, and sends test alert", async () => {
    const hookUrl = `http://127.0.0.1:${receiverServer.port}/secret-hook-path`;

    const putRes = await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ webhookUrl: hookUrl, webhookEvents: ["approval.created", "bogus.event"] }),
    });
    expect(putRes.status).toBe(200);

    const getRes = await fetch(`${srv.url}/api/secrets`, {
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
    });
    expect(getRes.status).toBe(200);
    const meta = (await getRes.json()) as Record<string, unknown>;
    expect(meta.webhookConfigured).toBe(true);
    expect(meta.webhookEvents).toEqual(["approval.created"]);
    expect(JSON.stringify(meta)).not.toContain(hookUrl);
    expect(meta.webhookUrl).toBeUndefined();

    expect(
      (
        await fetch(`${srv.url}/api/notifications/test`, {
          method: "POST",
          headers: { Authorization: `Bearer ${viewerToken}` },
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${srv.url}/api/notifications/test`, {
          method: "POST",
          headers: { Authorization: `Bearer ${operatorToken}` },
        })
      ).status,
    ).toBe(403);

    const testRes = await fetch(`${srv.url}/api/notifications/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
    });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toMatchObject({ ok: true, status: 200 });
    expect(receiverHits).toBe(1);

    // Clear webhookUrl cleanly
    await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ webhookUrl: "" }),
    });
    const cleared = (await (await fetch(`${srv.url}/api/secrets`, {
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
    })).json()) as Record<string, unknown>;
    expect(cleared.webhookConfigured).toBe(false);
  });
});
