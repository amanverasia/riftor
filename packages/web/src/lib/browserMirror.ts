import type { BrowserContextSummary, BrowserInputEvent } from "@riftor/contracts";

type PageVisibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/**
 * Run `task` now, and again `intervalMs` after each run finishes. Runs never
 * overlap, so a slow answer can't replace a newer one. Pauses in hidden tabs.
 */
export function repeatWhileVisible(
  task: (signal: AbortSignal) => Promise<void>,
  intervalMs: number,
  page: PageVisibility = document,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let runAgain = false;

  async function run(): Promise<void> {
    clearTimeout(timer);
    if (controller.signal.aborted || page.hidden) return;
    if (running) {
      runAgain = true;
      return;
    }
    running = true;
    do {
      runAgain = false;
      // A failed run is simply retried on the next one.
      await task(controller.signal).catch(() => {});
    } while (runAgain && !controller.signal.aborted);
    running = false;
    if (!controller.signal.aborted) timer = setTimeout(run, intervalMs);
  }

  page.addEventListener("visibilitychange", run);
  void run();
  return {
    /** Skip the wait. While a run is in progress, one more follows it. */
    now: () => void run(),
    stop() {
      controller.abort();
      clearTimeout(timer);
      page.removeEventListener("visibilitychange", run);
    },
  };
}

/** How long a wheel gesture collects before it is sent. */
const SCROLL_WINDOW_MS = 100;

function merge(waiting: BrowserInputEvent, next: BrowserInputEvent): BrowserInputEvent | null {
  if (waiting.type === "scroll" && next.type === "scroll") {
    return { ...next, deltaX: waiting.deltaX + next.deltaX, deltaY: waiting.deltaY + next.deltaY };
  }
  if (waiting.type === "type" && next.type === "type") return { type: "type", text: waiting.text + next.text };
  return null;
}

/**
 * Sends input to one browser context in the order it happened, one request at
 * a time. Scrolling and typing that pile up meanwhile are merged, so a trackpad
 * gesture takes a few requests instead of dozens.
 */
export class InputQueue {
  private waiting: BrowserInputEvent[] = [];
  private draining = false;
  private closed = false;

  constructor(
    private readonly handlers: {
      send: (event: BrowserInputEvent) => Promise<void>;
      onError: (error: unknown) => void;
      /** Whether something other than scrolling is being sent. */
      onBusy: (busy: boolean) => void;
    },
    private readonly pause: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  ) {}

  push(event: BrowserInputEvent): void {
    if (this.closed) return;
    const last = this.waiting.at(-1);
    const merged = last && merge(last, event);
    if (merged) this.waiting[this.waiting.length - 1] = merged;
    else this.waiting.push(event);
    if (!this.draining) void this.drain();
  }

  /** Forget what hasn't been sent. It was meant for a page no longer on screen. */
  close(): void {
    this.closed = true;
    this.waiting = [];
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.waiting.length > 0) {
        if (this.waiting.length === 1 && this.waiting[0]!.type === "scroll") await this.pause(SCROLL_WINDOW_MS);
        const event = this.waiting.shift();
        if (!event) break;
        this.handlers.onBusy(event.type !== "scroll");
        await this.handlers.send(event);
      }
    } catch (error) {
      // What follows assumed this one worked, for example typing after a click.
      this.waiting = [];
      if (!this.closed) this.handlers.onError(error);
    } finally {
      this.draining = false;
      if (!this.closed) this.handlers.onBusy(false);
    }
  }
}

/** Compares what the UI shows. `lastActivityAt` moves with every frame and isn't shown. */
export function sameBrowserContext(a: BrowserContextSummary | undefined, b: BrowserContextSummary): boolean {
  const shown = ({ lastActivityAt: _, ...rest }: BrowserContextSummary) => JSON.stringify(rest);
  return a !== undefined && shown(a) === shown(b);
}
