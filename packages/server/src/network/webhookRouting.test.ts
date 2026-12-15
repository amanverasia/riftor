import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engagement, Machine } from "@riftor/contracts";
import { loadSecrets, saveSecrets } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { WebhookNotifier, type WebhookNotifierConfig } from "./webhookNotifier.ts";

describe("loadSecrets / saveSecrets engagement webhooks & cooldown", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-secrets-routing-"));
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("persists global cooldown, engagement overrides, and cleans empty URLs/entries", () => {
    const saved = saveSecrets(tmpDir, {
      webhookUrl: "https://global.example.test/hook",
      webhookCooldownSec: 45,
      engagementWebhooks: {
        eng_alpha: {
          url: "  https://alpha.example.test/hook  ",
          events: ["approval.created", "budget.exceeded"],
          cooldownSec: 15,
        },
        eng_beta: {
          url: "https://beta.example.test/hook",
        },
      },
    });

    expect(saved.webhookCooldownSec).toBe(45);
    expect(saved.engagementWebhooks).toEqual({
      eng_alpha: {
        url: "https://alpha.example.test/hook",
        events: ["approval.created", "budget.exceeded"],
        cooldownSec: 15,
      },
      eng_beta: {
        url: "https://beta.example.test/hook",
      },
    });

    // Clearing url on eng_alpha preserves events & cooldownSec; clearing url on eng_beta removes eng_beta cleanly
    saveSecrets(tmpDir, {
      engagementWebhooks: {
        eng_alpha: {
          url: "",
          events: ["approval.created", "budget.exceeded"],
          cooldownSec: 15,
        },
        eng_beta: {
          url: "",
        },
      },
    });

    const afterUrlClear = loadSecrets(tmpDir);
    expect(afterUrlClear.engagementWebhooks).toEqual({
      eng_alpha: {
        events: ["approval.created", "budget.exceeded"],
        cooldownSec: 15,
      },
    });

    // Removing remaining overrides removes engagementWebhooks completely from disk
    saveSecrets(tmpDir, { engagementWebhooks: {} });
    const afterAllCleared = loadSecrets(tmpDir);
    expect(afterAllCleared.engagementWebhooks).toBeUndefined();
    const rawDisk = JSON.parse(readFileSync(join(tmpDir, "secrets.json"), "utf8")) as Record<string, unknown>;
    expect(rawDisk.engagementWebhooks).toBeUndefined();
  });
});

describe("WebhookNotifier per-engagement routing and cooldown windows", () => {
  let tmpDir: string;
  let stores: RiftorStores;
  let engA: Engagement;
  let engB: Engagement;
  let engMuted: Engagement;
  let engPartial: Engagement;
  let sesAId: string;
  let sesBId: string;
  let sesMutedId: string;
  let sesPartialId: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-webhook-routing-unit-"));
    stores = new RiftorStores(openDatabase(":memory:"), tmpDir);
    engA = stores.createEngagement({
      name: "Engagement Alpha",
      scope: { target: "alpha.test", inScope: ["alpha.test"], outOfScope: [], mode: "strict" },
    });
    engB = stores.createEngagement({
      name: "Engagement Beta",
      scope: { target: "beta.test", inScope: ["beta.test"], outOfScope: [], mode: "strict" },
    });
    engMuted = stores.createEngagement({
      name: "Engagement Muted",
      scope: { target: "muted.test", inScope: ["muted.test"], outOfScope: [], mode: "strict" },
    });
    engPartial = stores.createEngagement({
      name: "Engagement Partial",
      scope: { target: "partial.test", inScope: ["partial.test"], outOfScope: [], mode: "strict" },
    });

    sesAId = stores.createSessionRecord({
      engagementId: engA.id,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Alpha Tester",
      workdir: tmpDir,
    }).id;
    sesBId = stores.createSessionRecord({
      engagementId: engB.id,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Beta Tester",
      workdir: tmpDir,
    }).id;
    sesMutedId = stores.createSessionRecord({
      engagementId: engMuted.id,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Muted Tester",
      workdir: tmpDir,
    }).id;
    sesPartialId = stores.createSessionRecord({
      engagementId: engPartial.id,
      machineId: "mch_local",
      provider: "omp",
      role: "tester",
      title: "Partial Tester",
      workdir: tmpDir,
    }).id;
  });

  afterAll(() => {
    stores.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("routes per-engagement overrides, falls back to global, and respects empty event mute", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    let cfg: WebhookNotifierConfig = {
      url: "https://global.hook.test/events",
      events: ["approval.created", "finding.critical_high", "machine.offline"],
      engagementWebhooks: {
        [engA.id]: {
          url: "https://alpha.hook.test/events",
          events: ["finding.critical_high"],
        },
        [engMuted.id]: {
          events: [],
        },
        [engPartial.id]: {
          events: ["approval.created"],
        },
      },
    };

    const notifier = new WebhookNotifier(() => cfg, stores, mockFetch);

    // engA: approval.created is filtered out by engA override; finding.critical_high goes to engA override URL
    const aprA = stores.createApproval({
      engagementId: engA.id,
      sessionId: sesAId,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Approval A",
      message: "Run check",
    });
    notifier.observe({ type: "approval.created", approval: aprA });
    const findingA = stores.addFinding(engA.id, { title: "Alpha RCE", severity: "critical" }).finding;
    notifier.observe({ type: "finding.upserted", finding: findingA });

    // engB: no override -> falls back to global URL & global events
    const aprB = stores.createApproval({
      engagementId: engB.id,
      sessionId: sesBId,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Approval B",
      message: "Run check",
    });
    notifier.observe({ type: "approval.created", approval: aprB });

    // engMuted: explicit empty events array mutes alerts even with global URL
    const aprMuted = stores.createApproval({
      engagementId: engMuted.id,
      sessionId: sesMutedId,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Approval Muted",
      message: "Run check",
    });
    notifier.observe({ type: "approval.created", approval: aprMuted });

    // engPartial: no override URL -> uses global URL with override events
    const aprPartial = stores.createApproval({
      engagementId: engPartial.id,
      sessionId: sesPartialId,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Approval Partial",
      message: "Run check",
    });
    notifier.observe({ type: "approval.created", approval: aprPartial });
    const findingPartial = stores.addFinding(engPartial.id, { title: "Partial XSS", severity: "high" }).finding;
    notifier.observe({ type: "finding.upserted", finding: findingPartial });

    // Global event without engagementId -> uses global URL
    const remote: Machine = stores.upsertRemoteNodeMachine({
      name: "kali-routing-node",
      capabilities: { hostname: "kali", os: "linux", isKali: true, providers: {}, tools: [], wordlists: [], caidoDetected: false },
    });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "online" } });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "offline" } });

    await notifier.flush();

    expect(calls.map((c) => ({ url: c.url, event: c.body.event, engagementId: c.body.engagementId }))).toEqual([
      { url: "https://alpha.hook.test/events", event: "finding.critical_high", engagementId: engA.id },
      { url: "https://global.hook.test/events", event: "approval.created", engagementId: engB.id },
      { url: "https://global.hook.test/events", event: "approval.created", engagementId: engPartial.id },
      { url: "https://global.hook.test/events", event: "machine.offline", engagementId: undefined },
    ]);

    // Also works for engagement with URL override when global URL is unset
    calls.length = 0;
    cfg = {
      url: undefined,
      engagementWebhooks: {
        [engA.id]: { url: "https://alpha-only.hook.test/events" },
      },
    };
    const aprA2 = stores.createApproval({
      engagementId: engA.id,
      sessionId: sesAId,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Approval A2",
      message: "Run check",
    });
    const aprB2 = stores.createApproval({
      engagementId: engB.id,
      sessionId: sesBId,
      machineId: "mch_local",
      kind: "dangerous_command",
      title: "Approval B2",
      message: "Run check",
    });
    notifier.observe({ type: "approval.created", approval: aprA2 });
    notifier.observe({ type: "approval.created", approval: aprB2 });
    await notifier.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://alpha-only.hook.test/events");
    expect(calls[0]!.body.engagementId).toBe(engA.id);
  });

  test("enforces per-(engagementId, event) cooldown windows and expiry with mocked nowMs", async () => {
    const dispatched: Array<{ url: string; event: string; title: string; engagementId?: string | undefined }> = [];
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        event: string;
        title: string;
        engagementId?: string;
      };
      dispatched.push({ url, event: body.event, title: body.title, engagementId: body.engagementId });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    let clock = 0; // explicitly start at 0 to verify falsy timestamp handling
    const cfg: WebhookNotifierConfig = {
      url: "https://global.cooldown.test/hook",
      cooldownSec: 60,
      engagementWebhooks: {
        [engA.id]: {
          url: "https://alpha.cooldown.test/hook",
          cooldownSec: 15,
        },
        [engMuted.id]: {
          cooldownSec: 0, // explicit 0 disables global cooldown
        },
      },
    };

    const notifier = new WebhookNotifier(() => cfg, stores, mockFetch, () => clock);

    const makeApproval = (engagementId: string, sessionId: string, title: string) =>
      stores.createApproval({
        engagementId,
        sessionId,
        machineId: "mch_local",
        kind: "dangerous_command",
        title,
        message: "Run",
      });

    // Global cooldown (60s) on engB
    notifier.observe({ type: "approval.created", approval: makeApproval(engB.id, sesBId, "B-1") });
    clock = 30_000;
    notifier.observe({ type: "approval.created", approval: makeApproval(engB.id, sesBId, "B-2 suppressed") });
    clock = 59_999;
    notifier.observe({ type: "approval.created", approval: makeApproval(engB.id, sesBId, "B-3 suppressed") });

    // Different event on same engagement (engB) is NOT suppressed by approval.created cooldown
    const critB = stores.addFinding(engB.id, { title: "B Critical", severity: "critical" }).finding;
    notifier.observe({ type: "finding.upserted", finding: critB });

    // Same event on engA (15s override cooldown) is NOT suppressed by engB's cooldown
    notifier.observe({ type: "approval.created", approval: makeApproval(engA.id, sesAId, "A-1") });

    // engB cooldown expires at exactly 60_000 ms
    clock = 60_000;
    notifier.observe({ type: "approval.created", approval: makeApproval(engB.id, sesBId, "B-4 allowed") });

    // engA cooldown is 15s: at +10s (69_999) suppressed, at +15s (75_000) allowed
    clock = 69_999;
    notifier.observe({ type: "approval.created", approval: makeApproval(engA.id, sesAId, "A-2 suppressed") });
    clock = 75_000;
    notifier.observe({ type: "approval.created", approval: makeApproval(engA.id, sesAId, "A-3 allowed") });

    // engMuted has cooldownSec: 0, so rapid back-to-back approvals are never suppressed
    notifier.observe({ type: "approval.created", approval: makeApproval(engMuted.id, sesMutedId, "M-1") });
    clock = 75_001;
    notifier.observe({ type: "approval.created", approval: makeApproval(engMuted.id, sesMutedId, "M-2") });

    // Global machine.offline cooldown ("global:machine.offline")
    const remote: Machine = stores.upsertRemoteNodeMachine({
      name: "kali-cooldown-node",
      capabilities: { hostname: "kali", os: "linux", isKali: true, providers: {}, tools: [], wordlists: [], caidoDetected: false },
    });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "online" } });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "offline" } }); // sent at 75_001
    clock = 100_000;
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "online" } });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "offline" } }); // suppressed (24.999s < 60s)
    clock = 135_001;
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "online" } });
    notifier.observe({ type: "machine.updated", machine: { ...remote, status: "offline" } }); // sent at 135_001

    // sendTest bypasses cooldown even immediately after an alert
    const testRes = await notifier.sendTest(engA.id);
    expect(testRes.ok).toBe(true);

    await notifier.flush();

    expect(dispatched.map((d) => `${d.event}:${d.title}`)).toEqual([
      "approval.created:Approval required: B-1",
      `finding.critical_high:[CRITICAL] #${critB.number} B Critical`,
      "approval.created:Approval required: A-1",
      "approval.created:Approval required: B-4 allowed",
      "approval.created:Approval required: A-3 allowed",
      "approval.created:Approval required: M-1",
      "approval.created:Approval required: M-2",
      "machine.offline:Worker machine offline: kali-cooldown-node",
      "machine.offline:Worker machine offline: kali-cooldown-node",
      "test:Riftor webhook test notification (Engagement Alpha)",
    ]);
  });
});

describe("HTTP /api/secrets & /api/notifications/test engagement routing", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let globalServer: ReturnType<typeof Bun.serve>;
  let alphaServer: ReturnType<typeof Bun.serve>;
  let globalHits: Array<Record<string, unknown>>;
  let alphaHits: Array<Record<string, unknown>>;
  let viewerToken: string;
  let operatorToken: string;
  let engA: Engagement;
  let engB: Engagement;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-webhook-routing-http-"));
    globalHits = [];
    alphaHits = [];
    globalServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        globalHits.push((await req.json()) as Record<string, unknown>);
        return new Response("ok", { status: 200 });
      },
    });
    alphaServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        alphaHits.push((await req.json()) as Record<string, unknown>);
        return new Response("ok", { status: 200 });
      },
    });

    srv = await startRiftorServer({ dataDir: tmpDir, host: "127.0.0.1", port: 0, authToken: "routing-admin" });
    viewerToken = srv.stores.tokens.createAccessToken({ label: "Viewer", role: "viewer" }).rawToken;
    operatorToken = srv.stores.tokens.createAccessToken({ label: "Operator", role: "operator" }).rawToken;
    engA = srv.stores.createEngagement({
      name: "Alpha Corp",
      scope: { target: "alpha.example", inScope: ["alpha.example"], outOfScope: [], mode: "strict" },
    });
    engB = srv.stores.createEngagement({
      name: "Beta Corp",
      scope: { target: "beta.example", inScope: ["beta.example"], outOfScope: [], mode: "strict" },
    });
  });

  afterAll(() => {
    srv.stop();
    globalServer.stop(true);
    alphaServer.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("never leaks engagement webhook URLs, enforces admin RBAC, and routes test alerts", async () => {
    const globalUrl = `http://127.0.0.1:${globalServer.port}/global-secret-path`;
    const alphaUrl = `http://127.0.0.1:${alphaServer.port}/alpha-secret-path`;

    // Configure global webhook + cooldown
    const putGlobal = await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        webhookUrl: globalUrl,
        webhookEvents: ["approval.created", "finding.critical_high", "bogus.event"],
        webhookCooldownSec: 30,
      }),
    });
    expect(putGlobal.status).toBe(200);

    // Empty engagementId rejected cleanly
    const badEng = await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        engagementWebhook: { engagementId: "   ", url: alphaUrl },
      }),
    });
    expect(badEng.status).toBe(400);

    // Configure engA override
    const putAlpha = await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        engagementWebhook: {
          engagementId: engA.id,
          url: alphaUrl,
          events: ["finding.critical_high", "invalid.evt"],
          cooldownSec: 10,
        },
      }),
    });
    expect(putAlpha.status).toBe(200);

    // GET /api/secrets returns metadata only, NEVER any raw URL
    const getRes = await fetch(`${srv.url}/api/secrets`, {
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
    });
    expect(getRes.status).toBe(200);
    const meta = (await getRes.json()) as {
      webhookConfigured: boolean;
      webhookEvents: string[];
      webhookCooldownSec: number;
      engagementWebhooksMeta: Record<string, { configured: boolean; events: string[]; cooldownSec?: number; url?: string }>;
    };
    expect(meta.webhookConfigured).toBe(true);
    expect(meta.webhookEvents).toEqual(["approval.created", "finding.critical_high"]);
    expect(meta.webhookCooldownSec).toBe(30);
    expect(meta.engagementWebhooksMeta[engA.id]).toEqual({
      configured: true,
      events: ["finding.critical_high"],
      cooldownSec: 10,
    });
    expect(meta.engagementWebhooksMeta[engA.id]!.url).toBeUndefined();

    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain(globalUrl);
    expect(serialized).not.toContain(alphaUrl);
    expect(serialized).not.toContain("global-secret-path");
    expect(serialized).not.toContain("alpha-secret-path");

    // Admin-only RBAC on /api/secrets and /api/notifications/test (including { engagementId })
    for (const token of [viewerToken, operatorToken]) {
      expect(
        (
          await fetch(`${srv.url}/api/secrets`, {
            headers: { Authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${srv.url}/api/notifications/test`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ engagementId: engA.id }),
          })
        ).status,
      ).toBe(403);
    }

    // POST /api/notifications/test with engA.id -> hits alphaServer
    const testAlphaRes = await fetch(`${srv.url}/api/notifications/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ engagementId: engA.id }),
    });
    expect(testAlphaRes.status).toBe(200);
    expect(await testAlphaRes.json()).toMatchObject({ ok: true, status: 200 });
    expect(alphaHits).toHaveLength(1);
    expect(alphaHits[0]).toMatchObject({
      event: "test",
      engagementId: engA.id,
      engagementName: "Alpha Corp",
    });
    expect(globalHits).toHaveLength(0);

    // POST /api/notifications/test with engB.id -> falls back to globalServer
    const testBetaRes = await fetch(`${srv.url}/api/notifications/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ engagementId: engB.id }),
    });
    expect(testBetaRes.status).toBe(200);
    expect(globalHits).toHaveLength(1);
    expect(globalHits[0]).toMatchObject({
      event: "test",
      engagementId: engB.id,
      engagementName: "Beta Corp",
    });

    // POST /api/notifications/test with empty body -> hits globalServer
    const testGlobalRes = await fetch(`${srv.url}/api/notifications/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
    });
    expect(testGlobalRes.status).toBe(200);
    expect(globalHits).toHaveLength(2);
    expect(globalHits[1]!.engagementId).toBeUndefined();

    // Clear engA URL only -> preserves events & cooldownSec, configured becomes false, test falls back to global
    await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        engagementWebhook: { engagementId: engA.id, url: "" },
      }),
    });
    const afterUrlClear = (await (
      await fetch(`${srv.url}/api/secrets`, { headers: { Authorization: `Bearer ${srv.config.authToken}` } })
    ).json()) as typeof meta;
    expect(afterUrlClear.engagementWebhooksMeta[engA.id]).toEqual({
      configured: false,
      events: ["finding.critical_high"],
      cooldownSec: 10,
    });

    await fetch(`${srv.url}/api/notifications/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ engagementId: engA.id }),
    });
    expect(alphaHits).toHaveLength(1);
    expect(globalHits).toHaveLength(3);

    // Clear entire engA override -> removed from engagementWebhooksMeta
    await fetch(`${srv.url}/api/secrets`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        engagementWebhook: { engagementId: engA.id, clear: true },
      }),
    });
    const afterFullClear = (await (
      await fetch(`${srv.url}/api/secrets`, { headers: { Authorization: `Bearer ${srv.config.authToken}` } })
    ).json()) as typeof meta;
    expect(afterFullClear.engagementWebhooksMeta).toEqual({});
  });
});
