import { describe, expect, test } from "bun:test";
import { shouldRestartLiveConnection } from "./liveConnectionRestart.ts";

const NOW = 1_000_000;
const SILENCE_LIMIT_MS = 30_000;

describe("shouldRestartLiveConnection", () => {
  test("reconnects when a tab becomes visible after the connection dropped and retries ran out", () => {
    expect(
      shouldRestartLiveConnection({
        trigger: "visibility",
        visibilityState: "visible",
        heardAt: null,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(true);
  });

  test("hiding the tab never restarts, down or silent", () => {
    for (const heardAt of [null, NOW - SILENCE_LIMIT_MS - 1]) {
      expect(
        shouldRestartLiveConnection({
          trigger: "visibility",
          visibilityState: "hidden",
          heardAt,
          now: NOW,
          silenceLimitMs: SILENCE_LIMIT_MS,
        }),
      ).toBe(false);
    }
  });

  test("becoming visible replaces an open-but-silent socket", () => {
    expect(
      shouldRestartLiveConnection({
        trigger: "visibility",
        visibilityState: "visible",
        heardAt: NOW - SILENCE_LIMIT_MS - 1,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(true);
  });

  test("becoming visible leaves a healthy connection alone", () => {
    expect(
      shouldRestartLiveConnection({
        trigger: "visibility",
        visibilityState: "visible",
        heardAt: NOW - 1_000,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(false);
  });

  test("the watchdog only replaces a silent socket, never a down one", () => {
    expect(
      shouldRestartLiveConnection({
        trigger: "watchdog",
        heardAt: NOW - SILENCE_LIMIT_MS - 1,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(true);
    expect(
      shouldRestartLiveConnection({
        trigger: "watchdog",
        heardAt: null,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(false);
  });

  test("regaining network restarts a down or silent connection", () => {
    for (const heardAt of [null, NOW - SILENCE_LIMIT_MS - 1]) {
      expect(
        shouldRestartLiveConnection({
          trigger: "online",
          heardAt,
          now: NOW,
          silenceLimitMs: SILENCE_LIMIT_MS,
        }),
      ).toBe(true);
    }
    expect(
      shouldRestartLiveConnection({
        trigger: "online",
        heardAt: NOW - 1_000,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(false);
  });

  test("silence exactly at the limit does not restart yet", () => {
    expect(
      shouldRestartLiveConnection({
        trigger: "watchdog",
        heardAt: NOW - SILENCE_LIMIT_MS,
        now: NOW,
        silenceLimitMs: SILENCE_LIMIT_MS,
      }),
    ).toBe(false);
  });
});
