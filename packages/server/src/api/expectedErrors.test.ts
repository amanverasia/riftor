import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { AgentSession, MachineCapabilities, Scope } from "@riftor/contracts";
import { ExpectedError } from "../expectedError.ts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { startAgentProcess } from "../runtime/agentProcess.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const MISSING_AGENT = "/riftor-test/missing/omp";
const CAPABILITIES: MachineCapabilities = {
  hostname: "fixture", os: "linux", isKali: false, providers: { omp: MISSING_AGENT }, tools: [], wordlists: [], caidoDetected: false,
};

describe("failures that belong to normal use", () => {
  const dir = tempDirectory("expected-errors");
  let srv: RiftorServerHandle;
  let ids: Record<"eng" | "ses" | "child" | "foreign" | "settled" | "node", string>;

  async function send(method: string, path: string, body?: Record<string, unknown>, token = srv.config.authToken) {
    const named = (text: string) => text.replace(/:(eng|ses|child|foreign|settled|node)\b/g, (_, key: keyof typeof ids) => ids[key]);
    const res = await fetch(srv.url + named(path), {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(body ? { body: named(JSON.stringify(body)) } : {}),
    });
    return { status: res.status, ...((await res.json()) as { error?: string }) };
  }

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
    srv.stores.updateMachineProbe("mch_local", "online", CAPABILITIES);
    const scope: Scope = { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" };
    const eng = srv.stores.createEngagement({ name: "Acme", scope });
    const other = srv.stores.createEngagement({ name: "Other", scope });
    const session = (input: { engagementId?: string; parentSessionId?: string } = {}): AgentSession => {
      const { id } = srv.stores.createSessionRecord({
        engagementId: eng.id, machineId: "mch_local", provider: "omp", role: "recon", title: "Recon", workdir: dir.path, ...input,
      });
      return srv.stores.updateSessionState(id, { status: "stopped" })!;
    };
    const ses = session();
    const settled = session();
    srv.stores.updateSessionState(settled.id, { status: "settled" });
    ids = {
      eng: eng.id,
      ses: ses.id,
      child: session({ parentSessionId: ses.id }).id,
      foreign: session({ engagementId: other.id }).id,
      settled: settled.id,
      node: srv.stores.upsertRemoteNodeMachine({ name: "kali", capabilities: CAPABILITIES }).id,
    };
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  const start = { engagementId: ":eng", machineId: "mch_local" };
  const FAILURES: Array<[what: string, status: number, error: string, method: string, path: string, body: Record<string, unknown> | undefined]> = [
    ["starting an agent that isn't installed", 502, MISSING_AGENT, "POST", "/api/sessions", start],
    ["resuming with an agent that isn't installed", 502, MISSING_AGENT, "POST", "/api/sessions/:ses/resume", undefined],
    ["scanning with an agent that isn't installed", 502, MISSING_AGENT, "POST", "/api/engagements/:eng/scans", { machineId: "mch_local" }],
    ["starting on a node that is offline", 503, 'Remote node "kali" is offline', "POST", "/api/sessions", { ...start, machineId: ":node" }],
    ["browsing on a node that is offline", 503, 'Remote node "kali" is offline', "POST", "/api/engagements/:eng/browser/contexts", { machineId: ":node" }],
    ["starting in an unknown engagement", 404, "Engagement not found: eng_none", "POST", "/api/sessions", { ...start, engagementId: "eng_none" }],
    ["starting on an unknown machine", 404, "Machine not found: mch_none", "POST", "/api/sessions", { ...start, machineId: "mch_none" }],
    ["prompting a stopped session", 409, "is not running", "POST", "/api/sessions/:ses/prompt", { message: "Hi" }],
    ["guiding a settled session", 409, "is settled", "POST", "/api/agent/sessions/:settled/prompt", { message: "Hi" }],
    ["switching the model of a stopped session", 409, "is not running", "POST", "/api/sessions/:ses/model", { provider: "p", modelId: "m" }],
    ["switching the thinking of a stopped session", 409, "is not running", "POST", "/api/sessions/:ses/thinking", { level: "high" }],
    ["moving a session below itself", 400, "cannot report to itself", "POST", "/api/sessions/:ses/reparent", { parentSessionId: ":ses" }],
    ["moving a session below its own child", 400, "reporting cycle", "POST", "/api/sessions/:ses/reparent", { parentSessionId: ":child" }],
    ["moving a session to another engagement", 400, "another engagement", "POST", "/api/sessions/:ses/reparent", { parentSessionId: ":foreign" }],
    ["moving a session below an unknown one", 404, "Parent session not found: ses_none", "POST", "/api/sessions/:ses/reparent", { parentSessionId: "ses_none" }],
    ["an id that can't be decoded", 400, "The address is not valid", "GET", "/api/sessions/%E0%A4%A/messages", undefined],
  ];

  test.each(FAILURES)("%s answers %d with the reason", async (_what, status, error, method, path, body) => {
    expect(await send(method, path, body)).toEqual({ status, error: expect.stringContaining(error) });
  });

  test("a session never runs on another machine than the chosen one", async () => {
    const before = srv.stores.listSessions().length;
    await send("POST", "/api/sessions", { ...start, machineId: "mch_none" });
    expect(srv.stores.listSessions()).toHaveLength(before);

    const machine = srv.stores.addMachine({ name: "old", kind: "ssh", sshTarget: "user@old.test" });
    const session = srv.stores.createSessionRecord({
      engagementId: ids.eng, machineId: machine.id, provider: "omp", role: "recon", title: "Old", workdir: "/tmp",
    });
    srv.stores.updateSessionState(session.id, { status: "stopped" });
    srv.stores.deleteMachine(machine.id);
    expect(await send("POST", `/api/sessions/${session.id}/resume`)).toEqual({ status: 404, error: `Machine not found: ${machine.id}` });
    expect(srv.stores.getSession(session.id)?.status).toBe("stopped");
  });

  test("a viewer doesn't see local paths in the reason", async () => {
    const { rawToken } = srv.stores.tokens.createAccessToken({ label: "viewer", role: "viewer" });
    const list = spyOn(srv.sessionManager.models, "list").mockRejectedValue(new ExpectedError("Missing: /home/alice/omp", 502));
    try {
      const models = "/api/machines/mch_local/models";
      expect(await send("GET", models)).toEqual({ status: 502, error: "Missing: /home/alice/omp" });
      const { status, error } = await send("GET", models, undefined, rawToken);
      expect(status).toBe(502);
      expect(error).toStartWith("Missing: [REDACTED_");
    } finally {
      list.mockRestore();
    }
  });

  test("a missing working directory isn't blamed on the agent", () => {
    const cwd = `${dir.path}/gone`;
    expect(() => startAgentProcess({ command: process.execPath, args: ["--version"], cwd })).toThrow(`Working directory not found: ${cwd}`);
  });
});
