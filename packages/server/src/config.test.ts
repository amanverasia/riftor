import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadSecrets, saveSecrets } from "./config.ts";

// Never touch the real ~/.riftor: every test gets an isolated temp data dir.
const ENV_KEYS = [
  "RIFTOR_PORT",
  "RIFTOR_AUTH_TOKEN",
  "CAIDO_URL",
  "CAIDO_TOKEN",
  "BURP_MCP_URL",
  "BURP_MCP_TOKEN",
  "SHODAN_API_KEY",
  "GITHUB_TOKEN",
  "GITHUB_PAT",
  "RIFTOR_WEBHOOK_URL",
] as const;

let savedEnv: Record<string, string | undefined>;
let dir: string;

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function corruptBackupsOf(fileName: string): string[] {
  return readdirSync(dir).filter((entry) => entry.startsWith(`${fileName}.corrupt-`));
}

function captureConsoleError(fn: () => void): string {
  const messages: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    messages.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    fn();
  } finally {
    console.error = original;
  }
  return messages.join("\n");
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "riftor-config-test-"));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig auth token handling", () => {
  test("mints and persists a private token only when no config exists", () => {
    const cfg = loadConfig({ dataDir: dir });
    expect(cfg.authToken).toMatch(/^[0-9a-f]{64}$/);

    const path = join(dir, "config.json");
    const persisted = JSON.parse(readFileSync(path, "utf8")) as { authToken: string };
    expect(persisted.authToken).toBe(cfg.authToken);
    expect(modeOf(path)).toBe(0o600);
  });

  test("loads an existing token without rewriting the file", () => {
    const path = join(dir, "config.json");
    const token = "a".repeat(64);
    const raw = JSON.stringify({ authToken: token }, null, 2);
    writeFileSync(path, raw);

    const cfg = loadConfig({ dataDir: dir });
    expect(cfg.authToken).toBe(token);
    expect(readFileSync(path, "utf8")).toBe(raw);
  });

  test("refuses to start on corrupt config and never silently rotates the token", () => {
    const path = join(dir, "config.json");
    const corrupt = '{ "authToken": "truncated';
    writeFileSync(path, corrupt);

    expect(() => loadConfig({ dataDir: dir })).toThrow(/cannot read .*config\.json/);
    // Original file is untouched and no replacement token was written.
    expect(readFileSync(path, "utf8")).toBe(corrupt);

    const backups = corruptBackupsOf("config.json");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]!), "utf8")).toBe(corrupt);

    // A second attempt still refuses instead of minting a fresh token.
    expect(() => loadConfig({ dataDir: dir })).toThrow(/NO new auth token/);
    expect(readFileSync(path, "utf8")).toBe(corrupt);
    expect(corruptBackupsOf("config.json")).toHaveLength(1);
  });

  test("treats a config without a usable authToken as corrupt", () => {
    const path = join(dir, "config.json");
    const raw = JSON.stringify({ authToken: "" });
    writeFileSync(path, raw);

    expect(() => loadConfig({ dataDir: dir })).toThrow(/authToken/);
    expect(readFileSync(path, "utf8")).toBe(raw);
    expect(corruptBackupsOf("config.json")).toHaveLength(1);
  });

  test("an explicit token override never touches a corrupt config file", () => {
    const path = join(dir, "config.json");
    const corrupt = "not json at all";
    writeFileSync(path, corrupt);

    const cfg = loadConfig({ dataDir: dir, authToken: "explicit-test-token" });
    expect(cfg.authToken).toBe("explicit-test-token");
    expect(readFileSync(path, "utf8")).toBe(corrupt);
  });
});

describe("loadSecrets / saveSecrets corrupt file handling", () => {
  test("loads valid secrets from disk", () => {
    writeFileSync(
      join(dir, "secrets.json"),
      JSON.stringify({ caidoToken: "fake-caido-token", webhookEvents: ["approval.created"] }),
    );

    const secrets = loadSecrets(dir);
    expect(secrets.caidoToken).toBe("fake-caido-token");
    expect(secrets.webhookEvents).toEqual(["approval.created"]);
  });

  test("preserves corrupt secrets, warns, and never loses the original on later saves", () => {
    const path = join(dir, "secrets.json");
    const corrupt = '{"caidoToken": "fake-but-precious-token"';
    writeFileSync(path, corrupt);

    let secrets: ReturnType<typeof loadSecrets> | undefined;
    const warning = captureConsoleError(() => {
      secrets = loadSecrets(dir);
    });
    expect(secrets!.caidoToken).toBeUndefined();
    expect(warning).toContain("corrupt");
    expect(warning).toContain("preserved");

    const backups = corruptBackupsOf("secrets.json");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]!), "utf8")).toBe(corrupt);
    // Original is still in place until the operator decides what to do.
    expect(readFileSync(path, "utf8")).toBe(corrupt);

    // Saving new secrets must not destroy the only copy of the old credentials
    // and must not spawn duplicate backups.
    saveSecrets(dir, { caidoToken: "new-fake-token" });
    expect(corruptBackupsOf("secrets.json")).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]!), "utf8")).toBe(corrupt);
    expect((JSON.parse(readFileSync(path, "utf8")) as { caidoToken?: string }).caidoToken).toBe(
      "new-fake-token",
    );
  });

  test("saveSecrets alone backs up corrupt secrets before overwriting", () => {
    const path = join(dir, "secrets.json");
    const corrupt = "definitely-not-json";
    writeFileSync(path, corrupt);

    const warning = captureConsoleError(() => {
      saveSecrets(dir, { webhookUrl: "https://example.test/hook" });
    });
    expect(warning).toContain("corrupt");

    const backups = corruptBackupsOf("secrets.json");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]!), "utf8")).toBe(corrupt);
    expect(loadSecrets(dir).webhookUrl).toBe("https://example.test/hook");
  });
});

describe("config file permissions", () => {
  test("tightens group/world-readable config and secrets files on load", () => {
    const configPath = join(dir, "config.json");
    const secretsPath = join(dir, "secrets.json");
    writeFileSync(configPath, JSON.stringify({ authToken: "b".repeat(64) }));
    writeFileSync(secretsPath, JSON.stringify({ webhookEvents: ["approval.created"] }));
    chmodSync(configPath, 0o644);
    chmodSync(secretsPath, 0o644);

    loadConfig({ dataDir: dir });
    loadSecrets(dir);

    expect(modeOf(configPath)).toBe(0o600);
    expect(modeOf(secretsPath)).toBe(0o600);
  });
});

describe("loadConfig port validation", () => {
  test("rejects invalid RIFTOR_PORT values before creating config", () => {
    for (const value of ["abc", "99999", "-1", "3.5"]) {
      process.env.RIFTOR_PORT = value;
      expect(() => loadConfig({ dataDir: dir })).toThrow(
        `Invalid RIFTOR_PORT "${value}": expected an integer between 0 and 65535`,
      );
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  test("accepts a valid RIFTOR_PORT and ephemeral port 0", () => {
    process.env.RIFTOR_PORT = "5000";
    expect(loadConfig({ dataDir: dir }).port).toBe(5000);
    process.env.RIFTOR_PORT = "0";
    expect(loadConfig({ dataDir: dir }).port).toBe(0);
    delete process.env.RIFTOR_PORT;
    expect(loadConfig({ dataDir: dir, port: 0 }).port).toBe(0);
    expect(loadConfig({ dataDir: dir }).port).toBe(4777);
  });

  test("rejects invalid programmatic port overrides", () => {
    for (const port of [Number.NaN, 99999, -1, 3.5]) {
      expect(() => loadConfig({ dataDir: dir, port })).toThrow(/Invalid port/);
    }
  });
});
