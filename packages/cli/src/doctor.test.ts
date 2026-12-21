import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, RiftorStores } from "@riftor/server";
import {
  formatDoctorCheck,
  formatDoctorReport,
  inspectConfigFile,
  inspectDatabase,
  inspectPort,
  inspectWebDist,
  resolveDoctorTarget,
  summarizeDoctor,
  type DoctorCheck,
} from "./doctor.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "riftor-cli-doctor-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function check(level: DoctorCheck["level"], hint?: string): DoctorCheck {
  return { id: "config", title: "config", level, detail: "detail text", ...(hint ? { hint } : {}) };
}

describe("formatDoctorCheck", () => {
  test("labels each level in plain language", () => {
    expect(formatDoctorCheck(check("pass"))).toBe("[PASS] config     detail text");
    expect(formatDoctorCheck(check("warn"))).toContain("[WARN]");
    expect(formatDoctorCheck(check("fail"))).toContain("[FAIL]");
  });

  test("renders hints on a second line", () => {
    const rendered = formatDoctorCheck(check("fail", "do the thing"));
    expect(rendered).toContain("\n");
    expect(rendered).toContain("hint: do the thing");
  });
});

describe("summarizeDoctor", () => {
  test("counts levels and only fails the run on fail", () => {
    expect(summarizeDoctor([check("pass"), check("warn")])).toEqual({ pass: 1, warn: 1, fail: 0, ok: true });
    expect(summarizeDoctor([check("pass"), check("fail")])).toEqual({ pass: 1, warn: 0, fail: 1, ok: false });
  });

  test("report ends with the summary line", () => {
    const report = formatDoctorReport([check("pass"), check("warn"), check("fail")]);
    expect(report.trimEnd().endsWith("1 passed, 1 warning(s), 1 failed")).toBe(true);
  });
});

describe("inspectConfigFile", () => {
  test("warns when no config exists yet", () => {
    expect(inspectConfigFile(dir).level).toBe("warn");
  });

  test("passes for a valid private config", () => {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ authToken: "abc" }), { mode: 0o600 });
    chmodSync(path, 0o600);
    const result = inspectConfigFile(dir);
    expect(result.level).toBe("pass");
    expect(result.detail).toContain("0600");
  });

  test("warns when the config is group/world readable", () => {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ authToken: "abc" }));
    chmodSync(path, 0o644);
    const result = inspectConfigFile(dir);
    expect(result.level).toBe("warn");
    expect(result.hint).toContain("chmod 600");
  });

  test("fails on invalid JSON", () => {
    writeFileSync(join(dir, "config.json"), "{broken");
    expect(inspectConfigFile(dir).level).toBe("fail");
  });

  test("fails when authToken is missing", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ port: 4777 }));
    expect(inspectConfigFile(dir).level).toBe("fail");
  });
});

describe("inspectWebDist", () => {
  test("fails when index.html is missing and passes when present", () => {
    expect(inspectWebDist(join(dir, "web-dist")).level).toBe("fail");
    const webDist = join(dir, "web-dist");
    mkdirSync(webDist, { recursive: true });
    writeFileSync(join(webDist, "index.html"), "<html></html>");
    expect(inspectWebDist(webDist).level).toBe("pass");
  });
});

describe("inspectDatabase", () => {
  test("warns when the database does not exist yet", () => {
    const checks = inspectDatabase(join(dir, "riftor.db"), dir);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.level).toBe("warn");
  });

  test("passes integrity and evidence checks for a fresh migrated database", () => {
    const dbPath = join(dir, "riftor.db");
    const db = openDatabase(dbPath);
    db.close();
    const checks = inspectDatabase(dbPath, dir);
    expect(checks.map((c) => c.level)).toEqual(["pass", "pass"]);
    expect(checks[1]!.detail).toContain("no engagements");
  });

  test("fails when an evidence chain is tampered with", () => {
    const dbPath = join(dir, "riftor.db");
    const db = openDatabase(dbPath);
    const stores = new RiftorStores(db, dir);
    const engagement = stores.createEngagement({
      name: "Chain Test",
      scope: { target: "example.test", inScope: [], outOfScope: [], mode: "strict" },
    });
    stores.addEvidence(engagement.id, { kind: "command_output", title: "proof", content: "hello" });
    db.query("UPDATE evidence SET sha256 = 'tampered' WHERE engagement_id = ?").run(engagement.id);
    db.close();

    const checks = inspectDatabase(dbPath, dir);
    const evidence = checks.find((c) => c.id === "evidence");
    expect(evidence?.level).toBe("fail");
    expect(evidence?.detail).toContain("broken evidence chain");
  });
});

test("inspectPort tells a healthy control plane, a broken one and another program apart", async () => {
  const answer = async (response: () => Response) => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: response });
    try {
      return await inspectPort("127.0.0.1", server.port!);
    } finally {
      server.stop(true);
    }
  };
  expect(await answer(() => Response.json({ ok: true, service: "riftor", version: "9.9.9" }))).toMatchObject({
    level: "pass", detail: expect.stringContaining("already served by Riftor 9.9.9"),
  });
  expect(await answer(() => Response.json({ ok: false, service: "riftor" }, { status: 503 }))).toMatchObject({
    level: "fail", detail: expect.stringContaining("can't read its database"),
  });
  expect(await answer(() => new Response("busy", { status: 503 }))).toMatchObject({
    level: "warn", detail: expect.stringContaining("in use by another process"),
  });
});

describe("resolveDoctorTarget", () => {
  test("honours RIFTOR_PORT and RIFTOR_DB_PATH from the environment", () => {
    const target = resolveDoctorTarget(
      {},
      { RIFTOR_PORT: "5000", RIFTOR_DB_PATH: join(dir, "custom.db"), RIFTOR_DATA_DIR: dir },
      dir,
    );
    expect(target).toMatchObject({ dataDir: dir, host: "127.0.0.1", port: 5000, dbPath: join(dir, "custom.db") });
  });

  test("flags and --url beat the environment; defaults fill the rest", () => {
    expect(resolveDoctorTarget({ port: "6000" }, { RIFTOR_PORT: "5000" }, dir).port).toBe(6000);
    expect(resolveDoctorTarget({ url: "http://example.test:7000" }, { RIFTOR_PORT: "5000" }, dir)).toMatchObject({
      host: "example.test",
      port: 7000,
    });
    expect(resolveDoctorTarget({}, {}, dir)).toMatchObject({
      dataDir: join(dir, ".riftor"),
      host: "127.0.0.1",
      port: 4777,
      dbPath: join(dir, ".riftor", "riftor.db"),
    });
  });

  test("rejects an invalid RIFTOR_PORT", () => {
    expect(() => resolveDoctorTarget({}, { RIFTOR_PORT: "abc" }, dir)).toThrow(/Invalid RIFTOR_PORT "abc"/);
  });
});
