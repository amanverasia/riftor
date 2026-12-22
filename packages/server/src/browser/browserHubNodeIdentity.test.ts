import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { BrowserContextSummary } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

/**
 * Regression coverage for #329: context summaries returned by a remote node are
 * untrusted. Identity (engagement/session/kind/machine) is pinned from the
 * request, contextId must pass an allowlist, collisions with a context owned
 * by another engagement are rejected, and screenshot filenames are
 * server-generated inside the evidence directory.
 */

describe("BrowserHub node-returned context identity (#329)", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagementA: string;
  let engagementB: string;
  let remoteMachineId: string;
  let rpcQueue: Array<(method: string) => unknown>;
  let connected: ReturnType<typeof spyOn>;
  let rpc: ReturnType<typeof spyOn>;

  function summary(overrides: Partial<BrowserContextSummary>): BrowserContextSummary {
    const time = new Date().toISOString();
    return {
      contextId: "bctx_fixture1",
      machineId: remoteMachineId,
      engagementId: engagementA,
      kind: "interactive",
      label: "Fixture",
      url: "about:blank",
      title: "Fixture",
      viewport: { width: 800, height: 600 },
      createdAt: time,
      lastActivityAt: time,
      blockedCount: 0,
      hasFrame: false,
      ...overrides,
    };
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-browserhub-identity-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    engagementA = srv.stores.createEngagement({
      name: "Identity A",
      scope: { target: "a.test", inScope: ["a.test"], outOfScope: [], mode: "strict" },
    }).id;
    engagementB = srv.stores.createEngagement({
      name: "Identity B",
      scope: { target: "b.test", inScope: ["b.test"], outOfScope: [], mode: "strict" },
    }).id;
    remoteMachineId = srv.stores.addMachine({ name: "Identity Remote", kind: "remote_daemon" }).id;
    rpcQueue = [];
    connected = spyOn(srv.nodeHub, "isConnected").mockReturnValue(true);
    rpc = spyOn(srv.nodeHub, "sendBrowserRpc").mockImplementation(async <T>(_machine: string, method: string) => {
      const next = rpcQueue.shift();
      if (!next) throw new Error(`unexpected browser RPC: ${method}`);
      return next(method) as T;
    });
  }, 30_000);

  afterAll(() => {
    rpc?.mockRestore();
    connected?.mockRestore();
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("spoofed engagement/session/kind from the node are pinned to the request", async () => {
    rpcQueue.push(() => ({
      context: summary({
        contextId: "bctx_spoof1",
        engagementId: engagementB,
        kind: "session",
        sessionId: "ses_attacker_claimed",
        machineId: "mch_elsewhere",
        profileName: "victim-profile",
      }),
    }));
    const ctx = await srv.browserHub.openInteractiveContext({
      engagementId: engagementA,
      machineId: remoteMachineId,
    });
    expect(ctx.engagementId).toBe(engagementA);
    expect(ctx.kind).toBe("interactive");
    expect(ctx.sessionId).toBeUndefined();
    expect(ctx.machineId).toBe(remoteMachineId);
    expect(ctx.profileName).toBeUndefined();
    expect(srv.browserHub.listContexts(engagementB)).toEqual([]);
    expect(srv.browserHub.listContexts(engagementA).map((c) => c.contextId)).toContain("bctx_spoof1");
  });

  test("a traversal contextId is refused and nothing is stored", async () => {
    rpcQueue.push(() => ({ context: summary({ contextId: "../../evil" }) }));
    await expect(
      srv.browserHub.openInteractiveContext({ engagementId: engagementA, machineId: remoteMachineId }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(srv.browserHub.listContexts(engagementA).map((c) => c.contextId)).not.toContain("../../evil");
  });

  test("a contextId owned by another engagement cannot be claimed", async () => {
    rpcQueue.push(() => ({ context: summary({ contextId: "bctx_spoof1", engagementId: engagementB }) }));
    await expect(
      srv.browserHub.openInteractiveContext({ engagementId: engagementB, machineId: remoteMachineId }),
    ).rejects.toMatchObject({ statusCode: 502 });
    // The original owner's context is intact and still only visible to A.
    expect(srv.browserHub.listContexts(engagementB)).toEqual([]);
    expect(srv.browserHub.listContexts(engagementA).map((c) => c.contextId)).toContain("bctx_spoof1");
  });

  test("an update answering for a different context is refused, stored context unchanged", async () => {
    rpcQueue.push(() => ({
      context: summary({ contextId: "bctx_other99", engagementId: engagementB, url: "https://b.test/" }),
    }));
    await expect(
      srv.browserHub.dispatchInput(engagementA, "bctx_spoof1", { type: "reload" }),
    ).rejects.toMatchObject({ statusCode: 502 });
    const stored = srv.browserHub.listContexts(engagementA).find((c) => c.contextId === "bctx_spoof1");
    expect(stored?.engagementId).toBe(engagementA);
    expect(stored?.url).toBe("about:blank");
  });

  test("screenshot filename is server-generated and contained in the evidence dir", async () => {
    rpcQueue.push(() => ({ base64: "Zml4dHVyZQ==", mimeType: "image/jpeg", width: 1, height: 1, url: "about:blank", title: "Fixture" }));
    const evidence = await srv.browserHub.captureScreenshotEvidence({
      engagementId: engagementA,
      contextId: "bctx_spoof1",
      source: "manual",
    });
    expect(evidence.filename).not.toContain("bctx_spoof1");
    expect(evidence.filename).toMatch(/^browser-\d+-[0-9a-f-]{36}\.jpg$/);
    const evidenceDir = resolve(join(tmpDir, "evidence", engagementA));
    expect(evidence.filePath).toBeDefined();
    const fullPath = resolve(join(tmpDir, evidence.filePath!));
    expect(fullPath.startsWith(evidenceDir + sep)).toBe(true);
    expect(existsSync(fullPath)).toBe(true);
  });
});
