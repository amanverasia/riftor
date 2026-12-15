import { useState, useSyncExternalStore } from "react";

export function errorMessage(cause: unknown): string {
  if (cause instanceof DOMException && cause.name === "TimeoutError") return "The server did not respond in time.";
  return cause instanceof Error ? cause.message : String(cause);
}

interface AsyncActionState {
  readonly pending: ReadonlySet<string>;
  readonly errors: ReadonlyMap<string, string>;
}

/**
 * Runs requests started by a control, and keeps what that control has to show:
 * whether one is in flight and why the last one failed. Give each row of a list
 * its own key so rows don't block each other.
 */
export class AsyncAction {
  private state: AsyncActionState = { pending: new Set(), errors: new Map() };
  private readonly listeners = new Set<() => void>();

  readonly getState = (): AsyncActionState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Never rejects. Resolves to whether the action succeeded. Ignores a second
   * call for a key that is still running, so a double click sends one request.
   */
  readonly run = async (action: () => Promise<unknown>, key = ""): Promise<boolean> => {
    if (this.state.pending.has(key)) return false;
    this.update(key, { pending: true });
    try {
      await action();
      this.update(key, { pending: false });
      return true;
    } catch (cause) {
      this.update(key, { pending: false, error: errorMessage(cause) });
      return false;
    }
  };

  readonly clearError = (key = ""): void => {
    if (this.state.errors.has(key)) this.update(key, { pending: this.state.pending.has(key) });
  };

  private update(key: string, next: { pending: boolean; error?: string }): void {
    const pending = new Set(this.state.pending);
    const errors = new Map(this.state.errors);
    if (next.pending) pending.add(key);
    else pending.delete(key);
    if (next.error === undefined) errors.delete(key);
    else errors.set(key, next.error);
    this.state = { pending, errors };
    for (const listener of [...this.listeners]) listener();
  }
}

export function useAsyncAction() {
  const [action] = useState(() => new AsyncAction());
  const { pending, errors } = useSyncExternalStore(action.subscribe, action.getState);
  return {
    run: action.run,
    clearError: action.clearError,
    /** Whether any key is running. */
    busy: pending.size > 0,
    isBusy: (key: string) => pending.has(key),
    /** The last failure of an action run without a key. */
    error: errors.get(""),
    errorFor: (key: string) => errors.get(key),
  };
}
