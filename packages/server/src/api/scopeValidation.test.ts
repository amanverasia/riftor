import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

describe("Scope CIDR validation on engagement create/update", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let token: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-scope-validation-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    token = srv.stores.tokens.createAccessToken({ label: "op", role: "operator" }).rawToken;
  });

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const call = (method: string, path: string, body: unknown) =>
    fetch(`${srv.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  test("POST /api/engagements rejects an invalid CIDR entry with 400 and a clear message", async () => {
    const res = await call("POST", "/api/engagements", {
      name: "Bad CIDR",
      scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: ["10.10.99.0/33"] },
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("10.10.99.0/33");
  });

  test("a trailing comma is tolerated; scope updates are validated too", async () => {
    const ok = await call("POST", "/api/engagements", {
      name: "Tolerant",
      scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: ["10.10.99.0/24,"] },
    });
    expect(ok.status).toBe(201);
    const { engagement } = (await ok.json()) as { engagement: { id: string } };

    const bad = await call("PUT", `/api/engagements/${engagement.id}/scope`, { inScope: ["10.0.0.0/"] });
    expect(bad.status).toBe(400);
    const patchBad = await call("PATCH", `/api/engagements/${engagement.id}`, {
      scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: ["1.2.3.4/99"], mode: "strict" },
    });
    expect(patchBad.status).toBe(400);
    const good = await call("PUT", `/api/engagements/${engagement.id}/scope`, { inScope: ["10.0.0.0/8"] });
    expect(good.status).toBe(200);
  });
});
