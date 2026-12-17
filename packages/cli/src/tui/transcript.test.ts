import { describe, expect, test } from "bun:test";
import { clockTime } from "./select.ts";
import { makeMessage } from "./testFixtures.ts";
import { liveLines, messageLines, toolSummary, transcriptLineCount, transcriptTail } from "./transcript.ts";

const TIME = clockTime(makeMessage().createdAt);

/** The lines of a message as `tone|text`, to compare at a glance. */
function shown(...args: Parameters<typeof messageLines>): string[] {
  return messageLines(...args).map((line) => `${line.tone}|${line.text}`);
}

describe("toolSummary", () => {
  test("says what each Riftor tool does", () => {
    expect(toolSummary("bash", { command: "nmap -sV api.acme-shop.test" })).toBe("nmap -sV api.acme-shop.test");
    expect(toolSummary("riftor_http", { url: "https://api.acme-shop.test/" })).toBe("GET https://api.acme-shop.test/");
    expect(toolSummary("riftor_probe", { vulnClass: "sqli", param: "q", intrusive: true, url: "https://a.test/s" })).toBe(
      "vulnClass=sqli param=q intrusive=true https://a.test/s",
    );
    expect(toolSummary("riftor_recon", { task: "subdomains", target: "acme-shop.test" })).toBe("task=subdomains target=acme-shop.test");
    expect(toolSummary("riftor_finding", { action: "create", title: "IDOR", severity: "high" })).toBe('create "IDOR" high');
    expect(toolSummary("riftor_delegate", { role: "tester", task: "Test search" })).toBe('role=tester "Test search"');
    expect(toolSummary("riftor_sessions", { action: "message", sessionId: "ses_2", message: "Stop" })).toBe('message "ses_2" "Stop"');
    expect(toolSummary("riftor_browser", { action: "click", selector: "#login" })).toBe("click #login");
  });

  test("other tools list their simple arguments", () => {
    expect(toolSummary("read", { path: "/tmp/a b.txt", limit: 20, all: false, nested: { x: 1 } })).toBe('path="/tmp/a b.txt" limit=20 all=false');
    expect(toolSummary("write", { content: "x".repeat(100) })).toBe(`content=${"x".repeat(39)}…`);
  });

  test("falls back to the call's content, on one safe line", () => {
    expect(toolSummary("custom", undefined, "do\nthis\x1b[2J")).toBe("do ↵ this\\u001b[2J");
    expect(toolSummary("bash", {})).toBe("");
  });
});

describe("messageLines", () => {
  test("prompts, replies and tool calls each have their own look", () => {
    expect(shown(makeMessage({ role: "user", content: "Test the search endpoint for injection" }), 20)).toEqual([
      "prompt|» Test the search",
      "prompt|  endpoint for",
      "prompt|  injection",
    ]);
    expect(shown(makeMessage({ content: "Done." }), 40)).toEqual(["text|Done."]);
    expect(shown(makeMessage({ kind: "tool_call", content: "", toolName: "bash", toolInput: { command: "id" } }), 40)).toEqual(["tool|› bash id"]);
    expect(shown(makeMessage({ kind: "thinking", content: "Maybe\nthe sort param" }), 40)).toEqual(["thinking|thinking · Maybe ↵ the sort param"]);
    expect(shown(makeMessage({ role: "system", kind: "notice", content: "Model changed" }), 40)).toEqual(["dim|· Model changed"]);
    expect(shown(makeMessage({ role: "system", kind: "error", content: "Provider refused" }), 40)).toEqual(["fail|! Provider refused"]);
    expect(shown(makeMessage({ role: "system", content: "Resumed" }), 40)).toEqual(["dim|· Resumed"]);
  });

  test("only the first line of a message has its time", () => {
    const lines = messageLines(makeMessage({ role: "user", content: "one two three four" }), 8);
    expect(lines.map((l) => l.time)).toEqual([TIME, "", "", ""]);
  });

  test("tool results show their first lines, and how many more there are", () => {
    const result = makeMessage({ role: "tool", kind: "tool_result", content: "HTTP/1.1 200 OK\n\ncontent-type: json\n\n{}\nmore" });
    expect(shown(result, 40)).toEqual(["result|‹ HTTP/1.1 200 OK", "result|  content-type: json", "dim|  … 2 more lines"]);
    expect(shown(makeMessage({ role: "tool", kind: "tool_result", content: "a\nb\nc" }), 40).at(-1)).toBe("dim|  … 1 more line");
    expect(shown(makeMessage({ role: "tool", kind: "tool_result", content: "  " }), 40)).toEqual(["result|‹ done"]);
    expect(shown(makeMessage({ role: "tool", kind: "tool_result", content: "", isError: true }), 40)).toEqual(["fail|‹ failed"]);
    expect(shown(makeMessage({ role: "tool", kind: "tool_result", content: "x".repeat(60), isError: true }), 20)).toEqual([`fail|‹ ${"x".repeat(17)}…`]);
  });

  test("long messages are cut, and filler isn't shown", () => {
    const call = makeMessage({ kind: "tool_call", content: "", toolName: "bash", toolInput: { command: "a ".repeat(40) } });
    expect(shown(call, 12)).toEqual(["tool|› bash a a a", "tool|  a a a a a", "tool|  a a a a a", "dim|  … 6 more lines"]);
    expect(messageLines(makeMessage({ content: " … " }), 40)).toEqual([]);
  });

  test("a message is laid out once per width", () => {
    const message = makeMessage();
    expect(messageLines(message, 30)).toBe(messageLines(message, 30));
    expect(messageLines(message, 31)).not.toBe(messageLines(message, 30));
  });
});

describe("transcriptTail", () => {
  const messages = [1, 2, 3, 4].map((seq) => makeMessage({ seq, content: `message ${seq}` }));

  test("shows the newest lines, and scrolls up from the end", () => {
    expect(transcriptTail(messages, undefined, 40, 2).lines.map((l) => l.text)).toEqual(["message 3", "message 4"]);
    expect(transcriptTail(messages, undefined, 40, 2)).toMatchObject({ more: true });
    expect(transcriptTail(messages, undefined, 40, 2, 1).lines.map((l) => l.text)).toEqual(["message 2", "message 3"]);
    expect(transcriptTail(messages, undefined, 40, 10)).toMatchObject({ more: false });
    expect(transcriptTail(messages, undefined, 40, 2, 99).lines).toEqual([]);
  });

  test("what the agent writes right now comes last, with a cursor", () => {
    const tail = transcriptTail(messages, { text: "Checking the sort", thinking: "" }, 40, 2);
    expect(tail.lines.map((l) => `${l.tone}|${l.text}`)).toEqual(["text|message 4", "live|Checking the sort ▌"]);
    expect(liveLines({ text: "", thinking: "hmm" }, 40)).toEqual([{ time: "", text: "thinking…", tone: "thinking" }]);
    expect(liveLines({ text: "", thinking: "" }, 40)).toEqual([]);
    expect(liveLines(undefined, 40)).toEqual([]);
    expect(transcriptLineCount(messages, { text: "x", thinking: "" }, 40)).toBe(5);
  });
});
