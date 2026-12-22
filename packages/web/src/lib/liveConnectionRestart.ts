export type LiveConnectionRestartTrigger = "watchdog" | "visibility" | "online";

export interface LiveConnectionRestartInput {
  trigger: LiveConnectionRestartTrigger;
  /** When the open connection last proved it works; null while there is none. */
  heardAt: number | null;
  now: number;
  silenceLimitMs: number;
  /** Only consulted for the visibility trigger. */
  visibilityState?: string;
}

/**
 * Whether a wake-up signal should replace the live connection.
 *
 * The watchdog only replaces a socket that is open but silent: while the
 * connection is down, the retry backoff owns reconnecting. Returning to the
 * tab or regaining network is different — automatic retries may have run
 * out while the tab was hidden (background timers are throttled), so a down
 * connection restarts too. Hiding the tab never restarts anything.
 */
export function shouldRestartLiveConnection({
  trigger,
  heardAt,
  now,
  silenceLimitMs,
  visibilityState,
}: LiveConnectionRestartInput): boolean {
  if (trigger === "visibility" && visibilityState !== "visible") return false;
  if (heardAt === null) return trigger !== "watchdog";
  return now - heardAt > silenceLimitMs;
}
