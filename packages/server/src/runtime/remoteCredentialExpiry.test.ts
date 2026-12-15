import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ControlToNodeFrame,
  MachineCapabilities,
  MachineReadiness,
} from "@riftor/contracts";
import type { ServerWebSocket } from "bun";
import type { ServerWsData } from "../api/wsHub.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { probeLocalMachine } from "./sshTransport.ts";

const LLM_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

async function withIsolatedPiAuthEnv<T>(
  piDir: string,
  binDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  };
  for (const key of LLM_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.PATH = `${binDir}:${saved.PATH ?? ""}`;
  process.env.PI_CODING_AGENT_DIR = piDir;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function registerSimulatedNode(
  srv: RiftorServerHandle,
  opts: {
    label: string;
    getCaps: () => MachineCapabilities;
    modelsByProvider?: Partial<Record<"omp" | "pi", Array<{ provider: string; id: string }>>>;
  },
): string {
  const tokenId = srv.stores.createNodeToken({ label: opts.label }).record.id;
  const sockData: Extract<ServerWsData, { kind: "node" }> = {
    kind: "node",
    tokenId,
    label: opts.label,
  };
  const sock = {
    data: sockData as ServerWsData,
    send: (raw: string) => {
      const frame = JSON.parse(raw) as ControlToNodeFrame;
      if (frame.type === "ctrl.probe") {
        queueMicrotask(() => {
          srv.nodeHub.handleMessage(
            sock as unknown as ServerWebSocket<ServerWsData>,
            JSON.stringify({
              type: "node.rpc.result",
              requestId: frame.requestId,
              ok: true,
              data: { capabilities: opts.getCaps() },
            }),
          );
        });
      } else if (frame.type === "ctrl.models.list") {
        const provider = frame.provider === "pi" ? "pi" : "omp";
        const models = opts.modelsByProvider?.[provider] ?? [{ provider: "openai-codex", id: "gpt-5.4" }];
        queueMicrotask(() => {
          srv.nodeHub.handleMessage(
            sock as unknown as ServerWebSocket<ServerWsData>,
            JSON.stringify({
              type: "node.rpc.result",
              requestId: frame.requestId,
              ok: true,
              data: { models },
            }),
          );
        });
      }
    },
    close: () => {},
  };

  srv.nodeHub.handleMessage(
    sock as unknown as ServerWebSocket<ServerWsData>,
    JSON.stringify({
      type: "node.hello",
      payload: { name: opts.label, capabilities: opts.getCaps() },
    }),
  );

  return sockData.machineId!;
}

describe("probeLocalMachine providerAuthStatus diagnostics", () => {
  test("populates providerAuthStatus.pi only when pi OAuth credentials are expired and never leaks secrets", async () => {
    const root = mkdtempSync(join(tmpdir(), "riftor-remote-pi-probe-"));
    const piDir = join(root, "pi-agent");
    const binDir = join(root, "bin");
    mkdirSync(piDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const piStub = join(binDir, "pi");
    writeFileSync(piStub, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(piStub, 0o755);

    const secretToken = "sk-fake-remote-oauth-secret-9999";
    const pastMs = Date.now() - 120_000;
    const futureMs = Date.now() + 3_600_000;

    try {
      await withIsolatedPiAuthEnv(piDir, binDir, async () => {
        writeFileSync(
          join(piDir, "auth.json"),
          JSON.stringify({
            "openai-codex": { type: "oauth", access: secretToken, expires: pastMs },
          }),
          "utf8",
        );

        const expiredCaps = await probeLocalMachine();
        expect(expiredCaps.providers.pi).toBeTruthy();
        expect(expiredCaps.providerAuthStatus?.pi).toEqual({
          expired: true,
          expiredProviders: ["openai-codex"],
          detail: "Stored pi OAuth credential expired (openai-codex) with no refresh token.",
        });
        expect(JSON.stringify(expiredCaps)).not.toContain(secretToken);

        writeFileSync(
          join(piDir, "auth.json"),
          JSON.stringify({
            "openai-codex": { type: "oauth", access: "tok-valid-fake", expires: futureMs },
          }),
          "utf8",
        );

        const validCaps = await probeLocalMachine();
        expect(validCaps.providerAuthStatus).toBeUndefined();
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("POST /api/machines/:id/readiness remote_daemon credential expiry", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-remote-expiry-api-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function checkReadiness(machineId: string): Promise<{ status: number; bodyText: string; readiness: MachineReadiness }> {
    const res = await fetch(`${srv.url}/api/machines/${machineId}/readiness`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.config.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ checkAuth: true, refresh: true }),
    });
    const bodyText = await res.text();
    const parsed = JSON.parse(bodyText) as { readiness: MachineReadiness };
    return { status: res.status, bodyText, readiness: parsed.readiness };
  }

  test("surfaces provider_auth_expired blocker when pi is the sole provider on a remote daemon", async () => {
    const caps: MachineCapabilities = {
      hostname: "kali-pi-only",
      os: "linux/x64",
      isKali: true,
      providers: { pi: "/usr/bin/pi" },
      tools: ["nmap"],
      wordlists: [],
      caidoDetected: false,
      providerAuthStatus: {
        pi: {
          expired: true,
          expiredProviders: ["openai-codex"],
          detail: "Stored pi OAuth credential expired (openai-codex) with no refresh token.",
        },
      },
    };

    const machineId = registerSimulatedNode(srv, {
      label: "kali-pi-only",
      getCaps: () => caps,
      modelsByProvider: { pi: [{ provider: "openai-codex", id: "gpt-5.4" }] },
    });

    const { status, readiness } = await checkReadiness(machineId);
    expect(status).toBe(200);
    expect(readiness.status).toBe("blocked");
    expect(readiness.providers.find((p) => p.provider === "pi")).toMatchObject({
      installed: true,
      auth: "expired",
      modelCount: 1,
    });
    expect(readiness.issues).toEqual([
      expect.objectContaining({
        code: "provider_auth_expired",
        severity: "blocker",
        provider: "pi",
        detail: "Stored pi OAuth credential expired (openai-codex) with no refresh token.",
      }),
    ]);
  });

  test("surfaces provider_auth_expired warning when omp is signed in alongside expired pi", async () => {
    const caps: MachineCapabilities = {
      hostname: "kali-omp-and-pi",
      os: "linux/x64",
      isKali: true,
      providers: { omp: "/usr/bin/omp", pi: "/usr/bin/pi" },
      tools: ["nmap"],
      wordlists: [],
      caidoDetected: false,
      providerAuthStatus: {
        pi: {
          expired: true,
          expiredProviders: ["anthropic"],
          detail: "Stored pi OAuth credential expired (anthropic) with no refresh token.",
        },
      },
    };

    const machineId = registerSimulatedNode(srv, {
      label: "kali-omp-and-pi",
      getCaps: () => caps,
      modelsByProvider: {
        omp: [{ provider: "anthropic", id: "claude-sonnet-4-5" }],
        pi: [{ provider: "anthropic", id: "claude-sonnet-4-5" }],
      },
    });

    const { status, readiness } = await checkReadiness(machineId);
    expect(status).toBe(200);
    expect(readiness.status).toBe("degraded");
    expect(readiness.providers.find((p) => p.provider === "omp")).toMatchObject({
      installed: true,
      auth: "ok",
      modelCount: 1,
    });
    expect(readiness.providers.find((p) => p.provider === "pi")).toMatchObject({
      installed: true,
      auth: "expired",
      modelCount: 1,
    });
    expect(readiness.issues).toEqual([
      expect.objectContaining({
        code: "provider_auth_expired",
        severity: "warning",
        provider: "pi",
      }),
    ]);
  });

  test("propagates probeLocalMachine() expiry over node.hello/ctrl.probe without leaking token strings", async () => {
    const root = mkdtempSync(join(tmpdir(), "riftor-remote-e2e-probe-"));
    const piDir = join(root, "pi-agent");
    const binDir = join(root, "bin");
    mkdirSync(piDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const piStub = join(binDir, "pi");
    writeFileSync(piStub, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(piStub, 0o755);

    const secretToken = "ya29.fake-remote-token-leak-check";
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "google-gemini": { type: "oauth", access: secretToken, expires: Date.now() - 30_000 },
      }),
      "utf8",
    );

    try {
      const probedCaps = await withIsolatedPiAuthEnv(piDir, binDir, async () => await probeLocalMachine());
      // Keep only pi in providers for deterministic readiness outcome regardless of host omp install
      const remoteCaps: MachineCapabilities = {
        ...probedCaps,
        providers: { pi: probedCaps.providers.pi || piStub },
        tools: ["nmap"],
        brokenTools: undefined,
      };

      const machineId = registerSimulatedNode(srv, {
        label: "kali-e2e-probe",
        getCaps: () => remoteCaps,
        modelsByProvider: { pi: [] },
      });

      const { status, bodyText, readiness } = await checkReadiness(machineId);
      expect(status).toBe(200);
      expect(readiness.status).toBe("blocked");
      expect(readiness.issues).toEqual([
        expect.objectContaining({
          code: "provider_auth_expired",
          severity: "blocker",
          provider: "pi",
          detail: "Stored pi OAuth credential expired (google-gemini) with no refresh token.",
        }),
      ]);
      expect(bodyText).not.toContain(secretToken);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
