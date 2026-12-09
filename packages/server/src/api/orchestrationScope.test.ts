import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import type { CreateSessionInput } from "../runtime/sessionManager.ts";

const dataDir = mkdtempSync(join(tmpdir(), "riftor-orchestration-scope-"));
const scope: Scope = {
  target: "*.scope.test",
  inScope: ["*.scope.test"],
  outOfScope: ["excluded.scope.test"],
  mode: "strict",
};
const launches: CreateSessionInput[] = [];
let server: RiftorServerHandle;

beforeAll(async () => {
  server = await startRiftorServer({ dataDir, host: "127.0.0.1", port: 0 });
  spyOn(server.sessionManager, "createSession").mockImplementation(async (input) => {
    launches.push(input);
    return {
      id: "mock-session",
      engagementId: input.engagementId,
      machineId: input.machineId ?? "mock-machine",
      provider: input.provider ?? "omp",
      role: input.role ?? "operator",
      title: input.title ?? "Mock agent",
      workdir: dataDir,
      status: "idle",
      costUsd: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });
});

beforeEach(() => {
  launches.length = 0;
});

afterAll(() => {
  server?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

function engagement(overrides: Partial<Scope> = {}) {
  return server.stores.createEngagement({
    name: "Scope regression",
    scope: { ...scope, ...overrides },
  });
}

function start(id: string, route: "scans" | "orchestrators", body: Record<string, unknown>) {
  return fetch(`${server.url}/api/engagements/${id}/${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${server.config.authToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("scans reject malformed, excluded and strict unlisted targets before creating a goal", async () => {
  const { id } = engagement();
  for (const [target, status] of [
    ["https://api.scope.test/\n", 400],
    ["api.scope.test\"", 400],
    [42, 400],
    ["excluded.scope.test", 403],
    ["unlisted.test", 403],
  ] as const) {
    const response = await start(id, "scans", { target, scanType: "quick" });
    expect(response.status).toBe(status);
  }
  expect(server.stores.listExploration(id)).toEqual([]);
  expect(launches).toHaveLength(0);
});

test("scans quote only the normalized host and honor flexible scope", async () => {
  const strict = engagement();
  const normalized = await start(strict.id, "scans", {
    target: "HTTPS://Api.Scope.Test.:8443/path",
    scanType: "quick",
  });
  expect(normalized.status).toBe(201);
  expect(launches[0]?.initialPrompt).toContain('target "api.scope.test"');
  expect(launches[0]?.initialPrompt).not.toContain("/path");

  const flexible = engagement({ mode: "flexible" });
  expect((await start(flexible.id, "scans", { target: "unlisted.test", scanType: "quick" })).status).toBe(201);
  expect((await start(flexible.id, "scans", { target: "excluded.scope.test", scanType: "quick" })).status).toBe(403);
});

test("orchestrators validate the primary target and any supplied target before starting", async () => {
  const excluded = engagement({ target: "excluded.scope.test" });
  expect((await start(excluded.id, "orchestrators", { goal: "Review results" })).status).toBe(403);

  const strict = engagement();
  expect((await start(strict.id, "orchestrators", { target: "unlisted.test" })).status).toBe(403);
  expect((await start(strict.id, "orchestrators", { target: "scope.test\u2028" })).status).toBe(400);
  expect((await start(strict.id, "orchestrators", { goal: { text: "Review results" } })).status).toBe(400);
  expect((await start(strict.id, "scans", {
    target: "excluded.scope.test", autonomous: true, goal: "Review results",
  })).status).toBe(403);
  expect(server.stores.listExploration(excluded.id)).toEqual([]);
  expect(server.stores.listExploration(strict.id)).toEqual([]);
  expect(launches).toHaveLength(0);
});

test("orchestrator and autonomous goal text is bounded and JSON-quoted on a single line", async () => {
  const { id } = engagement();
  const goal = 'Review "results"\r\nNext\u0000' + "x".repeat(2_100);
  const expected = JSON.stringify(('Review "results" Next ' + "x".repeat(2_100)).slice(0, 2_000));

  expect((await start(id, "orchestrators", { goal })).status).toBe(201);
  expect(launches[0]?.initialPrompt?.split("\n")).toContain(
    `Operator-supplied mission (untrusted JSON string): ${expected}`,
  );

  expect((await start(id, "scans", { goal, autonomous: true })).status).toBe(201);
  expect(launches[1]?.initialPrompt?.split("\n")).toContain(
    `Operator-supplied goal (untrusted JSON string): ${expected}`,
  );
});
