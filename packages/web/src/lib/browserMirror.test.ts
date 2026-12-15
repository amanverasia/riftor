import { describe, expect, test } from "bun:test";
import type { BrowserContextSummary, BrowserInputEvent } from "@riftor/contracts";
import { InputQueue, repeatWhileVisible, sameBrowserContext } from "./browserMirror.ts";

const settle = () => new Promise((done) => setTimeout(done, 5));

class FakePage extends EventTarget {
  hidden = false;
  setHidden(hidden: boolean) {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function polling(intervalMs: number) {
  const page = new FakePage();
  const runs: Array<{ signal: AbortSignal; finish: () => void; fail: () => void }> = [];
  const loop = repeatWhileVisible(
    (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      runs.push({ signal, finish: resolve, fail: () => reject(new Error("offline")) });
      return promise;
    },
    intervalMs,
    page as unknown as Document,
  );
  return { page, runs, loop };
}

describe("repeatWhileVisible", () => {
  test("waits for a slow run instead of starting another", async () => {
    const { runs, loop } = polling(1);
    await settle();
    expect(runs).toHaveLength(1);
    runs[0]!.finish();
    await settle();
    expect(runs).toHaveLength(2);
    loop.stop();
  });

  test("keeps going after a failure", async () => {
    const { runs, loop } = polling(1);
    runs[0]!.fail();
    await settle();
    expect(runs).toHaveLength(2);
    loop.stop();
  });

  test("requests made during a run collapse into one that follows it", async () => {
    const { runs, loop } = polling(60_000);
    loop.now();
    loop.now();
    loop.now();
    expect(runs).toHaveLength(1);
    runs[0]!.finish();
    await settle();
    expect(runs).toHaveLength(2);
    runs[1]!.finish();
    await settle();
    expect(runs).toHaveLength(2);
    loop.stop();
  });

  test("does nothing in a hidden tab and catches up when it is shown", async () => {
    const { page, runs, loop } = polling(1);
    page.setHidden(true);
    runs[0]!.finish();
    await settle();
    loop.now();
    await settle();
    expect(runs).toHaveLength(1);
    page.setHidden(false);
    expect(runs).toHaveLength(2);
    loop.stop();
  });

  test("stopping aborts the run in flight and ignores the page afterwards", async () => {
    const { page, runs, loop } = polling(1);
    loop.stop();
    expect(runs[0]!.signal.aborted).toBe(true);
    runs[0]!.finish();
    await settle();
    page.setHidden(false);
    loop.now();
    expect(runs).toHaveLength(1);
  });
});

function inputQueue(send: (event: BrowserInputEvent) => Promise<void> = async () => {}) {
  const sent: BrowserInputEvent[] = [];
  const errors: unknown[] = [];
  const busy: boolean[] = [];
  const gesture = Promise.withResolvers<void>();
  const queue = new InputQueue(
    {
      send: (event) => {
        sent.push(event);
        return send(event);
      },
      onError: (error) => errors.push(error),
      onBusy: (value) => busy.push(value),
    },
    () => gesture.promise,
  );
  return { queue, sent, errors, busy, endGesture: gesture.resolve };
}

describe("InputQueue", () => {
  test("a wheel gesture becomes one request with the whole distance", async () => {
    const { queue, sent, busy, endGesture } = inputQueue();
    for (let i = 0; i < 40; i++) queue.push({ type: "scroll", x: i, y: 10, deltaX: 0.25, deltaY: 3 });
    expect(sent).toEqual([]);
    endGesture();
    await settle();
    expect(sent).toEqual([{ type: "scroll", x: 39, y: 10, deltaX: 10, deltaY: 120 }]);
    // Scrolling must not disable the navigation buttons.
    expect(busy).not.toContain(true);
  });

  test("keeps the order of scrolling, clicks and typing", async () => {
    const { queue, sent, endGesture } = inputQueue();
    queue.push({ type: "scroll", x: 0, y: 0, deltaX: 0, deltaY: 50 });
    queue.push({ type: "click", x: 5, y: 5 });
    queue.push({ type: "type", text: "a" });
    queue.push({ type: "type", text: "dmin" });
    queue.push({ type: "key", key: "Enter" });
    queue.push({ type: "type", text: "next" });
    endGesture();
    await settle();
    expect(sent.map((event) => ("text" in event ? event.text : event.type))).toEqual([
      "scroll",
      "click",
      "admin",
      "key",
      "next",
    ]);
  });

  test("never has two requests in flight, and reports being busy once", async () => {
    let inFlight = 0;
    let most = 0;
    const { queue, sent, busy } = inputQueue(async () => {
      most = Math.max(most, ++inFlight);
      await settle();
      inFlight--;
    });
    queue.push({ type: "back" });
    queue.push({ type: "reload" });
    await Bun.sleep(40);
    expect(sent).toHaveLength(2);
    expect(most).toBe(1);
    expect(busy).toEqual([true, true, false]);
  });

  test("a failure reports once, drops what depended on it and leaves the queue usable", async () => {
    let fail = true;
    const { queue, sent, errors, busy } = inputQueue(async () => {
      if (fail) throw new Error("context closed");
    });
    queue.push({ type: "click", x: 1, y: 1 });
    queue.push({ type: "type", text: "password" });
    await settle();
    expect(sent.map((event) => event.type)).toEqual(["click"]);
    expect(errors).toHaveLength(1);
    expect(busy.at(-1)).toBe(false);
    fail = false;
    queue.push({ type: "reload" });
    await settle();
    expect(sent.at(-1)).toEqual({ type: "reload" });
  });

  test("closing discards unsent input and stays silent about the request in flight", async () => {
    const request = Promise.withResolvers<void>();
    const { queue, sent, errors, busy } = inputQueue(() => request.promise);
    queue.push({ type: "click", x: 1, y: 1 });
    queue.push({ type: "type", text: "for the old page" });
    queue.close();
    queue.push({ type: "reload" });
    request.reject(new Error("aborted"));
    await settle();
    expect(sent.map((event) => event.type)).toEqual(["click"]);
    expect(errors).toEqual([]);
    expect(busy).toEqual([true]);
  });
});

test("a new frame alone doesn't count as a context change", () => {
  const context: BrowserContextSummary = {
    contextId: "ctx_1",
    machineId: "mch_local",
    engagementId: "eng_1",
    kind: "interactive",
    label: "Login",
    url: "https://app.example.test/",
    title: "Sign in",
    viewport: { width: 1280, height: 800 },
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    blockedCount: 0,
    hasFrame: true,
  };
  expect(sameBrowserContext(undefined, context)).toBe(false);
  expect(sameBrowserContext(context, { ...context, lastActivityAt: "2026-01-01T00:00:01.000Z" })).toBe(true);
  expect(sameBrowserContext(context, { ...context, blockedCount: 1 })).toBe(false);
  expect(sameBrowserContext(context, { ...context, title: "Dashboard" })).toBe(false);
});
