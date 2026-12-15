import type { SessionMessage, SessionMessagePage } from "@riftor/contracts";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { apiFetch } from "../api.ts";
import { errorMessage } from "./asyncAction.ts";

/** Above this many messages the oldest are dropped, down to `KEEP_MESSAGES`. They can be loaded again. */
const MAX_MESSAGES = 1_000;
const KEEP_MESSAGES = 600;
const LOAD_TIMEOUT_MS = 30_000;

/** The part of a transcript the browser holds: consecutive messages, oldest first. */
export interface TranscriptWindow {
  messages: SessionMessage[];
  /** Loads the messages before these. Undefined when these start at the beginning. */
  nextBefore?: number | undefined;
}

/** Add a live message, unless a page already brought it. */
export function withMessage<T extends TranscriptWindow>(held: T, message: SessionMessage): T {
  const last = held.messages.at(-1);
  return last && message.seq <= last.seq ? held : { ...held, messages: [...held.messages, message] };
}

/** Catch up with the newest page, keeping live messages that arrived while it was loading. */
export function withNewestPage<T extends TranscriptWindow>(held: T, page: SessionMessagePage): T {
  const first = page.messages[0];
  const last = page.messages.at(-1);
  if (!first || !last) return held;
  const older = held.messages.filter((m) => m.seq < first.seq);
  const newer = held.messages.filter((m) => m.seq > last.seq);
  if (older.at(-1)?.seq === first.seq - 1) {
    return { ...held, messages: [...older, ...page.messages, ...newer] };
  }
  // More was missed than fits a page. Don't show both parts as if nothing were in between.
  return { ...held, messages: [...page.messages, ...newer], nextBefore: page.nextBefore };
}

/** Put the page from before `before` in front. Ignored if the window has moved since it was requested. */
export function withEarlierPage<T extends TranscriptWindow>(held: T, page: SessionMessagePage, before: number): T {
  if (held.nextBefore !== before) return held;
  return { ...held, messages: [...page.messages, ...held.messages], nextBefore: page.nextBefore };
}

export function withoutOldest<T extends TranscriptWindow>(held: T, max = MAX_MESSAGES, keep = KEEP_MESSAGES): T {
  if (held.messages.length <= max) return held;
  const messages = held.messages.slice(-keep);
  return { ...held, messages, nextBefore: messages[0]!.seq };
}

interface TranscriptState extends TranscriptWindow {
  sessionId: string | null;
  loading: boolean;
  error: string | null;
}

const EMPTY: TranscriptState = { sessionId: null, messages: [], loading: false, error: null };

function messagesPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/messages`;
}

/**
 * The transcript of `sessionId`, one page at a time. Follows live messages only
 * while `visible`, and catches up when it becomes visible again.
 */
export function useTranscript(sessionId: string | null, visible: boolean) {
  const [state, setState] = useState(EMPTY);
  const [refreshCount, refresh] = useReducer((count: number) => count + 1, 0);
  const latestSessionId = useRef(sessionId);
  latestSessionId.current = sessionId;

  useEffect(() => {
    if (!sessionId || !visible) return;
    const controller = new AbortController();
    const settle = (change: (prev: TranscriptState) => TranscriptState) => {
      if (!controller.signal.aborted) setState((prev) => ({ ...change(prev), loading: false }));
    };
    setState((prev) => {
      const held = prev.sessionId === sessionId ? prev : { ...EMPTY, sessionId };
      return { ...held, loading: held.messages.length === 0, error: null };
    });
    apiFetch<SessionMessagePage>(messagesPath(sessionId), { signal: controller.signal })
      .then((page) => settle((prev) => withNewestPage(prev, page)))
      .catch((cause) => settle((prev) => ({ ...prev, error: errorMessage(cause) })));
    return () => controller.abort();
  }, [sessionId, visible, refreshCount]);

  // Never show one session's messages while another is being opened.
  const { messages, loading, error, nextBefore } =
    state.sessionId === sessionId ? state : { ...EMPTY, loading: sessionId !== null };

  /** Rejects when the request fails. `beforeShowing` runs just before the messages are added. */
  const loadEarlier = useCallback(
    async (beforeShowing: () => void) => {
      if (!sessionId || nextBefore === undefined) return;
      const page = await apiFetch<SessionMessagePage>(`${messagesPath(sessionId)}?before=${nextBefore}`, {
        signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
      });
      if (latestSessionId.current !== sessionId) return;
      beforeShowing();
      setState((prev) => (prev.sessionId === sessionId ? withEarlierPage(prev, page, nextBefore) : prev));
    },
    [sessionId, nextBefore],
  );

  /** Keep a long-running transcript from growing forever. Call only while nobody is reading its start. */
  const trim = useCallback(() => setState((prev) => withoutOldest(prev)), []);

  const transcript = useMemo(
    () => ({ messages, loading, error, hasEarlier: nextBefore !== undefined, loadEarlier, trim, refresh }),
    [messages, loading, error, nextBefore, loadEarlier, trim],
  );

  function receive(message: SessionMessage) {
    if (visible) setState((prev) => (prev.sessionId === message.sessionId ? withMessage(prev, message) : prev));
  }

  return { transcript, receive, refresh };
}

export type Transcript = ReturnType<typeof useTranscript>["transcript"];
