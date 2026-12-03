import { describe, expect, test } from "bun:test";
import type { SessionMessage } from "@riftor/contracts";
import {
  countTranscriptItems,
  filterTranscriptEntries,
  groupTranscriptMessages,
  type ToolRunGroup,
} from "./transcriptGrouping.ts";

let seqCounter = 1;
function makeMsg(overrides: Partial<SessionMessage>): SessionMessage {
  const seq = overrides.seq ?? seqCounter++;
  return {
    id: overrides.id ?? `msg_${seq}`,
    sessionId: "ses_1",
    seq,
    role: "assistant",
    kind: "text",
    content: "",
    createdAt: `2026-12-03T10:00:${String(seq).padStart(2, "0")}.000Z`,
    ...overrides,
  };
}

describe("transcriptGrouping", () => {
  test("pairs tool_call and tool_result by toolCallId including parallel out-of-order completions", () => {
    const messages: SessionMessage[] = [
      makeMsg({ id: "m1", role: "user", kind: "text", content: "Scan target.example.com" }),
      makeMsg({
        id: "m2",
        role: "tool",
        kind: "tool_call",
        toolName: "nmap",
        toolCallId: "tc_1",
        toolInput: { target: "target.example.com", ports: "80,443" },
        content: "Running nmap",
      }),
      makeMsg({
        id: "m3",
        role: "tool",
        kind: "tool_call",
        toolName: "httpx",
        toolCallId: "tc_2",
        toolInput: { url: "https://target.example.com" },
        content: "Running httpx",
      }),
      makeMsg({
        id: "m4",
        role: "tool",
        kind: "tool_result",
        toolName: "httpx",
        toolCallId: "tc_2",
        content: "200 OK [nginx]",
        isError: false,
      }),
      makeMsg({
        id: "m5",
        role: "tool",
        kind: "tool_result",
        toolName: "nmap",
        toolCallId: "tc_1",
        content: "nmap: command not found",
        isError: true,
      }),
      makeMsg({
        id: "m6",
        role: "assistant",
        kind: "text",
        content: "httpx succeeded while nmap was missing.",
      }),
    ];

    const grouped = groupTranscriptMessages(messages);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toMatchObject({ kind: "message" });
    expect(grouped[2]).toMatchObject({ kind: "message" });

    const grp = grouped[1] as ToolRunGroup;
    expect(grp.kind).toBe("tool_group");
    expect(grp.items).toHaveLength(2);
    expect(grp.toolNames).toEqual(["nmap", "httpx"]);
    expect(grp.errorCount).toBe(1);
    expect(grp.runningCount).toBe(0);

    expect(grp.items[0]).toMatchObject({
      id: "m2",
      toolCallId: "tc_1",
      toolName: "nmap",
      status: "error",
      isError: true,
      callContent: "Running nmap",
      resultContent: "nmap: command not found",
    });
    expect(grp.items[1]).toMatchObject({
      id: "m3",
      toolCallId: "tc_2",
      toolName: "httpx",
      status: "ok",
      isError: false,
      resultContent: "200 OK [nginx]",
    });
  });

  test("preserves unmatched running calls, orphan results, and tool calls without toolCallId", () => {
    const messages: SessionMessage[] = [
      makeMsg({
        id: "m_run",
        role: "tool",
        kind: "tool_call",
        toolName: "nuclei",
        toolCallId: "tc_running",
        toolInput: { target: "https://api.example.com" },
        content: "Running nuclei",
      }),
      makeMsg({
        id: "m_orphan_ok",
        role: "tool",
        kind: "tool_result",
        toolName: "riftor_asset",
        toolCallId: "tc_missing",
        content: "Saved 4 endpoints",
        isError: false,
      }),
      makeMsg({
        id: "m_orphan_err",
        role: "tool",
        kind: "tool_result",
        toolName: "bash",
        content: "Permission denied",
        isError: true,
      }),
    ];

    const grouped = groupTranscriptMessages(messages);
    expect(grouped).toHaveLength(1);
    const grp = grouped[0] as ToolRunGroup;
    expect(grp.items).toHaveLength(3);
    expect(grp.runningCount).toBe(1);
    expect(grp.errorCount).toBe(1);
    expect(grp.items[0]?.status).toBe("running");
    expect(grp.items[1]?.status).toBe("ok");
    expect(grp.items[1]?.resultContent).toBe("Saved 4 endpoints");
    expect(grp.items[2]?.status).toBe("error");
    expect(grp.items[2]?.resultContent).toBe("Permission denied");
  });

  test("filters by tools, errors, assistant, and case-insensitive search across inputs/outputs/messages", () => {
    const messages: SessionMessage[] = [
      makeMsg({ id: "u1", role: "user", kind: "text", content: "Check admin panel" }),
      makeMsg({
        id: "c1",
        role: "tool",
        kind: "tool_call",
        toolName: "riftor_http",
        toolCallId: "tc_a",
        toolInput: { url: "https://Example.com/ADMIN" },
        content: "Running riftor_http",
      }),
      makeMsg({
        id: "r1",
        role: "tool",
        kind: "tool_result",
        toolName: "riftor_http",
        toolCallId: "tc_a",
        content: "HTTP 403 Forbidden",
        isError: false,
      }),
      makeMsg({
        id: "c2",
        role: "tool",
        kind: "tool_call",
        toolName: "sqlmap",
        toolCallId: "tc_b",
        toolInput: { target: "https://example.com/login" },
        content: "Running sqlmap",
      }),
      makeMsg({
        id: "r2",
        role: "tool",
        kind: "tool_result",
        toolName: "sqlmap",
        toolCallId: "tc_b",
        content: "Connection refused by host",
        isError: true,
      }),
      makeMsg({ id: "n1", role: "system", kind: "notice", content: "Switched model to gpt-5.4" }),
      makeMsg({
        id: "e1",
        role: "system",
        kind: "error",
        content: "Provider error: 401 Unauthorized",
        isError: true,
      }),
      makeMsg({
        id: "a1",
        role: "assistant",
        kind: "text",
        content: "Admin panel returned 403; login probe failed.",
      }),
    ];

    const grouped = groupTranscriptMessages(messages);
    expect(countTranscriptItems(grouped)).toBe(6); // u1, 2 tools, n1, e1, a1

    // tools filter keeps only tool groups
    const toolsOnly = filterTranscriptEntries(grouped, { filter: "tools", query: "" });
    expect(toolsOnly).toHaveLength(1);
    expect(toolsOnly[0]?.kind).toBe("tool_group");
    expect((toolsOnly[0] as ToolRunGroup).items).toHaveLength(2);

    // errors filter keeps error messages AND tool groups filtered to errored items
    const errorsOnly = filterTranscriptEntries(grouped, { filter: "errors", query: "" });
    expect(errorsOnly).toHaveLength(2);
    expect(errorsOnly[0]?.kind).toBe("tool_group");
    const errGrp = errorsOnly[0] as ToolRunGroup;
    expect(errGrp.items).toHaveLength(1);
    expect(errGrp.items[0]?.toolName).toBe("sqlmap");
    expect(errGrp.toolNames).toEqual(["sqlmap"]);
    expect(errGrp.errorCount).toBe(1);
    expect(errorsOnly[1]).toMatchObject({ kind: "message", message: { id: "e1" } });

    // assistant filter keeps assistant text messages only
    const assistantOnly = filterTranscriptEntries(grouped, { filter: "assistant", query: "" });
    expect(assistantOnly).toHaveLength(1);
    expect(assistantOnly[0]).toMatchObject({ kind: "message", message: { id: "a1" } });

    // search matches serialized toolInput case-insensitively
    const adminSearch = filterTranscriptEntries(grouped, { filter: "all", query: "admin" });
    expect(countTranscriptItems(adminSearch)).toBe(3); // u1, riftor_http (not sqlmap), a1
    const adminToolGrp = adminSearch[1] as ToolRunGroup;
    expect(adminToolGrp.items).toHaveLength(1);
    expect(adminToolGrp.items[0]?.toolName).toBe("riftor_http");

    // search matches tool output content
    const forbiddenSearch = filterTranscriptEntries(grouped, { filter: "tools", query: "forbidden" });
    expect(forbiddenSearch).toHaveLength(1);
    expect((forbiddenSearch[0] as ToolRunGroup).items[0]?.id).toBe("c1");

    // search matches call content
    const callSearch = filterTranscriptEntries(grouped, { filter: "all", query: "running sqlmap" });
    expect(countTranscriptItems(callSearch)).toBe(1);
    expect((callSearch[0] as ToolRunGroup).items[0]?.toolName).toBe("sqlmap");
  });

  test("strips '.' and '...' assistant filler between tool calls so tool runs collapse cleanly", () => {
    const messages: SessionMessage[] = [
      makeMsg({
        id: "t1",
        role: "tool",
        kind: "tool_call",
        toolName: "bash",
        toolCallId: "tc1",
        content: "Running bash",
      }),
      makeMsg({
        id: "r1",
        role: "tool",
        kind: "tool_result",
        toolName: "bash",
        toolCallId: "tc1",
        content: "ok",
      }),
      makeMsg({ id: "stub1", role: "assistant", kind: "text", content: "." }),
      makeMsg({
        id: "t2",
        role: "tool",
        kind: "tool_call",
        toolName: "riftor_http",
        toolCallId: "tc2",
        content: "Running riftor_http",
      }),
      makeMsg({
        id: "r2",
        role: "tool",
        kind: "tool_result",
        toolName: "riftor_http",
        toolCallId: "tc2",
        content: "200 OK",
      }),
      makeMsg({ id: "stub2", role: "assistant", kind: "text", content: "..." }),
      makeMsg({ id: "real1", role: "assistant", kind: "text", content: "Tested login endpoint." }),
      makeMsg({
        id: "t3",
        role: "tool",
        kind: "tool_call",
        toolName: "nuclei",
        toolCallId: "tc3",
        content: "Running nuclei",
      }),
    ];

    const grouped = groupTranscriptMessages(messages);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]?.kind).toBe("tool_group");
    expect((grouped[0] as ToolRunGroup).items.map((i) => i.toolName)).toEqual([
      "bash",
      "riftor_http",
    ]);
    expect(grouped[1]).toMatchObject({ kind: "message", message: { id: "real1" } });
    expect(grouped[2]?.kind).toBe("tool_group");
    expect((grouped[2] as ToolRunGroup).items.map((i) => i.toolName)).toEqual(["nuclei"]);
  });
});
