import { describe, expect, test } from "bun:test";
import { LiveDeltaStore } from "./liveDeltas.ts";

/** A store whose frames are run by hand. */
function setup() {
  const frames: Array<() => void> = [];
  const store = new LiveDeltaStore((flush) => frames.push(flush));
  const renders: string[] = [];
  const watch = (sessionId: string) => store.subscribe(sessionId, () => renders.push(sessionId));
  const nextFrame = () => {
    for (const flush of frames.splice(0)) flush();
  };
  return { store, frames, renders, watch, nextFrame };
}

describe("LiveDeltaStore", () => {
  test("publishes every token of a frame together, keeping text and thinking apart", () => {
    const { store, frames, renders, watch, nextFrame } = setup();
    watch("a");
    for (const delta of ["Port ", "443 ", "open"]) store.append("a", "text", delta);
    store.append("a", "thinking", "check TLS");
    expect(frames).toHaveLength(1);
    expect(store.get("a")).toBeUndefined();
    expect(renders).toEqual([]);

    nextFrame();
    expect(store.get("a")).toEqual({ text: "Port 443 open", thinking: "check TLS" });
    expect(renders).toEqual(["a"]);

    store.append("a", "text", " now");
    nextFrame();
    expect(store.get("a")?.text).toBe("Port 443 open now");
  });

  test("notifies only the session that received output", () => {
    const { store, renders, watch, nextFrame } = setup();
    watch("a");
    watch("b");
    store.append("b", "text", "x");
    nextFrame();
    expect(renders).toEqual(["b"]);
  });

  test("a message that lands before the next frame discards the tokens it contains", () => {
    const { store, renders, watch, nextFrame } = setup();
    watch("a");
    store.append("a", "text", "final answer");
    store.clear("a");
    nextFrame();
    expect(store.get("a")).toBeUndefined();
    expect(renders).toEqual([]);
  });

  test("output survives while a turn runs or waits for approval, and goes when it ends", () => {
    const { store, nextFrame } = setup();
    for (const status of ["idle", "stopped", "settled", "archived", "error"] as const) {
      store.append("a", "thinking", "half a thought");
      nextFrame();
      for (const running of ["starting", "working", "blocked"] as const) store.settle({ id: "a", status: running });
      expect(store.get("a")).toBeDefined();
      store.settle({ id: "a", status });
      expect(store.get("a")).toBeUndefined();
    }
  });

  test("reconnecting drops turns that ended or disappeared while offline", () => {
    const { store, nextFrame } = setup();
    for (const id of ["running", "finished", "deleted"]) store.append(id, "text", id);
    nextFrame();
    store.append("buffered", "text", "never published");
    store.reconcile([
      { id: "running", status: "working" },
      { id: "finished", status: "idle" },
    ]);
    nextFrame();
    expect(store.get("running")?.text).toBe("running");
    for (const id of ["finished", "deleted", "buffered"]) expect(store.get(id)).toBeUndefined();
  });

  test("an unsubscribed view is never called again", () => {
    const { store, renders, watch, nextFrame } = setup();
    const stop = watch("a");
    stop();
    stop();
    watch("a");
    store.append("a", "text", "x");
    nextFrame();
    expect(renders).toEqual(["a"]);
  });
});
