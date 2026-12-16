import { spawn } from "node:child_process";

/** How long a command gets to end by itself after it was asked to. */
const KILL_AFTER_MS = 3_000;

export interface ShellResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

/**
 * Runs a command in bash. Unlike `pi.exec`, it also ends everything that the command has started,
 * and tells if it ran out of time.
 */
export function runShell(
  command: string,
  { signal, timeoutMs }: { signal?: AbortSignal | undefined; timeoutMs: number },
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // In a process group of its own, so that one signal reaches all of it.
    const child = spawn("bash", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const result: ShellResult = { stdout: "", stderr: "", code: null, timedOut: false };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].setEncoding("utf8").on("data", (chunk: string) => {
        result[stream] += chunk;
      });
    }

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const sendSignal = (name: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, name);
      } catch {
        // It has ended.
      }
    };
    const stop = () => {
      sendSignal("SIGTERM");
      killTimer ??= setTimeout(sendSignal, KILL_AFTER_MS, "SIGKILL");
    };
    const timer = setTimeout(() => {
      result.timedOut = true;
      stop();
    }, timeoutMs);
    signal?.addEventListener("abort", stop);

    const finish = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", stop);
    };
    child.on("error", (error) => {
      finish();
      reject(error);
    });
    child.on("close", (code) => {
      finish();
      resolve({ ...result, code });
    });
  });
}
