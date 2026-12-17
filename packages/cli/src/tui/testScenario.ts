import type { MachineCapabilities } from "@riftor/contracts";
import type { RiftorServerHandle } from "@riftor/server";

/** The ids of what `seedScenario` created. */
export interface Scenario {
  engagementId: string;
  approvalId: string;
  machines: { kali1: string; kali2: string; local: string };
  sessions: { planner: string; recon: string; auth: string; injection: string; edge: string; analyst: string };
  findings: { idor: string; sqliQ: string; sqliSort: string };
}

function kali(hostname: string, expiredPi = false): MachineCapabilities {
  return {
    hostname,
    os: "Kali GNU/Linux 2026.4",
    isKali: true,
    providers: { omp: "/usr/local/bin/omp", pi: "/usr/local/bin/pi" },
    tools: ["nmap", "httpx", "ffuf", "nuclei", "sqlmap", "subfinder"],
    wordlists: [],
    caidoDetected: false,
    ...(expiredPi ? { providerAuthStatus: { pi: { expired: true, expiredProviders: ["anthropic"] } } } : {}),
  };
}

/**
 * A synthetic engagement in the middle of its work, on reserved `.test` domains: a planner
 * with three subagents on one node, a dropped second node, an approval, findings to review.
 * Used by the TUI's tests and previews.
 */
export function seedScenario(srv: RiftorServerHandle): Scenario {
  const s = srv.stores;
  const engagement = s.createEngagement({
    name: "Acme storefront",
    scope: {
      target: "*.acme-shop.test",
      inScope: ["*.acme-shop.test"],
      outOfScope: ["payments.acme-shop.test", "*.internal.acme-shop.test"],
      mode: "strict",
    },
    noiseProfile: "balanced",
    budgetUsd: 20,
  });
  const eng = engagement.id;
  s.syncMethodologyDefaults(eng);
  for (const check of ["Session fixation", "Session timeout and idle expiry", "SQL injection"]) s.toggleMethodology(eng, check, true);

  const local = s.listMachines().find((m) => m.kind === "local");
  if (!local) throw new Error("The control plane has no local machine");
  const kali1 = s.addMachine({ name: "kali-lab-01", kind: "remote_daemon" }).id;
  s.updateMachineProbe(kali1, "online", kali("kali-lab-01", true));
  const kali2 = s.addMachine({ name: "kali-lab-02", kind: "remote_daemon" }).id;
  s.updateMachineProbe(kali2, "offline", kali("kali-lab-02"));

  const goal = s.addExplorationNode(eng, {
    kind: "goal",
    title: "Find authorization and injection flaws in the storefront API",
    status: "in_progress",
  });
  const session = (title: string, role: "planner" | "recon" | "tester" | "analyst", machineId: string, extra: Record<string, string> = {}) =>
    s.createSessionRecord({
      engagementId: eng,
      machineId,
      provider: extra.provider === "pi" ? "pi" : "omp",
      role,
      title,
      model: extra.model ?? "anthropic/claude-sonnet-5-5",
      workdir: "/tmp/acme-storefront",
      ...(extra.parent ? { parentSessionId: extra.parent } : {}),
    }).id;
  const planner = session("Storefront planner", "planner", kali1, { model: "anthropic/claude-opus-5-5" });
  const recon = session("Subdomain & API recon", "recon", kali1, { parent: planner });
  const auth = session("Auth & session tests", "tester", kali1, { parent: planner });
  const injection = session("Search & catalog injection", "tester", kali1, { parent: planner });
  const edge = session("Edge asset sweep", "recon", kali2, { model: "anthropic/claude-haiku-5-5" });
  const analyst = session("Findings analyst", "analyst", local.id, { provider: "pi" });

  const intent = (title: string, status: "completed" | "in_progress", assignedSessionId: string) =>
    s.addExplorationNode(eng, { kind: "intent", title, status, parentId: goal.id, assignedSessionId });
  const mapIntent = intent("Map subdomains and live APIs", "completed", recon);
  const injectionIntent = intent("Test search and catalog for injection", "in_progress", injection);
  const authIntent = intent("Check session handling and logout", "in_progress", auth);
  s.addExplorationNode(eng, { kind: "fact", title: "11 live HTTP services, 3 APIs", parentId: mapIntent.id });
  s.addExplorationNode(eng, { kind: "finding", title: "#2 Time-based SQLi in q", status: "proven", parentId: injectionIntent.id });
  s.addExplorationNode(eng, { kind: "hint", title: "Session cookie is set for .acme-shop.test", parentId: authIntent.id });

  s.updateSessionState(planner, { status: "working", costUsd: 6.84, lastActivity: "Delegating API tests from the recon report" });
  s.updateSessionState(recon, { status: "settled", costUsd: 2.31, summary: "41 subdomains, 11 live HTTP services, 3 APIs" });
  s.updateSessionState(auth, { status: "blocked", costUsd: 3.02, statusDetail: "Waiting for approval: static.acmecdn.test" });
  s.updateSessionState(injection, { status: "working", costUsd: 2.47 });
  s.updateSessionState(edge, { status: "working", costUsd: 0.92, connectionWarning: "machine_offline" });
  s.updateSessionState(analyst, { status: "idle", costUsd: 0.88 });

  const say = (sessionId: string, role: "user" | "assistant" | "tool", kind: "text" | "tool_call" | "tool_result", content: string, tool?: { name: string; id: string; input?: Record<string, unknown> }) =>
    s.appendSessionMessage({
      sessionId,
      role,
      kind,
      content,
      ...(tool ? { toolName: tool.name, toolCallId: tool.id, ...(tool.input ? { toolInput: tool.input } : {}) } : {}),
    });
  say(injection, "user", "text", "Test /v1/search and /v1/products on api.acme-shop.test for injection. Strict scope. Intrusive probes are fine on this staging host.");
  say(injection, "assistant", "text", "Starting with a clean baseline for q, then riftor_probe with intrusive payloads.");
  say(injection, "assistant", "tool_call", "", { name: "riftor_http", id: "c1", input: { method: "GET", url: "https://api.acme-shop.test/v1/search?q=boots" } });
  say(injection, "tool", "tool_result", "HTTP/1.1 200 OK\ncontent-type: application/json\n\n{\"results\":[],\"total\":12}", { name: "riftor_http", id: "c1" });
  say(injection, "assistant", "tool_call", "", { name: "riftor_probe", id: "c2", input: { vulnClass: "sqli", param: "q", intrusive: true, url: "https://api.acme-shop.test/v1/search" } });
  say(injection, "tool", "tool_result", "verdict: confirmed · timing\nResponse delayed 5032ms beyond baseline and control (time-based sqli).", { name: "riftor_probe", id: "c2" });
  say(injection, "assistant", "text", "Confirmed a time-based SQL injection in q. Moving on to sort.");
  say(planner, "assistant", "tool_call", "", { name: "riftor_delegate", id: "p1", input: { role: "tester", title: "Search & catalog injection" } });
  say(planner, "tool", "tool_result", "[SUBAGENT REPORT] injection: time-based SQLi in q, finding #2", { name: "riftor_delegate", id: "p1" });
  say(auth, "assistant", "tool_call", "", { name: "bash", id: "a1", input: { command: "curl -s https://static.acmecdn.test/js/session.js" } });

  const approvalId = s.createApproval({
    engagementId: eng,
    sessionId: auth,
    machineId: kali1,
    kind: "out_of_scope",
    title: "Unlisted Bash Target",
    message:
      "Unlisted host: static.acmecdn.test — verify authorization before targeting\n\nCommand:\ncurl -s https://static.acmecdn.test/js/session.js\n\nAllow anyway?",
    details: { host: "static.acmecdn.test" },
  }).id;

  const finding = (title: string, severity: "critical" | "high" | "medium", createdBySessionId: string) =>
    s.addFinding(eng, { title, severity, confidence: "high", endpoint: "https://api.acme-shop.test/v1/search", createdBySessionId }).finding.id;
  const idor = finding("Order records readable across accounts (IDOR)", "critical", auth);
  s.updateFinding(idor, { reviewState: "approved", reviewedBy: "mira", reviewRationale: "Reproduced with two test accounts." });
  const sqliQ = finding("Time-based SQL injection in catalog search", "critical", injection);
  s.updateFinding(sqliQ, { reviewState: "needs_review" });
  const sqliSort = finding("SQL injection in catalog sort parameter", "high", injection);
  s.updateFinding(sqliSort, { reviewState: "needs_review" });

  s.bulkAddAssets(eng, [
    { kind: "root_domain", value: "acme-shop.test" },
    { kind: "subdomain", value: "api.acme-shop.test", parentValue: "acme-shop.test" },
    { kind: "subdomain", value: "app.acme-shop.test", parentValue: "acme-shop.test" },
    { kind: "endpoint", value: "https://api.acme-shop.test/v1/search", parentValue: "api.acme-shop.test" },
  ]);
  for (const asset of s.listAssets(eng).slice(0, 2)) s.updateAssetCoverage(asset.id, "tested");

  s.addOrchestrationEvent({ engagementId: eng, kind: "delegate", fromSessionId: planner, toSessionId: injection, label: "Test search and catalog for injection" });
  const activity = (type: "session.started" | "finding.created" | "approval.requested" | "session.connection", actor: string, summary: string, sessionId?: string) =>
    s.appendActivity({ engagementId: eng, type, actor, actorKind: actor === "Riftor" ? "system" : actor === "mira" ? "operator" : "session", summary, ...(sessionId ? { sessionId } : {}) });
  activity("session.started", "mira", 'Started recon session "Edge asset sweep" (omp) on kali-lab-02.', edge);
  activity("finding.created", "Search & catalog injection", 'New critical finding #2 "Time-based SQL injection in catalog search", needs review.', injection);
  activity("approval.requested", "Auth & session tests", "Approval requested: Unlisted Bash Target", auth);
  activity("session.connection", "Riftor", 'Lost connection to kali-lab-02; "Edge asset sweep" may be stale until it reconnects.', edge);

  return {
    engagementId: eng,
    approvalId,
    machines: { kali1, kali2, local: local.id },
    sessions: { planner, recon, auth, injection, edge, analyst },
    findings: { idor, sqliQ, sqliSort },
  };
}
