import { describe, expect, test } from "bun:test";
import type { EvidenceSummary } from "@riftor/contracts";
import { MAX_TRANSCRIPT_MESSAGES, TuiModel } from "./model.ts";
import {
  ADMIN,
  at,
  makeActivity,
  makeApproval,
  makeEngagement,
  makeFinding,
  makeMachine,
  makeMessage,
  makeNode,
  makeSession,
  makeSnapshot,
  modelWith,
  VIEWER,
} from "./testFixtures.ts";

const ENG_2 = makeEngagement({ id: "eng_2", name: "Beta", slug: "beta" });

describe("TuiModel workspace", () => {
  test("opens the first engagement, and keeps the one that is open", () => {
    const model = new TuiModel();
    expect(model.setWorkspace({ engagements: [makeEngagement(), ENG_2], machines: [], sessions: [], approvals: [] })).toBe(true);
    expect(model.engagementId).toBe("eng_1");
    model.selectEngagement("eng_2");
    expect(model.setWorkspace({ engagements: [makeEngagement(), ENG_2], machines: [], sessions: [], approvals: [] })).toBe(false);
    expect(model.engagementId).toBe("eng_2");
    expect(model.engagement?.name).toBe("Beta");
  });

  test("moves on when the open engagement goes away, and forgets what was loaded for it", () => {
    const model = modelWith({ engagements: [makeEngagement(), ENG_2] });
    model.setActivity("eng_1", [makeActivity()]);
    model.transcriptLoading("ses_1");
    expect(model.setWorkspace({ engagements: [ENG_2], machines: [], sessions: [], approvals: [] })).toBe(true);
    expect(model.engagementId).toBe("eng_2");
    expect(model.snapshot).toBeNull();
    expect(model.activity).toEqual([]);
    expect(model.transcripts.size).toBe(0);
    expect(model.setWorkspace({ engagements: [], machines: [], sessions: [], approvals: [] })).toBe(true);
    expect(model.engagementId).toBeNull();
    expect(model.engagement).toBeNull();
  });

  test("only operators and admins can change anything", () => {
    const model = new TuiModel();
    expect(model.canWrite).toBe(false);
    model.principal = VIEWER;
    expect(model.canWrite).toBe(false);
    model.principal = ADMIN;
    expect(model.canWrite).toBe(true);
  });

  test("a snapshot of another engagement is ignored, and the snapshot's engagement is the newest", () => {
    const model = modelWith();
    model.setSnapshot(makeSnapshot({ engagement: ENG_2 }));
    expect(model.snapshot?.engagement.id).toBe("eng_1");
    model.setSnapshot(makeSnapshot({ engagement: makeEngagement({ name: "Renamed" }) }));
    expect(model.engagement?.name).toBe("Renamed");
  });

  test("an activity page keeps live events that are newer, without duplicates", () => {
    const model = modelWith();
    model.apply({ type: "activity.created", event: makeActivity({ id: "act_live", createdAt: at(50) }) });
    model.apply({ type: "activity.created", event: makeActivity({ id: "act_live", createdAt: at(50) }) });
    model.apply({ type: "activity.created", event: makeActivity({ id: "act_other", engagementId: "eng_2" }) });
    expect(model.activity.map((e) => e.id)).toEqual(["act_live"]);
    model.setActivity("eng_1", [makeActivity({ id: "act_2", createdAt: at(40) }), makeActivity({ id: "act_1", createdAt: at(30) })]);
    expect(model.activity.map((e) => e.id)).toEqual(["act_live", "act_2", "act_1"]);
    model.setActivity("eng_2", [makeActivity({ id: "ignored" })]);
    expect(model.activity).toHaveLength(3);
  });
});

describe("TuiModel transcripts", () => {
  test("messages that arrive while a page loads are kept after it", () => {
    const model = modelWith();
    model.transcriptLoading("ses_1");
    model.apply({ type: "session.message", message: makeMessage({ seq: 5, content: "live" }) });
    model.setTranscript("ses_1", { messages: [makeMessage({ seq: 3 }), makeMessage({ seq: 4 })] });
    expect(model.transcripts.get("ses_1")).toEqual({
      messages: [makeMessage({ seq: 3 }), makeMessage({ seq: 4 }), makeMessage({ seq: 5, content: "live" })],
      loading: false,
    });
  });

  test("old and repeated messages are not appended", () => {
    const model = modelWith();
    model.setTranscript("ses_1", { messages: [makeMessage({ seq: 4 })] });
    model.apply({ type: "session.message", message: makeMessage({ seq: 4 }) });
    model.apply({ type: "session.message", message: makeMessage({ seq: 2 }) });
    // Sessions nobody looks at aren't kept.
    model.apply({ type: "session.message", message: makeMessage({ sessionId: "ses_9", seq: 1 }) });
    expect(model.transcripts.get("ses_1")?.messages.map((m) => m.seq)).toEqual([4]);
    expect(model.transcripts.has("ses_9")).toBe(false);
  });

  test("a transcript keeps only its newest messages", () => {
    const model = modelWith();
    const page = Array.from({ length: MAX_TRANSCRIPT_MESSAGES }, (_, i) => makeMessage({ seq: i + 1 }));
    model.setTranscript("ses_1", { messages: page });
    model.apply({ type: "session.message", message: makeMessage({ seq: MAX_TRANSCRIPT_MESSAGES + 1 }) });
    const messages = model.transcripts.get("ses_1")?.messages ?? [];
    expect(messages).toHaveLength(MAX_TRANSCRIPT_MESSAGES);
    expect(messages[0]?.seq).toBe(2);
  });

  test("a failed load keeps what was shown", () => {
    const model = modelWith();
    model.setTranscript("ses_1", { messages: [makeMessage()] });
    model.transcriptLoading("ses_1");
    model.transcriptFailed("ses_1", "timed out");
    expect(model.transcripts.get("ses_1")).toEqual({ messages: [makeMessage()], loading: false, error: "timed out" });
  });

  test("streamed output grows until the message is finished", () => {
    const model = modelWith({ sessions: [makeSession()] });
    model.apply({ type: "session.delta", sessionId: "ses_1", kind: "thinking", delta: "hmm" });
    model.apply({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "Hel" });
    model.apply({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "lo" });
    expect(model.live.get("ses_1")).toEqual({ text: "Hello", thinking: "hmm" });
    // A tool result doesn't end the stream; the assistant's message does.
    model.apply({ type: "session.message", message: makeMessage({ role: "tool", kind: "tool_result" }) });
    expect(model.live.has("ses_1")).toBe(true);
    model.apply({ type: "session.message", message: makeMessage({ seq: 2 }) });
    expect(model.live.has("ses_1")).toBe(false);
  });

  test("output of a turn that ended is dropped", () => {
    const model = modelWith({ sessions: [makeSession()] });
    model.apply({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "partial" });
    model.apply({ type: "session.updated", session: makeSession({ status: "blocked" }) });
    expect(model.live.has("ses_1")).toBe(true);
    model.apply({ type: "session.updated", session: makeSession({ status: "idle" }) });
    expect(model.live.has("ses_1")).toBe(false);
    model.apply({ type: "session.delta", sessionId: "ses_1", kind: "text", delta: "again" });
    model.apply({ type: "snapshot", engagements: [makeEngagement()], machines: [], sessions: [makeSession({ status: "stopped" })], approvals: [] });
    expect(model.live.has("ses_1")).toBe(false);
  });
});

describe("TuiModel live events", () => {
  test("lists are kept current", () => {
    const model = modelWith({ sessions: [makeSession()], approvals: [makeApproval()] });
    expect(model.apply({ type: "heartbeat" })).toBe(false);
    model.apply({ type: "session.updated", session: makeSession({ id: "ses_2", title: "New" }) });
    model.apply({ type: "session.updated", session: makeSession({ status: "blocked" }) });
    expect(model.sessions.map((s) => [s.id, s.status])).toEqual([
      ["ses_2", "working"],
      ["ses_1", "blocked"],
    ]);
    model.apply({ type: "approval.resolved", approval: makeApproval({ status: "approved" }) });
    model.apply({ type: "approval.created", approval: makeApproval({ id: "apr_2" }) });
    expect(model.approvals.map((a) => [a.id, a.status])).toEqual([
      ["apr_2", "pending"],
      ["apr_1", "approved"],
    ]);
    model.apply({ type: "machine.updated", machine: makeMachine({ status: "offline" }) });
    model.apply({ type: "machine.updated", machine: makeMachine({ id: "mch_2" }) });
    expect(model.machines.map((m) => [m.id, m.status])).toEqual([
      ["mch_1", "offline"],
      ["mch_2", "online"],
    ]);
    model.apply({ type: "machine.deleted", machineId: "mch_1" });
    expect(model.machines.map((m) => m.id)).toEqual(["mch_2"]);
  });

  test("engagements are updated and deleted", () => {
    const model = modelWith({
      engagements: [makeEngagement(), ENG_2],
      sessions: [makeSession(), makeSession({ id: "ses_2", engagementId: "eng_2" })],
      approvals: [makeApproval({ engagementId: "eng_2", id: "apr_2" })],
    });
    model.apply({ type: "engagement.updated", engagement: makeEngagement({ name: "Renamed" }) });
    expect(model.engagement?.name).toBe("Renamed");
    expect(model.apply({ type: "engagement.deleted", engagementId: "eng_2" })).toBe(false);
    expect(model.sessions.map((s) => s.id)).toEqual(["ses_1"]);
    expect(model.approvals).toEqual([]);
    expect(model.apply({ type: "engagement.deleted", engagementId: "eng_1" })).toBe(true);
    expect(model.engagementId).toBeNull();
  });

  test("the open engagement's snapshot follows its own events only", () => {
    const model = modelWith();
    const other = { engagementId: "eng_2" };
    model.apply({ type: "finding.upserted", finding: makeFinding() });
    model.apply({ type: "finding.upserted", finding: makeFinding({ id: "fnd_x", ...other }) });
    model.apply({ type: "asset.upserted", asset: { id: "ast_1", engagementId: "eng_1", kind: "subdomain", value: "api.acme-shop.test", normalizedValue: "api.acme-shop.test", coverageStatus: "tested", tags: [], metadata: {}, createdAt: at(0), updatedAt: at(0) } });
    model.apply({ type: "exploration.upserted", node: makeNode() });
    model.apply({ type: "exploration.upserted", node: makeNode({ id: "exp_x", ...other }) });
    model.apply({ type: "methodology.updated", item: { id: "mth_1", engagementId: "eng_1", category: "Injection", name: "SQL injection", checked: true, updatedAt: at(0) } });
    model.apply({ type: "evidence.created", evidence: { id: "evd_1", engagementId: "eng_1" } as EvidenceSummary });
    const delegate = { id: "oev_1", engagementId: "eng_1", kind: "delegate" as const, fromSessionId: "ses_1", label: "Test search", createdAt: at(0) };
    model.apply({ type: "orchestration.event", event: delegate });
    model.apply({ type: "orchestration.event", event: delegate });
    const snap = model.snapshot;
    expect(snap?.findings.map((f) => f.id)).toEqual(["fnd_1"]);
    expect(snap?.assets).toHaveLength(1);
    expect(snap?.exploration.map((n) => n.id)).toEqual(["exp_1"]);
    expect(snap?.methodology).toHaveLength(1);
    expect(snap?.evidence).toHaveLength(1);
    expect(snap?.orchestrationEvents).toHaveLength(1);
    model.apply({ type: "finding.deleted", engagementId: "eng_2", findingId: "fnd_1" });
    expect(model.snapshot?.findings).toHaveLength(1);
    model.apply({ type: "finding.deleted", engagementId: "eng_1", findingId: "fnd_1" });
    expect(model.snapshot?.findings).toEqual([]);
    // Events the TUI doesn't show change nothing.
    const before = model.snapshot;
    model.apply({ type: "note.deleted", engagementId: "eng_1", noteId: "nte_1" });
    expect(model.snapshot).toBe(before);
  });

  test("snapshot events wait until the snapshot is loaded", () => {
    const model = modelWith({ snapshot: null });
    model.apply({ type: "finding.upserted", finding: makeFinding() });
    expect(model.snapshot).toBeNull();
  });
});
