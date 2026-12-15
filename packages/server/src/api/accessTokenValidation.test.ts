import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

describe("Access token input validation", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-token-validation-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
  });

  afterAll(() => {
    srv.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function post(body: Record<string, unknown>) {
    return await fetch(`${srv.url}/api/access/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.config.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("rejects an unknown role instead of minting an operator token", async () => {
    const res = await post({ label: "typo", role: "viewr" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("role");
  });

  test("rejects a non-positive or non-numeric expiry", async () => {
    for (const expiresInHours of [-1, 0, "abc", null]) {
      const res = await post({ label: "bad-expiry", expiresInHours });
      expect(res.status).toBe(400);
    }
  });

  test("still accepts a valid role and expiry", async () => {
    const res = await post({ label: "valid viewer", role: "viewer", expiresInHours: 1 });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { record: { role: string; expiresAt: string | null } };
    expect(created.record.role).toBe("viewer");
    expect(created.record.expiresAt).not.toBeNull();
  });

  test("still allows an omitted expiry", async () => {
    const res = await post({ label: "no expiry" });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { record: { role: string; expiresAt: string | null } };
    expect(created.record.role).toBe("operator");
    expect(created.record.expiresAt).toBeUndefined();
  });

  test("stores reject invalid expiry values directly", () => {
    expect(() => srv.stores.tokens.createAccessToken({ label: "neg", role: "viewer", expiresInHours: -1 })).toThrow();
    expect(() => srv.stores.tokens.createAccessToken({ label: "nan", role: "viewer", expiresInHours: Number.NaN })).toThrow();
    expect(() => srv.stores.tokens.createNodeToken({ label: "neg-node", expiresInHours: -5 })).toThrow();
    expect(() => srv.stores.tokens.createNodeToken({ label: "nan-node", expiresInHours: Number.NaN })).toThrow();
    expect(srv.stores.tokens.createNodeToken({ label: "ok-node" }).record.expiresAt).toBeUndefined();
  });
});
