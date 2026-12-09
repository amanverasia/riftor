import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorNodeDaemon, type NodeDaemonHandle } from "./nodeDaemon.ts";
import { buildAgentBaseEnv, NEVER_INHERIT_SESSION_ENV } from "./sessionEnv.ts";

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const realWebSocket = globalThis.WebSocket;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const POISON: Record<string, string> = {
  RIFTOR_AUTH_TOKEN: "fake-master-token",
  RIFTOR_NODE_TOKEN: "fake-node-token",
  CAIDO_TOKEN: "fake-caido",
  BURP_MCP_TOKEN: "fake-burp",
  SHODAN_API_KEY: "fake-shodan",
  GITHUB_TOKEN: "fake-gh",
  UNRELATED_HOST_SECRET: "fake-unrelated",
  AWS_SECRET_ACCESS_KEY: "fake-aws",
};
const ENV_KEYS = [...Object.keys(POISON), "RIFTOR_SESSION_TOKEN", "CUSTOM_AGENT_OPT", "ANTHROPIC_API_KEY", "HTTPS_PROXY", "PATH", "HOME", "RIFTOR_API_URL"];

describe("node daemon agent environment", () => {
  let daemon: NodeDaemonHandle | undefined;
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    FakeWebSocket.instances = [];
    (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    dir = mkdtempSync(join(tmpdir(), "riftor-node-env-"));
    for (const k of [...Object.keys(POISON), "CUSTOM_AGENT_OPT", "ANTHROPIC_API_KEY", "HTTPS_PROXY", "RIFTOR_PASSTHROUGH_ENV"]) {
      saved[k] = process.env[k];
    }
  });

  afterEach(() => {
    daemon?.stop();
    daemon = undefined;
    (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("buildAgentBaseEnv drops never-inherit and unlisted vars", () => {
    const out = buildAgentBaseEnv({
      ...POISON,
      PATH: "/bin",
      ANTHROPIC_API_KEY: "fake-provider",
      RIFTOR_PASSTHROUGH_ENV: "CUSTOM_AGENT_OPT,RIFTOR_AUTH_TOKEN",
      CUSTOM_AGENT_OPT: "yes",
    });
    expect(out.PATH).toBe("/bin");
    expect(out.ANTHROPIC_API_KEY).toBe("fake-provider");
    expect(out.CUSTOM_AGENT_OPT).toBe("yes");
    for (const k of Object.keys(POISON)) expect(k in out).toBe(false);
    for (const k of NEVER_INHERIT_SESSION_ENV) expect(k in out).toBe(false);
  });

  test("spawned agent gets filtered daemon env plus spec.env only", async () => {
    Object.assign(process.env, POISON);
    process.env.ANTHROPIC_API_KEY = "fake-provider-key";
    process.env.HTTPS_PROXY = "http://127.0.0.1:3128";
    delete process.env.RIFTOR_PASSTHROUGH_ENV;

    const out = join(dir, "env.json");
    const mock = join(dir, "mock-agent.js");
    // Absolute interpreter path: no dependence on omp/pi (or bun) being on PATH.
    writeFileSync(
      mock,
      `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const snap = {};
for (const k of ${JSON.stringify(ENV_KEYS)}) snap[k] = process.env[k] ?? null;
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(snap));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.type === "get_state") process.stdout.write(JSON.stringify({ id: m.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
});
`,
    );
    chmodSync(mock, 0o755);

    daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: "http://127.0.0.1:9",
      token: "rfn_synthetic_test_token",
      name: "env-node",
      workdir: dir,
      heartbeatMs: 60_000,
    });
    const sock = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    sock.open();
    sock.receive({ type: "ctrl.welcome", machineId: "mch_env", machineName: "env-node" });
    await sleep(0);
    sock.receive({
      type: "ctrl.session.start",
      requestId: "req_env",
      spec: {
        sessionId: "ses_env",
        engagementId: "eng_env",
        machineId: "mch_env",
        provider: "omp",
        binary: mock,
        role: "recon",
        workdir: join(dir, "work"),
        continueSession: false,
        env: { RIFTOR_SESSION_TOKEN: "fake-session-token", CUSTOM_AGENT_OPT: "from-spec" },
      },
    });

    const deadline = Date.now() + 8_000;
    while (!existsSync(out) && Date.now() < deadline) await sleep(20);
    expect(existsSync(out)).toBe(true);
    const env = JSON.parse(readFileSync(out, "utf8")) as Record<string, string | null>;

    for (const k of Object.keys(POISON)) expect(env[k]).toBeNull();
    // spec.env wins and is delivered
    expect(env.RIFTOR_SESSION_TOKEN).toBe("fake-session-token");
    expect(env.CUSTOM_AGENT_OPT).toBe("from-spec");
    expect(env.RIFTOR_API_URL).toBeTruthy();
    // allowlisted values stay consistent with the local path
    expect(env.ANTHROPIC_API_KEY).toBe("fake-provider-key");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
    expect(env.PATH).toBe(process.env.PATH ?? null);
    expect(env.HOME).toBe(process.env.HOME ?? null);
  });
});
