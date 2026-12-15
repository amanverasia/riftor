import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RiftorApiClient } from "./apiClient.ts";

interface Call {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

let server: ReturnType<typeof Bun.serve>;
let calls: Call[];
let answer: () => Response;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      calls.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        authorization: req.headers.get("Authorization"),
        body: text ? JSON.parse(text) : undefined,
      });
      return answer();
    },
  });
});

beforeEach(() => {
  calls = [];
  answer = () => Response.json({ ok: true });
});

afterAll(() => server.stop(true));

/** IDs with characters that would change the path if they weren't encoded. */
function client(overrides: object = {}) {
  return new RiftorApiClient({
    apiUrl: `http://127.0.0.1:${server.port}//`, sessionToken: "rst_fixture", engagementId: "eng/1", sessionId: "ses_me", ...overrides,
  });
}

const ENG = "/api/engagements/eng%2F1";

describe("requests", () => {
  test.each([
    ["getSnapshot", (c) => c.getSnapshot(), ["GET", `${ENG}/snapshot`]],
    ["bulkAddAssets", (c) => c.bulkAddAssets([{ kind: "ip", value: "10.0.0.1" }]), ["POST", `${ENG}/assets/bulk`, { items: [{ kind: "ip", value: "10.0.0.1" }], sessionId: "ses_me" }]],
    ["listAssets", (c) => c.listAssets(), ["GET", `${ENG}/assets`]],
    ["updateAssetCoverage", (c) => c.updateAssetCoverage("ast?1", "tested"), ["PATCH", `${ENG}/assets/ast%3F1`, { coverageStatus: "tested" }]],
    ["addFinding", (c) => c.addFinding({ title: "IDOR", severity: "high" }), ["POST", `${ENG}/findings`, { title: "IDOR", severity: "high", createdBySessionId: "ses_me" }]],
    ["listFindings", (c) => c.listFindings(), ["GET", `${ENG}/findings`]],
    ["updateFinding", (c) => c.updateFinding("fnd/1", { status: "fixed" }), ["PATCH", `${ENG}/findings/fnd%2F1`, { status: "fixed" }]],
    ["deleteFinding", (c) => c.deleteFinding("fnd/1"), ["DELETE", `${ENG}/findings/fnd%2F1`]],
    ["addEvidence", (c) => c.addEvidence({ kind: "command_output", title: "nmap" }), ["POST", `${ENG}/evidence`, { kind: "command_output", title: "nmap" }]],
    ["listEvidence", (c) => c.listEvidence(), ["GET", `${ENG}/evidence`]],
    ["listEvidence of a finding", (c) => c.listEvidence("fnd&1"), ["GET", `${ENG}/evidence?findingId=fnd%261`]],
    ["listMethodology", (c) => c.listMethodology(), ["GET", `${ENG}/methodology`]],
    ["updateMethodology", (c) => c.updateMethodology("CSRF", true, "done"), ["POST", `${ENG}/methodology/toggle`, { item: "CSRF", checked: true, notes: "done" }]],
    ["addNote", (c) => c.addNote("Remember this"), ["POST", `${ENG}/notes`, { text: "Remember this", author: "ses_me" }]],
    ["listNotes", (c) => c.listNotes(), ["GET", `${ENG}/notes`]],
    ["deleteNote", (c) => c.deleteNote("note#1"), ["DELETE", `${ENG}/notes/note%231`]],
    ["addExplorationNode", (c) => c.addExplorationNode({ kind: "fact", title: "Uses nginx" }), ["POST", `${ENG}/exploration`, { kind: "fact", title: "Uses nginx", assignedSessionId: "ses_me" }]],
    ["updateExplorationNode", (c) => c.updateExplorationNode("exp 1", { status: "proven" }), ["PATCH", `${ENG}/exploration/exp%201`, { status: "proven" }]],
    ["listExploration", (c) => c.listExploration(), ["GET", `${ENG}/exploration`]],
    ["exportReport", (c) => c.exportReport("sarif"), ["GET", `${ENG}/report?format=sarif`]],
    ["burpStatus", (c) => c.burpStatus(), ["GET", "/api/agent/burp/status"]],
    ["burpTools", (c) => c.burpTools(), ["GET", "/api/agent/burp/tools"]],
    ["burpCall", (c) => c.burpCall("send", { host: "a" }), ["POST", "/api/agent/burp/call", { name: "send", arguments: { host: "a" }, engagementId: "eng/1" }]],
    ["delegateTask", (c) => c.delegateTask({ role: "recon", task: "Map it" }), ["POST", "/api/agent/delegate", { engagementId: "eng/1", parentSessionId: "ses_me", role: "recon", task: "Map it" }]],
    ["listMachines", (c) => c.listMachines(), ["GET", "/api/agent/machines"]],
    ["listSessions", (c) => c.listSessions(), ["GET", "/api/agent/sessions"]],
    ["getSessionMessages", (c) => c.getSessionMessages("ses/2", 5), ["GET", "/api/agent/sessions/ses%2F2/messages?limit=5"]],
    ["sendSessionPrompt", (c) => c.sendSessionPrompt("ses/2", "Go on", true), ["POST", "/api/agent/sessions/ses%2F2/prompt", { message: "Go on", steer: true }]],
    ["settleSession", (c) => c.settleSession("ses/2", "Done"), ["POST", "/api/agent/sessions/ses%2F2/settle", { summary: "Done" }]],
    ["archiveSession", (c) => c.archiveSession("ses/2", "Dead end"), ["POST", "/api/agent/sessions/ses%2F2/archive", { reason: "Dead end" }]],
    ["browserAction", (c) => c.browserAction({ action: "navigate", engagementId: "eng_other" }), ["POST", "/api/agent/browser/action", { action: "navigate", engagementId: "eng/1" }]],
  ] as Array<[string, (c: RiftorApiClient) => Promise<unknown>, [method: string, path: string, body?: unknown]]>)(
    "%s",
    async (_, run, [method, path, body]) => {
      expect(await run(client())).toEqual({ ok: true });
      expect(calls).toEqual([{ method, path, body, authorization: "Bearer rst_fixture" }]);
    },
  );
});

describe("failures", () => {
  test.each([
    ["the server's explanation", () => Response.json({ error: "Forbidden: not yours" }, { status: 403 }), "Forbidden: not yours"],
    ["the status and start of an answer that isn't JSON", () => new Response(`<html>${"x".repeat(500)}`, { status: 502 }), /^HTTP 502: <html>x{194}$/],
    ["just the status of an empty answer", () => new Response(null, { status: 504 }), /^HTTP 504: $/],
  ])("an error contains %s", async (_, respond, message) => {
    answer = respond;
    await expect(client().listAssets()).rejects.toThrow(message);
  });

  test("an empty success is null", async () => {
    answer = () => new Response(null, { status: 204 });
    expect(await client().deleteNote("note_1")).toBeNull();
  });

  test("outside a Riftor session nothing is sent", async () => {
    for (const missing of ["apiUrl", "sessionToken", "engagementId"]) {
      const standalone = client({ [missing]: undefined });
      expect(standalone.isConnected).toBe(false);
      expect(await standalone.getSnapshot()).toBeNull();
    }
    await expect(client({ sessionToken: undefined }).listMachines()).rejects.toThrow("not configured");
    expect(calls).toEqual([]);
    expect(client().isConnected).toBe(true);
  });
});
