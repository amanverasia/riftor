import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCapabilities } from "@riftor/contracts";
import { WsHub } from "../api/wsHub.ts";
import { loadConfig } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { RiftorStores } from "../db/stores.ts";
import { NodeHub } from "./nodeHub.ts";
import { SessionManager } from "./sessionManager.ts";

const LOCAL_CAPS: MachineCapabilities = {
  hostname: "local-test",
  os: "darwin",
  isKali: false,
  providers: { omp: "omp" },
  tools: [],
  wordlists: [],
  caidoDetected: false,
};

const ENV_KEYS = [
  "RIFTOR_AUTH_TOKEN",
  "RIFTOR_SESSION_TOKEN",
  "CAIDO_TOKEN",
  "BURP_MCP_TOKEN",
  "SHODAN_API_KEY",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_BASE_URL",
  "HTTPS_PROXY",
  "UNRELATED_HOST_SECRET",
  "CUSTOM_AGENT_OPT",
  "PATH",
  "HOME",
] as const;

function mockAgentScript(outPath: string): string {
  return `
    const fs = require("node:fs");
    const readline = require("node:readline");
    const snapshot = {};
    for (const key of ${JSON.stringify(ENV_KEYS)}) snapshot[key] = process.env[key] ?? null;
    fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(snapshot));
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.type === "get_state") {
        process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
      }
    });
  `;
}

async function waitForFile(path: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe("Agent session environment isolation", () => {
  let tmpDir: string;
  let workDir: string;
  let stores: RiftorStores;
  let wsHub: WsHub;
  let nodeHub: NodeHub;
  let sessionManager: SessionManager;
  let engagementId: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-session-env-test-"));
    workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    const config = loadConfig({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const db = openDatabase(config.dbPath);
    stores = new RiftorStores(db, tmpDir);
    stores.upsertLocalMachine(LOCAL_CAPS);
    wsHub = new WsHub();
    nodeHub = new NodeHub(stores, wsHub, config);
    sessionManager = new SessionManager(stores, wsHub, config, nodeHub);

    const eng = stores.createEngagement({
      name: "Session Env Isolation",
      scope: { target: "example.test", inScope: ["example.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = eng.id;

    for (const key of [
      "RIFTOR_AUTH_TOKEN",
      "CAIDO_TOKEN",
      "BURP_MCP_TOKEN",
      "SHODAN_API_KEY",
      "GITHUB_TOKEN",
      "ANTHROPIC_API_KEY",
      "OPENAI_BASE_URL",
      "HTTPS_PROXY",
      "UNRELATED_HOST_SECRET",
      "CUSTOM_AGENT_OPT",
      "RIFTOR_PASSTHROUGH_ENV",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.RIFTOR_AUTH_TOKEN = "fake_master_token_for_test";
    process.env.CAIDO_TOKEN = "fake_caido_token_for_test";
    process.env.BURP_MCP_TOKEN = "fake_burp_token_for_test";
    process.env.SHODAN_API_KEY = "fake_shodan_key_for_test";
    process.env.GITHUB_TOKEN = "fake_github_token_for_test";
    process.env.ANTHROPIC_API_KEY = "fake_anthropic_key_for_test";
    process.env.OPENAI_BASE_URL = "https://llm-proxy.example.test/v1";
    process.env.HTTPS_PROXY = "http://proxy.example.test:8080";
    process.env.UNRELATED_HOST_SECRET = "fake_unrelated_secret_value";
    process.env.CUSTOM_AGENT_OPT = "custom_agent_opt_value";
    process.env.RIFTOR_PASSTHROUGH_ENV = "CUSTOM_AGENT_OPT,RIFTOR_AUTH_TOKEN,CAIDO_TOKEN";
  });

  afterEach(() => {
    sessionManager.shutdown();
    nodeHub.disconnectAll();
    stores.db.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function launchAndSnapshot(role: "tester" | "recon", title: string) {
    const outPath = join(tmpDir, `${role}-env.json`);
    const session = await sessionManager.createSession({
      engagementId,
      machineId: "mch_local",
      provider: "omp",
      role,
      title,
      workdir: workDir,
      customCommand: { command: process.execPath, args: ["-e", mockAgentScript(outPath)] },
    });
    await waitForFile(outPath);
    const snapshot = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, string | null>;
    return { session, snapshot };
  }

  test("non-recon sessions inherit allowlisted provider/proxy/passthrough vars, never Riftor, OSINT or arbitrary host secrets", async () => {
    const { session, snapshot } = await launchAndSnapshot("tester", "Isolated Tester");

    expect(snapshot.PATH).toBeTruthy();
    expect(snapshot.HOME).toBeTruthy();

    expect(snapshot.ANTHROPIC_API_KEY).toBe("fake_anthropic_key_for_test");
    expect(snapshot.OPENAI_BASE_URL).toBe("https://llm-proxy.example.test/v1");
    expect(snapshot.HTTPS_PROXY).toBe("http://proxy.example.test:8080");
    expect(snapshot.CUSTOM_AGENT_OPT).toBe("custom_agent_opt_value");

    expect(snapshot.RIFTOR_AUTH_TOKEN).toBeNull();
    expect(snapshot.CAIDO_TOKEN).toBeNull();
    expect(snapshot.BURP_MCP_TOKEN).toBeNull();
    expect(snapshot.SHODAN_API_KEY).toBeNull();
    expect(snapshot.GITHUB_TOKEN).toBeNull();
    expect(snapshot.UNRELATED_HOST_SECRET).toBeNull();

    // The agent gets its own, freshly minted session token (never the master).
    expect(snapshot.RIFTOR_SESSION_TOKEN).toBeTruthy();
    expect(snapshot.RIFTOR_SESSION_TOKEN).not.toBe("fake_master_token_for_test");
    const sessionTokenCtx = sessionManager.verifySessionToken(snapshot.RIFTOR_SESSION_TOKEN!);
    expect(sessionTokenCtx?.sessionId).toBe(session.id);
  });

  test("recon sessions get OSINT keys and provider vars, still no Riftor, Caido/Burp or unrelated host secrets", async () => {
    const { snapshot } = await launchAndSnapshot("recon", "Isolated Recon");

    expect(snapshot.SHODAN_API_KEY).toBe("fake_shodan_key_for_test");
    expect(snapshot.GITHUB_TOKEN).toBe("fake_github_token_for_test");
    expect(snapshot.ANTHROPIC_API_KEY).toBe("fake_anthropic_key_for_test");

    expect(snapshot.RIFTOR_AUTH_TOKEN).toBeNull();
    expect(snapshot.CAIDO_TOKEN).toBeNull();
    expect(snapshot.BURP_MCP_TOKEN).toBeNull();
    expect(snapshot.UNRELATED_HOST_SECRET).toBeNull();
  });
});
