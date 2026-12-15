import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Engagement, Finding } from "@riftor/contracts";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const SCOPE = { target: "acme.test", inScope: ["*.acme.test"], outOfScope: ["billing.acme.test"], mode: "strict" } as const;

describe("request bodies", () => {
  const dir = tempDirectory("request-validation");
  let srv: RiftorServerHandle;
  let eng: Engagement;
  let finding: Finding;
  let ids: Record<"eng" | "fnd" | "ast" | "exp" | "ses", string>;

  async function send(method: string, path: string, body: unknown) {
    const res = await fetch(`${srv.url}${path.replace(/:(eng|fnd|ast|exp|ses)/g, (_, kind: keyof typeof ids) => ids[kind])}`, {
      method,
      headers: { Authorization: `Bearer ${srv.config.authToken}` },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: string } };
  }

  beforeAll(async () => {
    srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
    eng = srv.stores.createEngagement({ name: "Acme", scope: { ...SCOPE, inScope: [...SCOPE.inScope], outOfScope: [...SCOPE.outOfScope] } });
    finding = srv.stores.addFinding(eng.id, { title: "XSS" }).finding;
    ids = {
      eng: eng.id,
      fnd: finding.id,
      ast: srv.stores.bulkAddAssets(eng.id, [{ kind: "subdomain", value: "www.acme.test" }]).assets[0]!.id,
      exp: srv.stores.addExplorationNode(eng.id, { kind: "goal", title: "Goal" }).id,
      ses: srv.stores.createSessionRecord({
        engagementId: eng.id, machineId: "mch_local", provider: "omp", role: "recon", title: "Recon", workdir: dir.path,
      }).id,
    };
  });

  afterAll(() => {
    srv.stop();
    dir.remove();
  });

  // Per request: the fields it needs, then the names of the others.
  const REQUESTS: Array<[method: string, path: string, needed: Record<string, unknown>, others: string]> = [
    ["POST", "/api/engagements", { name: "New" }, "workdir scope noiseProfile budgetUsd"],
    ["PATCH", "/api/engagements/:eng", {}, "name noiseProfile budgetUsd status scope"],
    ["PUT", "/api/engagements/:eng/scope", {}, "target platform bountyRange inScope outOfScope mode notes"],
    ["POST", "/api/engagements/:eng/scope/check", { host: "acme.test" }, ""],
    ["POST", "/api/scope/parse", {}, "text"],
    ["POST", "/api/engagements/:eng/assets/bulk", { items: [] }, "sessionId"],
    ["PATCH", "/api/engagements/:eng/assets/:ast", { coverageStatus: "tested" }, ""],
    ["POST", "/api/engagements/:eng/exploration", { kind: "goal", title: "Goal" }, "detail status parentId assignedSessionId anchorAssetIds"],
    ["PATCH", "/api/engagements/:eng/exploration/:exp", {}, "status detail"],
    ["POST", "/api/engagements/:eng/methodology/toggle", { item: "SQL" }, "checked notes"],
    ["POST", "/api/engagements/:eng/notes", { text: "Note" }, "author"],
    ["POST", "/api/engagements/:eng/findings", { title: "New" }, "severity confidence status description endpoint steps impact remediation cvss cwe references tags assetIds evidenceIds reviewState reviewRationale createdBySessionId"],
    ["PATCH", "/api/engagements/:eng/findings/:fnd", {}, "title severity confidence status description endpoint steps impact remediation cvss cwe references tags assetIds evidenceIds reviewState reviewRationale"],
    ["POST", "/api/engagements/:eng/findings/:fnd/merge", { duplicateId: "fnd_other" }, ""],
    ["POST", "/api/engagements/:eng/evidence", { kind: "file", title: "Receipt" }, "findingId assetId filename filePath caidoRequestId rawRequest rawResponse curlCommand content createdBySessionId machineId source"],
    ["POST", "/api/engagements/:eng/scans", {}, "target scanType goal autonomous machineId provider model customInstructions"],
    ["POST", "/api/engagements/:eng/orchestrators", {}, "role target goal title parentSessionId machineId provider model"],
    ["POST", "/api/engagements/:eng/browser/contexts", {}, "machineId url profileName label"],
    ["POST", "/api/engagements/:eng/browser/contexts/ctx/input", { type: "click" }, "x y button clickCount text key modifiers deltaX deltaY url"],
    ["POST", "/api/engagements/:eng/browser/contexts/ctx/screenshot", {}, "title findingId format"],
    ["POST", "/api/engagements/:eng/browser/contexts/ctx/save-profile", { name: "admin" }, ""],
    ["POST", "/api/engagements/:eng/browser/contexts/ctx/load-profile", { name: "admin" }, ""],
    ["POST", "/api/browser/install", { machineId: "mch_none" }, ""],
    ["POST", "/api/sessions", { engagementId: "eng_none" }, "machineId provider role title model thinkingLevel workdir parentSessionId initialPrompt"],
    ["POST", "/api/sessions/:ses/model", { provider: "p", modelId: "m" }, ""],
    ["POST", "/api/sessions/:ses/thinking", { level: "high" }, ""],
    ["POST", "/api/sessions/:ses/prompt", { message: "Hi" }, "steer asGuide"],
    ["POST", "/api/sessions/:ses/settle", {}, "summary"],
    ["POST", "/api/sessions/:ses/archive", {}, "reason"],
    ["POST", "/api/sessions/:ses/reparent", {}, "parentSessionId"],
    ["POST", "/api/agent/sessions/:ses/prompt", { message: "Hi" }, "steer"],
    ["POST", "/api/agent/sessions/:ses/settle", {}, "summary"],
    ["POST", "/api/agent/sessions/:ses/archive", {}, "reason"],
    ["POST", "/api/agent/delegate", { engagementId: "eng_none", task: "Task" }, "parentSessionId role machineId provider title"],
    ["POST", "/api/machines", { name: "Kali" }, "kind sshTarget sshPort sshIdentityFile remoteWorkdir"],
    ["POST", "/api/machines/mch_local/readiness", {}, "checkAuth refresh"],
    ["POST", "/api/access/tokens", {}, "label role engagementId expiresInHours"],
    ["POST", "/api/nodes/tokens", {}, "label expiresInHours"],
    ["POST", "/api/tailscale/serve", {}, "enable httpsPort"],
    ["PUT", "/api/secrets", {}, "caidoUrl caidoToken burpMcpUrl burpMcpToken shodanApiKey githubToken webhookUrl webhookEvents webhookCooldownSec engagementWebhook"],
    ["PUT", "/api/settings/telemetry", {}, "enabled acknowledgeNotice"],
    ["POST", "/api/notifications/test", {}, "engagementId"],
    ["PUT", "/api/caido/config", {}, "url token"],
    ["POST", "/api/burp/call", { name: "tool" }, "arguments engagementId"],
  ];
  const OBJECTS = new Set(["scope", "engagementWebhook", "arguments"]);

  test.each(REQUESTS)("%s %s refuses a field of the wrong type and names it", async (method, path, needed, others) => {
    const names = [...Object.keys(needed), ...others.split(" ").filter(Boolean)];
    for (const name of names) {
      const res = await send(method, path, { ...needed, [name]: OBJECTS.has(name) ? "text" : { not: "this" } });
      expect([name, res.status, res.body.error]).toEqual([name, 400, expect.stringMatching(new RegExp(`^${name} must be `))]);
    }
    for (const name of Object.keys(needed)) {
      const { [name]: _left, ...rest } = needed;
      expect(await send(method, path, rest)).toEqual({ status: 400, body: { error: `${name} is required` } });
    }
    expect(await send(method, path, "[]")).toEqual({ status: 400, body: { error: "The body must be a JSON object" } });
  });

  test("an approval is only granted by a real true", async () => {
    for (const approved of ["false", "no", "true", 1]) {
      const approval = srv.stores.createApproval({
        engagementId: eng.id, sessionId: ids.ses, machineId: "mch_local", kind: "dangerous_command", title: "rm", message: "rm -rf",
      });
      const res = await send("POST", `/api/approvals/${approval.id}/resolve`, { approved });
      expect([res.status, res.body.error]).toEqual([400, "approved must be true or false"]);
      expect(srv.stores.getApproval(approval.id)?.status).toBe("pending");
    }
  });

  test("a scope can't lose its exclusions or its strict mode through a mistake", async () => {
    const mistakes: Array<[Record<string, unknown>, string]> = [
      [{ ...SCOPE, outOfScope: "billing.acme.test" }, "scope.outOfScope must be a list"],
      [{ ...SCOPE, mode: "Strict" }, "scope.mode must be one of: strict, flexible"],
      [{ target: "acme.test", inScope: ["*.acme.test"], mode: "strict" }, "scope.outOfScope is required"],
      [{ target: "acme.test", inScope: ["*.acme.test"], outOfScope: [] }, "scope.mode is required"],
    ];
    for (const [scope, error] of mistakes) {
      expect(await send("PATCH", "/api/engagements/:eng", { scope })).toEqual({ status: 400, body: { error } });
    }
    expect(srv.stores.getEngagement(eng.id)?.scope).toEqual({ ...SCOPE, inScope: [...SCOPE.inScope], outOfScope: [...SCOPE.outOfScope] });
  });

  test("broken JSON is refused instead of saving nothing and reporting success", async () => {
    const res = await send("PATCH", "/api/engagements/:eng", '{"name": "Renamed",}');
    expect(res).toEqual({ status: 400, body: { error: "The body is not valid JSON" } });
    expect(srv.stores.getEngagement(eng.id)?.name).toBe("Acme");
  });

  test("null means the same as leaving a field out, except where it removes something", async () => {
    const path = "/api/engagements/:eng/findings/:fnd";
    await send("PATCH", path, { description: "Reflected", steps: ["Open the page"] });
    const unchanged = await send("PATCH", path, { description: null, steps: null, cvss: 9.8 });
    expect(unchanged.body.finding).toMatchObject({ description: "Reflected", steps: ["Open the page"], cvss: "9.8" });

    await send("PATCH", "/api/engagements/:eng", { budgetUsd: 5 });
    expect(srv.stores.getEngagement(eng.id)?.budgetUsd).toBe(5);
    await send("PATCH", "/api/engagements/:eng", { budgetUsd: null });
    expect(srv.stores.getEngagement(eng.id)?.budgetUsd).toBeUndefined();
  });

  test("blank assets in a list are skipped, but a wrong one is named and nothing is saved", async () => {
    const path = "/api/engagements/:eng/assets/bulk";
    const before = srv.stores.listAssets(eng.id).length;
    const wrong = await send("POST", path, { items: [{ kind: "ip", value: "192.0.2.1" }, { kind: "host", value: "a.acme.test" }] });
    expect(wrong.body.error).toStartWith("items[1].kind must be one of: root_domain,");
    expect(srv.stores.listAssets(eng.id)).toHaveLength(before);
    const ok = await send("POST", path, { items: [{ kind: "ip", value: "192.0.2.1" }, { kind: "ip", value: " " }] });
    expect([ok.status, ok.body.createdCount]).toEqual([201, 1]);
  });
});
