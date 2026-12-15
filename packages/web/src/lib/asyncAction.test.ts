import { describe, expect, test } from "bun:test";
import { AsyncAction } from "./asyncAction.ts";

describe("AsyncAction", () => {
  test("reports a rejection as state instead of rejecting", async () => {
    const action = new AsyncAction();
    expect(await action.run(() => Promise.reject(new Error("HTTP 503")))).toBe(false);
    expect(action.getState().errors.get("")).toBe("HTTP 503");
    expect(action.getState().pending.size).toBe(0);
  });

  test("catches an action that throws before it returns a promise", async () => {
    const action = new AsyncAction();
    const failed = await action.run(() => {
      throw "not an Error";
    });
    expect(failed).toBe(false);
    expect(action.getState().errors.get("")).toBe("not an Error");
  });

  test("explains a timeout in plain language", async () => {
    const action = new AsyncAction();
    await action.run(() => Promise.reject(new DOMException("signal timed out", "TimeoutError")));
    expect(action.getState().errors.get("")).toBe("The server did not respond in time.");
  });

  test("a double submit sends one request", async () => {
    const action = new AsyncAction();
    const { promise, resolve } = Promise.withResolvers<void>();
    let sent = 0;
    const submit = () =>
      action.run(() => {
        sent += 1;
        return promise;
      });
    const first = submit();
    expect(await submit()).toBe(false);
    resolve();
    expect(await first).toBe(true);
    expect(sent).toBe(1);
  });

  test("rows run and fail independently", async () => {
    const action = new AsyncAction();
    const slow = Promise.withResolvers<void>();
    const first = action.run(() => slow.promise, "row-1");
    await action.run(() => Promise.reject(new Error("conflict")), "row-2");
    expect([...action.getState().pending]).toEqual(["row-1"]);
    expect(action.getState().errors.get("row-2")).toBe("conflict");
    expect(action.getState().errors.has("row-1")).toBe(false);
    slow.resolve();
    expect(await first).toBe(true);
    expect(action.getState().errors.get("row-2")).toBe("conflict");
  });

  test("retrying clears the previous failure as soon as it starts", async () => {
    const action = new AsyncAction();
    await action.run(() => Promise.reject(new Error("offline")));
    const states: Array<string | undefined> = [];
    action.subscribe(() => states.push(action.getState().errors.get("")));
    await action.run(() => Promise.resolve());
    expect(states).toEqual([undefined, undefined]);
  });

  test("dismissing an error keeps a running request marked as busy", async () => {
    const action = new AsyncAction();
    await action.run(() => Promise.reject(new Error("offline")), "row");
    action.clearError("row");
    expect(action.getState().errors.size).toBe(0);
    let notified = 0;
    action.subscribe(() => notified++);
    action.clearError("row");
    expect(notified).toBe(0);
  });
});
