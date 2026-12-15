import type { AgentSession, SessionStatus } from "@riftor/contracts";
import { useCallback, useSyncExternalStore } from "react";

export interface LiveDelta {
  text: string;
  thinking: string;
}

const TURN_IN_PROGRESS: ReadonlySet<SessionStatus> = new Set(["starting", "working", "blocked"]);

/**
 * Output streamed by turns that haven't finished yet. It lives outside React
 * state so a token re-renders only the components that display it, and reaches
 * them at most once per frame. Create one per sign-in: the text is private.
 */
export class LiveDeltaStore {
  private readonly published = new Map<string, LiveDelta>();
  private readonly incoming = new Map<string, LiveDelta>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private flushScheduled = false;

  constructor(
    private readonly schedule: (flush: () => void) => void = (flush) => requestAnimationFrame(flush),
  ) {}

  get(sessionId: string): LiveDelta | undefined {
    return this.published.get(sessionId);
  }

  append(sessionId: string, kind: keyof LiveDelta, delta: string): void {
    const pending = this.incoming.get(sessionId) ?? { text: "", thinking: "" };
    pending[kind] += delta;
    this.incoming.set(sessionId, pending);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.schedule(() => this.flush());
  }

  /** Forget a turn's output once its message has arrived or the turn has ended. */
  clear(sessionId: string): void {
    this.incoming.delete(sessionId);
    if (this.published.delete(sessionId)) this.notify(sessionId);
  }

  /** Clear the session unless its turn is still running. */
  settle(session: Pick<AgentSession, "id" | "status">): void {
    if (!TURN_IN_PROGRESS.has(session.status)) this.clear(session.id);
  }

  /** After a reconnect: drop turns that ended, or whose session went away, while offline. */
  reconcile(sessions: ReadonlyArray<Pick<AgentSession, "id" | "status">>): void {
    const running = new Set(sessions.filter((s) => TURN_IN_PROGRESS.has(s.status)).map((s) => s.id));
    for (const sessionId of new Set([...this.published.keys(), ...this.incoming.keys()])) {
      if (!running.has(sessionId)) this.clear(sessionId);
    }
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.listeners.get(sessionId) === listeners) this.listeners.delete(sessionId);
    };
  }

  private flush(): void {
    this.flushScheduled = false;
    const batch = [...this.incoming];
    this.incoming.clear();
    for (const [sessionId, delta] of batch) {
      const current = this.published.get(sessionId);
      this.published.set(sessionId, {
        text: (current?.text ?? "") + delta.text,
        thinking: (current?.thinking ?? "") + delta.thinking,
      });
      this.notify(sessionId);
    }
  }

  private notify(sessionId: string): void {
    for (const listener of [...(this.listeners.get(sessionId) ?? [])]) listener();
  }
}

/**
 * Subscribe to one session's live output. `select` must return a primitive or
 * the stored entry itself; the component re-renders only when that changes.
 */
export function useLiveDelta<T>(
  store: LiveDeltaStore,
  sessionId: string,
  select: (delta: LiveDelta | undefined) => T,
): T {
  const subscribe = useCallback((listener: () => void) => store.subscribe(sessionId, listener), [store, sessionId]);
  return useSyncExternalStore(subscribe, () => select(store.get(sessionId)));
}
