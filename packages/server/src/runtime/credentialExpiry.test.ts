import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentSession,
  ControlToNodeFrame,
  Machine,
  MachineCapabilities,
  MachineReadiness,
} from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import type { ServerWsData } from "../api/wsHub.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import {
  assessMachineReadiness,
  checkLocalPiCredentialExpiry,
  findRecentProviderAuthError,
  inspectPiAuthJsonExpiry,
} from "./readiness.ts";

function makeMachine(overrides: Partial<Machine> = {}, caps: Partial<MachineCapabilities> = {}): Machine {
  return {
    id: "mch_test",
    name: "office-kali",
    kind: "remote_daemon",
    status: "online",
    capabilities: {
      hostname: "kali",
      os: "linux/x64",
      isKali: true,
      providers: { omp: "/home/op/.bun/bin/omp" },
      tools: ["nmap", "nuclei"],
      wordlists: [],
      caidoDetected: false,
      ...caps,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "ses_test",
    engagementId: "eng_test",
    machineId: "mch_test",
    provider: "omp",
    role: "recon",
    title: "Test Session",
    status: "idle",
    workdir: "/tmp",
    costUsd: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("inspectPiAuthJsonExpiry", () => {
  const now = 1_750_000_000_000;

  test("flags expired OAuth tokens without a refresh token and never leaks raw secrets", () => {
    const secretToken = "sk-ant-fake-supersecret-token-9999";
    const raw = JSON.stringify({
      "openai-codex": { type: "oauth", access: secretToken, expires: now - 60_000 },
    });
    const res = inspectPiAuthJsonExpiry(raw, {}, now);
    expect(res.expired).toBe(true);
    expect(res.expiredProviders).toEqual(["openai-codex"]);
    expect(res.detail).toContain("openai-codex");
    expect(res.detail).not.toContain(secretToken);
  });

  test("supports epoch-second timestamps when checking expiry", () => {
    const raw = JSON.stringify({
      anthropic: { type: "oauth", access: "tok_abc", expires: Math.floor((now - 10_000) / 1000) },
    });
    const res = inspectPiAuthJsonExpiry(raw, {}, now);
    expect(res.expired).toBe(true);
    expect(res.expiredProviders).toEqual(["anthropic"]);
  });

  test("allows expired OAuth tokens when a refresh token is present", () => {
    const raw = JSON.stringify({
      anthropic: { type: "oauth", access: "tok_abc", refresh: "rt_valid", expires: now - 60_000 },
    });
    expect(inspectPiAuthJsonExpiry(raw, {}, now)).toEqual({ expired: false, expiredProviders: [] });
  });

  test("allows unexpired OAuth or companion api_key entries", () => {
    const mixed = JSON.stringify({
      "openai-codex": { type: "oauth", access: "tok_old", expires: now - 60_000 },
      openai: { type: "api_key", key: "sk-fake-other-key" },
    });
    expect(inspectPiAuthJsonExpiry(mixed, {}, now)).toEqual({
      expired: false,
      expiredProviders: ["openai-codex"],
    });

    const future = JSON.stringify({
      "openai-codex": { type: "oauth", access: "tok_live", expires: now + 60_000 },
    });
    expect(inspectPiAuthJsonExpiry(future, {}, now)).toEqual({ expired: false, expiredProviders: [] });
  });

  test("ignores expired auth.json when an LLM API key env var is active", () => {
    const raw = JSON.stringify({
      anthropic: { type: "oauth", access: "tok_old", expires: now - 60_000 },
    });
    expect(inspectPiAuthJsonExpiry(raw, { OPENAI_API_KEY: "sk-fake-env" }, now)).toEqual({
      expired: false,
      expiredProviders: [],
    });
  });

  test("handles missing or malformed auth.json gracefully", () => {
    expect(inspectPiAuthJsonExpiry("{not-json", {}, now)).toEqual({ expired: false, expiredProviders: [] });
    expect(inspectPiAuthJsonExpiry("[]", {}, now)).toEqual({ expired: false, expiredProviders: [] });

    const dir = mkdtempSync(join(tmpdir(), "riftor-pi-auth-"));
    try {
      expect(checkLocalPiCredentialExpiry(dir, {}, now)).toEqual({ expired: false, expiredProviders: [] });
      writeFileSync(
        join(dir, "auth.json"),
        JSON.stringify({ "google-gemini": { type: "oauth", access: "ya29.fake", expires: now - 5_000 } }),
      );
      const res = checkLocalPiCredentialExpiry(dir, {}, now);
      expect(res.expired).toBe(true);
      expect(res.expiredProviders).toEqual(["google-gemini"]);
      expect(res.detail).not.toContain("ya29.fake");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("findRecentProviderAuthError", () => {
  const now = Date.parse("2026-06-01T12:00:00.000Z");

  test("returns the most recent provider_auth error within 24h", () => {
    const res = findRecentProviderAuthError(
      [
        makeSession({
          id: "ses_old",
          status: "idle",
          updatedAt: "2026-06-01T10:00:00.000Z",
        }),
        makeSession({
          id: "ses_auth_err",
          status: "error",
          errorCategory: "provider_auth",
          statusDetail: "401 OAuth token expired",
          updatedAt: "2026-06-01T11:30:00.000Z",
        }),
      ],
      "mch_test",
      "omp",
      now,
    );
    expect(res).toEqual({
      sessionId: "ses_auth_err",
      detail: "401 OAuth token expired",
      updatedAt: "2026-06-01T11:30:00.000Z",
    });
  });

  test("clears once a newer session succeeds or reaches a healthy state", () => {
    const res = findRecentProviderAuthError(
      [
        makeSession({
          id: "ses_auth_err",
          status: "error",
          errorCategory: "provider_auth",
          statusDetail: "401 OAuth token expired",
          updatedAt: "2026-06-01T11:00:00.000Z",
        }),
        makeSession({
          id: "ses_recovered",
          status: "working",
          updatedAt: "2026-06-01T11:45:00.000Z",
        }),
      ],
      "mch_test",
      "omp",
      now,
    );
    expect(res).toBeUndefined();
  });

  test("ignores errors older than maxAgeMs and isolates machine/provider pairs", () => {
    expect(
      findRecentProviderAuthError(
        [
          makeSession({
            id: "ses_stale",
            status: "error",
            errorCategory: "provider_auth",
            updatedAt: "2026-05-31T10:00:00.000Z",
          }),
        ],
        "mch_test",
        "omp",
        now,
      ),
    ).toBeUndefined();

    expect(
      findRecentProviderAuthError(
        [
          makeSession({
            id: "ses_other_provider",
            provider: "pi",
            status: "error",
            errorCategory: "provider_auth",
            updatedAt: "2026-06-01T11:50:00.000Z",
          }),
          makeSession({
            id: "ses_other_machine",
            machineId: "mch_other",
            status: "error",
            errorCategory: "provider_auth",
            updatedAt: "2026-06-01T11:55:00.000Z",
          }),
        ],
        "mch_test",
        "omp",
        now,
      ),
    ).toBeUndefined();
  });
});

describe("assessMachineReadiness expired credential handling", () => {
  test("probe errors classified as provider_auth produce expired blocker", () => {
    const r = assessMachineReadiness({
      machine: makeMachine(),
      online: true,
      authChecks: { omp: { modelCount: 0, error: "401 unauthorized: access token expired", expiredSource: "probe" } },
    });
    expect(r.status).toBe("blocked");
    expect(r.providers[0]).toMatchObject({ provider: "omp", auth: "expired" });
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({
      code: "provider_auth_expired",
      severity: "blocker",
      provider: "omp",
    });
    expect(r.issues[0]!.remediation.join("\n")).toContain("/login");
  });

  test("stored_token expiry blocks when sole provider and warns when another provider is ok", () => {
    const blocked = assessMachineReadiness({
      machine: makeMachine({}, { providers: { pi: "/usr/local/bin/pi" } }),
      online: true,
      authChecks: {
        pi: { modelCount: 4, expiredDetail: "Stored pi OAuth credential expired", expiredSource: "stored_token" },
      },
    });
    expect(blocked.status).toBe("blocked");
    expect(blocked.issues[0]).toMatchObject({ code: "provider_auth_expired", severity: "blocker", provider: "pi" });

    const degraded = assessMachineReadiness({
      machine: makeMachine({}, { providers: { omp: "/bin/omp", pi: "/bin/pi" } }),
      online: true,
      authChecks: {
        omp: { modelCount: 3 },
        pi: { modelCount: 4, expiredDetail: "Stored pi OAuth credential expired", expiredSource: "stored_token" },
      },
    });
    expect(degraded.status).toBe("degraded");
    expect(degraded.issues[0]).toMatchObject({ code: "provider_auth_expired", severity: "warning", provider: "pi" });
  });

  test("blocks when one provider is missing auth and the other is definitively expired", () => {
    const r = assessMachineReadiness({
      machine: makeMachine({}, { providers: { omp: "/bin/omp", pi: "/bin/pi" } }),
      online: true,
      authChecks: {
        omp: { modelCount: 0 },
        pi: { modelCount: 4, expiredDetail: "Stored pi OAuth credential expired", expiredSource: "stored_token" },
      },
    });
    expect(r.status).toBe("blocked");
    expect(r.issues.map((i) => [i.code, i.severity])).toEqual([
      ["provider_auth_missing", "blocker"],
      ["provider_auth_expired", "blocker"],
    ]);
  });

  test("recent_session expiry emits a non-blocking warning so re-authenticated operators can launch", () => {
    const r = assessMachineReadiness({
      machine: makeMachine(),
      online: true,
      authChecks: {
        omp: {
          modelCount: 2,
          expiredDetail: "Most recent omp session failed authentication: OAuth token expired",
          expiredSource: "recent_session",
        },
      },
    });
    expect(r.status).toBe("degraded");
    expect(r.providers[0]).toMatchObject({ provider: "omp", auth: "expired", modelCount: 2 });
    expect(r.issues[0]).toMatchObject({
      code: "provider_auth_expired",
      severity: "warning",
      title: "omp credentials may have expired",
    });
  });
});

describe("POST /api/machines/:id/readiness with recent provider_auth session error", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let machineId: string;
  let engagementId: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-readiness-expiry-api-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const eng = srv.stores.createEngagement({
      name: "Expiry Readiness API Test",
      scope: { target: "expiry.test", inScope: ["expiry.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;

    const tokenId = srv.stores.tokens.createNodeToken({ label: "expiry-node" }).record.id;
    const caps: MachineCapabilities = {
      hostname: "expiry-kali",
      os: "linux/x64",
      isKali: true,
      providers: { omp: "/usr/bin/omp" },
      tools: ["nmap"],
      wordlists: [],
      caidoDetected: false,
    };
    const sockData: Extract<ServerWsData, { kind: "node" }> = { kind: "node", tokenId, label: "expiry-node" };
    const sock = {
      data: sockData as ServerWsData,
      send: (raw: string) => {
        const frame = JSON.parse(raw) as ControlToNodeFrame;
        if (frame.type === "ctrl.probe") {
          queueMicrotask(() => {
            srv.nodeHub.handleMessage(
              sock as unknown as ServerWebSocket<ServerWsData>,
              JSON.stringify({ type: "node.rpc.result", requestId: frame.requestId, ok: true, data: { capabilities: caps } }),
            );
          });
        } else if (frame.type === "ctrl.models.list") {
          queueMicrotask(() => {
            srv.nodeHub.handleMessage(
              sock as unknown as ServerWebSocket<ServerWsData>,
              JSON.stringify({
                type: "node.rpc.result",
                requestId: frame.requestId,
                ok: true,
                data: { models: [{ provider: "openai-codex", id: "gpt-5.4" }] },
              }),
            );
          });
        }
      },
      close: () => {},
    };
    srv.nodeHub.handleMessage(
      sock as unknown as ServerWebSocket<ServerWsData>,
      JSON.stringify({ type: "node.hello", payload: { name: "expiry-node", capabilities: caps } }),
    );
    machineId = sockData.machineId!;

    const ses = srv.stores.createSessionRecord({
      engagementId,
      machineId,
      provider: "omp",
      role: "recon",
      title: "Recent failed session",
      workdir: tmpDir,
    });
    srv.stores.updateSessionState(ses.id, {
      status: "error",
      errorCategory: "provider_auth",
      statusDetail: "401 access token expired",
    });
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("surfaces provider_auth_expired warning from recent session history", async () => {
    const res = await fetch(`${srv.url}/api/machines/${machineId}/readiness`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ checkAuth: true, refresh: true }),
    });
    expect(res.status).toBe(200);
    const { readiness } = (await res.json()) as { readiness: MachineReadiness };
    expect(readiness.status).toBe("degraded");
    expect(readiness.providers.find((p) => p.provider === "omp")).toMatchObject({
      installed: true,
      auth: "expired",
      modelCount: 1,
    });
    expect(readiness.issues).toHaveLength(1);
    expect(readiness.issues[0]).toMatchObject({
      code: "provider_auth_expired",
      severity: "warning",
      provider: "omp",
    });
    expect(readiness.issues[0]!.detail).toContain("401 access token expired");
  });
});
