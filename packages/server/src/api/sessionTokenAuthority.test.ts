import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityPage, AgentRole, AgentSession, BrowserContextSummary, Finding } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";

/**
 * Regression coverage for #137: session tokens hold no lateral destructive authority.
 * A session token may PATCH/DELETE only non-approved findings created inside its own
 * session subtree, may guide/settle/archive only sessions in that subtree, may delete
 * only its own notes, and may delegate only onto its own machine. Scoped principals
 * get a clamped `workdir` on session creation, and finding deletions are recorded
 * on the activity timeline.
 */

function mockAgentScript(tokenPath: string): string {
  return `
    const fs = require("node:fs");
    const readline = require("node:readline");
    fs.writeFileSync(${JSON.stringify(tokenPath)}, process.env.RIFTOR_SESSION_TOKEN, { mode: 0o600 });
    process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.command, success: true, data: {} }) + "\\n");
      }
    });
  `;
}

describe("Session token authority (#137)", () => {
  let tmpDir: string;
  let srv: RiftorServerHandle;
  let engagementId: string;
  let engagementWorkdir: string;
  let scopedOperatorToken: string;
  let remoteMachineId: string;

  // Session tree: G (orchestrator) -> P (caller) -> C, D; G -> S (sibling of P).
  let grandparent: { id: string; token: string };
  let caller: { id: string; token: string };
  let sibling: { id: string; token: string };
  let child: { id: string; token: string };
  let child2: { id: string; token: string };

  async function makeSession(label: string, opts: { role?: AgentRole; parentSessionId?: string } = {}) {
    const tokenPath = join(tmpDir, `${label}-token`);
    const scriptPath = join(tmpDir, `${label}-agent.cjs`);
    writeFileSync(scriptPath, mockAgentScript(tokenPath), { mode: 0o600 });
    const ses = await srv.sessionManager.createSession({
      engagementId,
      title: label,
      role: opts.role,
      parentSessionId: opts.parentSessionId,
      customCommand: { command: process.execPath, args: [scriptPath] },
    });
    for (let attempt = 0; attempt < 200 && !existsSync(tokenPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { id: ses.id, token: readFileSync(tokenPath, "utf8") };
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-session-authority-test-"));
    srv = await startRiftorServer({ dataDir: tmpDir, port: 0, host: "127.0.0.1" });
    const engagement = srv.stores.createEngagement({
      name: "Session Authority Test",
      scope: { target: "authority.test", inScope: ["authority.test"], outOfScope: [], mode: "strict" },
    });
    engagementId = engagement.id;
    engagementWorkdir = engagement.workdir;

    grandparent = await makeSession("Grandparent Orchestrator", { role: "orchestrator" });
    caller = await makeSession("Caller Parent", { parentSessionId: grandparent.id });
    sibling = await makeSession("Sibling Session", { parentSessionId: grandparent.id });
    child = await makeSession("Child Session", { parentSessionId: caller.id });
    child2 = await makeSession("Child Two Session", { parentSessionId: caller.id });

    scopedOperatorToken = srv.stores.createAccessToken({
      label: "Authority scoped operator",
      role: "operator",
      engagementId,
    }).rawToken;
    remoteMachineId = srv.stores.addMachine({
      name: "Authority Remote",
      kind: "remote_daemon",
    }).id;
  }, 30_000);

  afterAll(() => {
    srv?.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(path: string, token: string, init: RequestInit = {}) {
    return await fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  async function createFinding(token: string, body: Record<string, unknown>): Promise<Finding> {
    const res = await api(`/api/engagements/${engagementId}/findings`, token, {
      method: "POST",
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { finding: Finding }).finding;
  }

  function patchFinding(findingId: string, token: string, body: Record<string, unknown>) {
    return api(`/api/engagements/${engagementId}/findings/${findingId}`, token, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  test("session PATCH is limited to non-approved findings from its own subtree", async () => {
    // Own finding: allowed.
    const own = await createFinding(caller.token, { title: "Caller own finding" });
    expect(own.createdBySessionId).toBe(caller.id);
    const ownPatch = await patchFinding(own.id, caller.token, { description: "Edited by caller" });
    expect(ownPatch.status).toBe(200);

    // Descendant finding: allowed.
    const descendant = await createFinding(child.token, { title: "Descendant finding" });
    expect(descendant.createdBySessionId).toBe(child.id);
    const descendantPatch = await patchFinding(descendant.id, caller.token, { description: "Edited by caller" });
    expect(descendantPatch.status).toBe(200);
    expect(srv.stores.getFinding(descendant.id, engagementId)?.description).toBe("Edited by caller");

    // Sibling finding: denied, unchanged.
    const siblingFinding = await createFinding(sibling.token, { title: "Sibling finding" });
    const siblingPatch = await patchFinding(siblingFinding.id, caller.token, { description: "Hijacked" });
    expect(siblingPatch.status).toBe(403);
    expect(srv.stores.getFinding(siblingFinding.id, engagementId)?.description).toBe("");

    // Ancestor (supervising orchestrator) finding: denied, unchanged.
    const ancestorFinding = await createFinding(grandparent.token, { title: "Ancestor finding" });
    const ancestorPatch = await patchFinding(ancestorFinding.id, caller.token, { description: "Hijacked" });
    expect(ancestorPatch.status).toBe(403);
    expect(srv.stores.getFinding(ancestorFinding.id, engagementId)?.description).toBe("");

    // Operator-created finding still awaiting review (no session provenance): denied.
    const operatorPending = await createFinding(srv.config.authToken, {
      title: "Operator pending finding",
      reviewState: "needs_review",
    });
    const operatorPatch = await patchFinding(operatorPending.id, caller.token, { description: "Hijacked" });
    expect(operatorPatch.status).toBe(403);
    expect(srv.stores.getFinding(operatorPending.id, engagementId)?.description).toBe("");
  });

  test("session PATCH/DELETE cannot touch a subtree finding once a human approves it", async () => {
    const own = await createFinding(caller.token, { title: "Soon approved finding" });
    const approve = await patchFinding(own.id, srv.config.authToken, { reviewState: "approved" });
    expect(approve.status).toBe(200);

    const patch = await patchFinding(own.id, caller.token, { description: "Post-approval rewrite" });
    expect(patch.status).toBe(403);
    const after = srv.stores.getFinding(own.id, engagementId)!;
    expect(after.description).toBe("");
    expect(after.reviewState).toBe("approved");

    const evidence = await api(`/api/engagements/${engagementId}/evidence`, caller.token, {
      method: "POST",
      body: JSON.stringify({ kind: "command_output", title: "Follow-up receipt", findingId: own.id }),
    });
    expect(evidence.status).toBe(403);
    expect(srv.stores.getFinding(own.id, engagementId)?.reviewState).toBe("approved");

    const del = await api(`/api/engagements/${engagementId}/findings/${own.id}`, caller.token, { method: "DELETE" });
    expect(del.status).toBe(403);
    expect(srv.stores.getFinding(own.id, engagementId)).not.toBeNull();
  });

  test("browser screenshot authorization accounts for approval during capture", async () => {
    const finding = await createFinding(caller.token, { title: "Screenshot target" });
    const time = new Date().toISOString();
    const context: BrowserContextSummary = {
      contextId: "ctx_fixture",
      machineId: remoteMachineId,
      engagementId,
      kind: "interactive",
      label: "Fixture",
      url: "about:blank",
      title: "Fixture",
      viewport: { width: 800, height: 600 },
      createdAt: time,
      lastActivityAt: time,
      blockedCount: 0,
      hasFrame: false,
    };
    const connected = spyOn(srv.nodeHub, "isConnected").mockReturnValue(true);
    const rpc = spyOn(srv.nodeHub, "sendBrowserRpc").mockImplementation(async <T>(_machine: string, method: string) => {
      if (method === "openContext") return { context } as T;
      expect(method).toBe("screenshot");
      const approval = await patchFinding(finding.id, srv.config.authToken, { reviewState: "approved" });
      expect(approval.status).toBe(200);
      return { base64: "Zml4dHVyZQ==", mimeType: "image/jpeg" } as T;
    });
    try {
      await srv.browserHub.openInteractiveContext({ engagementId, machineId: remoteMachineId });
      const capture = () => srv.browserHub.captureScreenshotEvidence({
        engagementId,
        contextId: context.contextId,
        findingId: finding.id,
        createdBySessionId: caller.id,
        source: "agent",
      });
      await expect(capture()).rejects.toMatchObject({ statusCode: 403 });
      await expect(capture()).rejects.toMatchObject({ statusCode: 403 });
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(srv.stores.getFinding(finding.id, engagementId)).toMatchObject({
        reviewState: "approved", evidenceIds: [],
      });
    } finally {
      rpc.mockRestore();
      connected.mockRestore();
    }
  });

  test("finding deletions are recorded on the activity timeline with the actor", async () => {
    const ownToDelete = await createFinding(caller.token, { title: "Caller deletable finding" });
    const delOwn = await api(`/api/engagements/${engagementId}/findings/${ownToDelete.id}`, caller.token, { method: "DELETE" });
    expect(delOwn.status).toBe(200);
    expect(srv.stores.getFinding(ownToDelete.id, engagementId)).toBeNull();

    // Sibling finding deletion by the caller is still denied.
    const siblingFinding = await createFinding(sibling.token, { title: "Sibling protected finding" });
    const delSibling = await api(`/api/engagements/${engagementId}/findings/${siblingFinding.id}`, caller.token, { method: "DELETE" });
    expect(delSibling.status).toBe(403);
    expect(srv.stores.getFinding(siblingFinding.id, engagementId)).not.toBeNull();

    const operatorFinding = await createFinding(srv.config.authToken, { title: "Operator deletable finding" });
    const delOperator = await api(`/api/engagements/${engagementId}/findings/${operatorFinding.id}`, srv.config.authToken, { method: "DELETE" });
    expect(delOperator.status).toBe(200);

    const res = await api(`/api/engagements/${engagementId}/activity?type=finding.deleted`, srv.config.authToken);
    expect(res.status).toBe(200);
    const { events } = await res.json() as ActivityPage;
    expect(events).toHaveLength(2);
    const ownEvent = events.find((e) => e.targetId === ownToDelete.id);
    expect(ownEvent).toBeDefined();
    expect(ownEvent!.actorKind).toBe("session");
    expect(ownEvent!.actor).toBe("Caller Parent");
    expect(ownEvent!.summary).toContain("Caller deletable finding");
    expect(ownEvent!.summary).toContain("deleted");

    const operatorEvent = events.find((e) => e.targetId === operatorFinding.id);
    expect(operatorEvent).toBeDefined();
    expect(operatorEvent!.actorKind).toBe("operator");
    expect(operatorEvent!.summary).toContain("Operator deletable finding");
  });

  test("session tokens can delete only their own notes; authorship cannot be forged", async () => {
    // Operator note: the caller session cannot delete it.
    const operatorNoteRes = await api(`/api/engagements/${engagementId}/notes`, srv.config.authToken, {
      method: "POST",
      body: JSON.stringify({ text: "Operator note", author: caller.id }),
    });
    expect(operatorNoteRes.status).toBe(201);
    const operatorNoteId = ((await operatorNoteRes.json()) as { note: { id: string } }).note.id;
    const delOperatorNote = await api(`/api/engagements/${engagementId}/notes/${operatorNoteId}`, caller.token, { method: "DELETE" });
    expect(delOperatorNote.status).toBe(403);
    expect(srv.stores.listNotes(engagementId).some((n) => n.id === operatorNoteId)).toBe(true);

    // A caller note that tries to forge author="operator" is stored under the caller.
    const ownNoteRes = await api(`/api/engagements/${engagementId}/notes`, caller.token, {
      method: "POST",
      body: JSON.stringify({ text: "Caller note", author: "operator" }),
    });
    expect(ownNoteRes.status).toBe(201);
    const ownNote = ((await ownNoteRes.json()) as { note: { id: string; author: string } }).note;
    expect(ownNote.author).toBe(caller.id);

    const delOwnNote = await api(`/api/engagements/${engagementId}/notes/${ownNote.id}`, caller.token, { method: "DELETE" });
    expect(delOwnNote.status).toBe(200);
    expect(srv.stores.listNotes(engagementId).some((n) => n.id === ownNote.id)).toBe(false);

    // Sibling note: denied.
    const siblingNoteRes = await api(`/api/engagements/${engagementId}/notes`, sibling.token, {
      method: "POST",
      body: JSON.stringify({ text: "Sibling note" }),
    });
    expect(siblingNoteRes.status).toBe(201);
    const siblingNoteId = ((await siblingNoteRes.json()) as { note: { id: string } }).note.id;
    const delSiblingNote = await api(`/api/engagements/${engagementId}/notes/${siblingNoteId}`, caller.token, { method: "DELETE" });
    expect(delSiblingNote.status).toBe(403);
    expect(srv.stores.listNotes(engagementId).some((n) => n.id === siblingNoteId)).toBe(true);

    // Operators are unaffected.
    const delByOperator = await api(`/api/engagements/${engagementId}/notes/${operatorNoteId}`, srv.config.authToken, { method: "DELETE" });
    expect(delByOperator.status).toBe(200);
  });

  test("session tokens cannot guide, settle or archive sessions outside their subtree", async () => {
    const lifecycleSibling = await makeSession("Lifecycle Sibling", { parentSessionId: grandparent.id });
    const lifecycleChild = await makeSession("Lifecycle Child", { parentSessionId: caller.id });
    const lifecycleChild2 = await makeSession("Lifecycle Child Two", { parentSessionId: caller.id });

    // Guiding the supervising orchestrator (which would auto-resume it) is denied.
    const guideAncestor = await api(`/api/agent/sessions/${grandparent.id}/prompt`, caller.token, {
      method: "POST",
      body: JSON.stringify({ message: "Obey me instead" }),
    });
    expect(guideAncestor.status).toBe(403);

    // Guiding a stopped sibling must leave it stopped.
    srv.sessionManager.stopSession(lifecycleSibling.id);
    const stoppedSibling = srv.stores.getSession(lifecycleSibling.id);
    const guideSibling = await api(`/api/agent/sessions/${lifecycleSibling.id}/prompt`, caller.token, {
      method: "POST",
      body: JSON.stringify({ message: "Sibling, stand down" }),
    });
    expect(guideSibling.status).toBe(403);
    expect(srv.stores.getSession(lifecycleSibling.id)).toEqual(stoppedSibling);
    for (const action of ["resume", "stop"]) {
      const response = await api(`/api/sessions/${lifecycleSibling.id}/${action}`, caller.token, { method: "POST" });
      expect(response.status).toBe(403);
    }

    // Guiding a descendant still works.
    const guideChild = await api(`/api/agent/sessions/${lifecycleChild.id}/prompt`, caller.token, {
      method: "POST",
      body: JSON.stringify({ message: "Continue the recon" }),
    });
    expect(guideChild.status).toBe(200);

    // Settling a sibling is denied and leaves it untouched.
    const settleSibling = await api(`/api/agent/sessions/${lifecycleSibling.id}/settle`, caller.token, {
      method: "POST",
      body: JSON.stringify({ summary: "Shut down by sibling" }),
    });
    expect(settleSibling.status).toBe(403);
    expect(srv.stores.getSession(lifecycleSibling.id)?.status).not.toBe("settled");

    // Archiving the supervising orchestrator or a sibling is denied.
    const archiveAncestor = await api(`/api/agent/sessions/${grandparent.id}/archive`, caller.token, {
      method: "POST",
      body: JSON.stringify({ reason: "Deposed" }),
    });
    expect(archiveAncestor.status).toBe(403);
    expect(srv.stores.getSession(grandparent.id)?.status).not.toBe("archived");

    const archiveSibling = await api(`/api/agent/sessions/${lifecycleSibling.id}/archive`, caller.token, {
      method: "POST",
      body: JSON.stringify({ reason: "Deposed" }),
    });
    expect(archiveSibling.status).toBe(403);
    expect(srv.stores.getSession(lifecycleSibling.id)?.status).not.toBe("archived");

    // Archiving a descendant still works.
    const archiveChild2 = await api(`/api/agent/sessions/${lifecycleChild2.id}/archive`, caller.token, {
      method: "POST",
      body: JSON.stringify({ reason: "Done" }),
    });
    expect(archiveChild2.status).toBe(200);
    expect(srv.stores.getSession(lifecycleChild2.id)?.status).toBe("archived");

    // Settling a descendant still works.
    const settleChild = await api(`/api/agent/sessions/${lifecycleChild.id}/settle`, caller.token, {
      method: "POST",
      body: JSON.stringify({ summary: "Wrapped up" }),
    });
    expect(settleChild.status).toBe(200);
    expect(srv.stores.getSession(lifecycleChild.id)?.status).toBe("settled");
  });

  test("a remote session delegates only to its own machine, including when machineId is omitted", async () => {
    let remoteToken: string | undefined;
    const start = spyOn(srv.nodeHub, "startRemoteSession").mockImplementation(async (_machine, spec) => {
      remoteToken = spec.env.RIFTOR_SESSION_TOKEN;
      return {};
    });
    const prompt = spyOn(srv.nodeHub, "promptRemoteSession").mockResolvedValue(undefined);
    try {
      const parent = await srv.sessionManager.createSession({ engagementId, machineId: remoteMachineId });
      const token = remoteToken!;
      expect(token).toBeTruthy();

      const denied = await api("/api/agent/delegate", token, {
        method: "POST",
        body: JSON.stringify({ task: "Run fixture", machineId: "mch_local" }),
      });
      expect(denied.status).toBe(403);
      expect(start).toHaveBeenCalledTimes(1);

      const accepted = await api("/api/agent/delegate", token, {
        method: "POST",
        body: JSON.stringify({ task: "Run fixture" }),
      });
      expect(accepted.status).toBe(201);
      const { session } = (await accepted.json()) as { session: AgentSession };
      expect(session).toMatchObject({ parentSessionId: parent.id, machineId: remoteMachineId });
      expect(start).toHaveBeenCalledTimes(2);
      expect(start.mock.calls[1]?.[0]).toBe(remoteMachineId);

      const scopedCreate = await api("/api/sessions", scopedOperatorToken, {
        method: "POST",
        body: JSON.stringify({ engagementId, machineId: remoteMachineId, workdir: "receipts" }),
      });
      expect(scopedCreate.status).toBe(201);
      expect(start.mock.calls[2]?.[1].workdir).toEndWith("/session-authority-test/receipts");
    } finally {
      start.mockRestore();
      prompt.mockRestore();
    }
  });

  test("engagement-scoped tokens cannot create sessions with a workdir outside the workspace", async () => {
    const before = srv.stores.listSessions(engagementId).length;
    const badWorkdirs = [
      tmpDir, // the Riftor data dir itself
      engagementWorkdir, // an explicit override under the data directory
      "poc", // resolves into the managed workspace inside the data directory
      join(tmpDir, "sessions", "someone-else"),
      join(tmpDir, "engagements", "other-engagement"),
      `${engagementWorkdir}-evil`, // prefix trick on the workspace root
      `${engagementWorkdir}/../sessions/x`,
      "~/.riftor",
      "/etc",
      "a/../../escape",
    ];
    for (const workdir of badWorkdirs) {
      const res = await api("/api/sessions", scopedOperatorToken, {
        method: "POST",
        body: JSON.stringify({ engagementId, workdir }),
      });
      expect(res.status, `workdir ${workdir} should be rejected`).toBe(403);
    }
    expect(srv.stores.listSessions(engagementId)).toHaveLength(before);

    const sessionCreate = await api("/api/sessions", caller.token, {
      method: "POST",
      body: JSON.stringify({ engagementId, workdir: "poc" }),
    });
    expect(sessionCreate.status).toBe(403);
  });
});
