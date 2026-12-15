import { describe, expect, test } from "bun:test";
import type { SessionMessage } from "@riftor/contracts";
import { type TranscriptWindow, withEarlierPage, withMessage, withNewestPage, withoutOldest } from "./useTranscript.ts";

function message(seq: number): SessionMessage {
  return {
    id: `m${seq}`, sessionId: "ses_1", seq, role: "assistant", kind: "text", content: `message ${seq}`,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const messages = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
const holding = (held: SessionMessage[], nextBefore?: number): TranscriptWindow => ({ messages: held, nextBefore });
const seqs = (held: TranscriptWindow) => held.messages.map((m) => m.seq);

describe("transcript window", () => {
  test("a live message is added once, whether a page or the socket brought it first", () => {
    const held = withMessage(holding(messages(1, 2)), message(3));
    expect(seqs(held)).toEqual([1, 2, 3]);
    expect(withMessage(held, message(3))).toBe(held);
    expect(withMessage(held, message(2))).toBe(held);
  });

  test("the first page keeps a message that arrived while it was loading", () => {
    const held = withNewestPage(holding([message(6)]), { messages: messages(3, 5), nextBefore: 3 });
    expect(seqs(held)).toEqual([3, 4, 5, 6]);
    expect(held.nextBefore).toBe(3);
  });

  test("catching up fills a gap in what was held, and keeps earlier messages that were loaded", () => {
    const held = withNewestPage(
      holding([...messages(11, 40), message(44)], 11),
      { messages: messages(34, 43), nextBefore: 34 },
    );
    expect(seqs(held)).toEqual(messages(11, 44).map((m) => m.seq));
    expect(held.nextBefore).toBe(11);
  });

  test("messages that connect exactly to the newest page are kept", () => {
    const held = withNewestPage(holding(messages(1, 5)), { messages: messages(6, 8), nextBefore: 6 });
    expect(seqs(held)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(held.nextBefore).toBeUndefined();
  });

  test("starts over from the newest page when more was missed than it holds", () => {
    const held = withNewestPage(holding(messages(1, 5)), { messages: messages(7, 9), nextBefore: 7 });
    expect(seqs(held)).toEqual([7, 8, 9]);
    expect(held.nextBefore).toBe(7);
  });

  test("an empty page leaves live messages alone", () => {
    const held = holding(messages(1, 2));
    expect(withNewestPage(held, { messages: [] })).toBe(held);
  });

  test("an earlier page goes in front, unless the window has moved since it was requested", () => {
    const held = holding(messages(5, 8), 5);
    const page = { messages: messages(3, 4), nextBefore: 3 };
    expect(seqs(withEarlierPage(held, page, 5))).toEqual([3, 4, 5, 6, 7, 8]);
    expect(withEarlierPage(held, page, 5).nextBefore).toBe(3);
    expect(withEarlierPage({ ...held, nextBefore: 7 }, page, 5)).toEqual({ ...held, nextBefore: 7 });
  });

  test("a very long transcript drops its oldest messages and can load them again", () => {
    const held = holding(messages(1, 10));
    expect(withoutOldest(held, 10, 6)).toBe(held);
    const trimmed = withoutOldest(withMessage(held, message(11)), 10, 6);
    expect(seqs(trimmed)).toEqual([6, 7, 8, 9, 10, 11]);
    expect(seqs(withEarlierPage(trimmed, { messages: messages(1, 5) }, trimmed.nextBefore!))).toEqual(
      messages(1, 11).map((m) => m.seq),
    );
  });
});
