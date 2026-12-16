import { describe, expect, test } from "bun:test";
import { runShell } from "./shell.ts";

const MINUTE = 60_000;

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Waits for the process whose id is the first thing in the output. */
async function ended(output: string): Promise<void> {
  const pid = Number.parseInt(output, 10);
  expect(pid).toBeGreaterThan(1);
  while (isRunning(pid)) await Bun.sleep(10);
}

describe("runShell", () => {
  test("returns what a command printed, and how it ended", async () => {
    expect(await runShell("echo über; echo oops >&2; exit 3", { timeoutMs: MINUTE })).toEqual({
      stdout: "über\n", stderr: "oops\n", code: 3, timedOut: false,
    });
  });

  // `bash` waits for `sleep` here, so ending only `bash` would leave `sleep` running.
  test("a command that takes too long ends with everything it has started", async () => {
    const result = await runShell("sleep 60 & echo $!; wait; echo done", { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.stdout).not.toContain("done");
    await ended(result.stdout);
  });

  test("an aborted command ends in the same way, even if it ignores SIGTERM", async () => {
    const turn = new AbortController();
    const running = runShell("trap '' TERM; sleep 60 & echo $!; wait; wait", { signal: turn.signal, timeoutMs: MINUTE });
    setTimeout(() => turn.abort(), 100);
    const result = await running;
    expect(result.timedOut).toBe(false);
    await ended(result.stdout);
  });

  test("nothing starts in a turn that was already aborted", async () => {
    await expect(runShell("echo hi", { signal: AbortSignal.abort(), timeoutMs: MINUTE })).rejects.toThrow("abort");
  });
});
