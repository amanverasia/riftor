import type {
  ActivityEvent,
  AgentSession,
  ApprovalRequest,
  AuthPrincipal,
  Engagement,
  EngagementSnapshot,
  ExplorationNode,
  Finding,
  Machine,
  SessionMessage,
} from "@riftor/contracts";
import { TuiModel } from "./model.ts";

// Builders for the TUI's unit tests. Everything is synthetic, on reserved `.test` names.

/** The moment the fixtures happen at. `at(90)` is 90 seconds later. */
export const T0 = Date.parse("2026-12-03T10:00:00.000Z");

export function at(seconds: number): string {
  return new Date(T0 + seconds * 1000).toISOString();
}

export const ADMIN: AuthPrincipal = { isMaster: true, role: "admin", label: "Operator (Master)" };
export const VIEWER: AuthPrincipal = { isMaster: false, role: "viewer", label: "Reviewer", tokenId: "tok_viewer" };

export function makeEngagement(overrides: Partial<Engagement> = {}): Engagement {
  return {
    id: "eng_1",
    name: "Acme storefront",
    slug: "acme-storefront",
    workdir: "/tmp/acme-storefront",
    scope: { target: "*.acme-shop.test", inScope: ["*.acme-shop.test"], outOfScope: [], mode: "strict" },
    noiseProfile: "balanced",
    status: "active",
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

export function makeMachine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "mch_1",
    name: "kali-lab-01",
    kind: "remote_daemon",
    status: "online",
    capabilities: {
      hostname: "kali-lab-01",
      os: "Kali GNU/Linux",
      isKali: true,
      providers: { omp: "/usr/local/bin/omp" },
      tools: ["nmap"],
      wordlists: [],
      caidoDetected: false,
    },
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

export function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "ses_1",
    engagementId: "eng_1",
    machineId: "mch_1",
    provider: "omp",
    role: "tester",
    title: "Search injection",
    workdir: "/tmp/acme-storefront",
    status: "working",
    costUsd: 1,
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

export function makeApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "apr_1",
    engagementId: "eng_1",
    sessionId: "ses_1",
    machineId: "mch_1",
    kind: "out_of_scope",
    title: "Unlisted Bash Target",
    message: "Unlisted host: static.acmecdn.test\n\nCommand:\ncurl -s https://static.acmecdn.test/\n\nAllow anyway?",
    details: { host: "static.acmecdn.test" },
    status: "pending",
    createdAt: at(10),
    ...overrides,
  };
}

export function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "fnd_1",
    engagementId: "eng_1",
    number: 1,
    title: "SQL injection in search",
    severity: "critical",
    confidence: "high",
    status: "open",
    description: "Time-based SQL injection in q.",
    steps: [],
    impact: "Read the database.",
    references: [],
    tags: [],
    assetIds: [],
    evidenceIds: [],
    reviewState: "needs_review",
    createdAt: at(20),
    updatedAt: at(20),
    ...overrides,
  };
}

export function makeNode(overrides: Partial<ExplorationNode> = {}): ExplorationNode {
  return {
    id: "exp_1",
    engagementId: "eng_1",
    kind: "goal",
    title: "Find injection flaws",
    detail: "",
    status: "in_progress",
    anchorAssetIds: [],
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

export function makeMessage(overrides: Partial<SessionMessage> = {}): SessionMessage {
  return {
    id: `msg_${overrides.seq ?? 1}`,
    sessionId: "ses_1",
    seq: 1,
    role: "assistant",
    kind: "text",
    content: "Starting with a baseline.",
    createdAt: at(30),
    ...overrides,
  };
}

export function makeActivity(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id: "act_1",
    engagementId: "eng_1",
    type: "session.started",
    actor: "mira",
    actorKind: "operator",
    summary: "Started a session.",
    createdAt: at(5),
    ...overrides,
  };
}

export function makeSnapshot(overrides: Partial<EngagementSnapshot> = {}): EngagementSnapshot {
  return {
    engagement: makeEngagement(),
    assets: [],
    exploration: [],
    findings: [],
    evidence: [],
    evidenceChain: { valid: true },
    methodology: [],
    notes: [],
    orchestrationEvents: [],
    ...overrides,
  };
}

/** A model signed in, with `eng_1` open and loaded. */
export function modelWith(
  parts: {
    principal?: AuthPrincipal | null;
    engagements?: Engagement[];
    machines?: Machine[];
    sessions?: AgentSession[];
    approvals?: ApprovalRequest[];
    snapshot?: Partial<EngagementSnapshot> | null;
  } = {},
): TuiModel {
  const model = new TuiModel();
  model.principal = parts.principal === undefined ? ADMIN : parts.principal;
  const engagements = parts.engagements ?? [parts.snapshot?.engagement ?? makeEngagement()];
  model.setWorkspace({
    engagements,
    machines: parts.machines ?? [makeMachine()],
    sessions: parts.sessions ?? [],
    approvals: parts.approvals ?? [],
  });
  if (parts.snapshot !== null) {
    model.setSnapshot(makeSnapshot({ engagement: engagements[0] ?? makeEngagement(), ...parts.snapshot }));
  }
  model.connection = "live";
  return model;
}
