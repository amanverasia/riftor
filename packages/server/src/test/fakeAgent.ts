import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A real process that speaks the agents' protocol. It starts two commands, notes who they all are,
// asks for confirmation when it gets a prompt, and ends its turn once it's answered or aborted.
const SCRIPT = `#!${process.execPath}
const { RIFTOR_SESSION_ID, RIFTOR_SESSION_TOKEN } = process.env;
// One that still descends from the agent, and one whose shell has ended. They use Bun, because
// macOS doesn't show the environment of its own programs.
const command = [process.execPath, "-e", "setTimeout(() => {}, 60_000)"];
const running = Bun.spawn(command, { detached: true, stdio: ["ignore", "ignore", "ignore"] }).pid;
const shell = Bun.spawnSync(["sh", "-c", '"$@" > /dev/null 2>&1 & echo $!', "sh", ...command], { detached: true });
const background = Number(shell.stdout.toString());
require("fs").writeFileSync(
  __dirname + "/" + RIFTOR_SESSION_ID,
  JSON.stringify({ pid: process.pid, args: process.argv.slice(2), commands: [running, background], token: RIFTOR_SESSION_TOKEN }),
);
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let waiting = false;
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "extension_ui_response") {
    waiting = false;
    return send({ type: "agent_end", messages: [] });
  }
  // Like a real agent, it doesn't notice an abort while it waits for an answer.
  if (message.type === "abort" && waiting) return;
  send({ id: message.id, type: "response", command: message.type, success: true, data: {} });
  if (message.type !== "prompt") return;
  waiting = true;
  send({ type: "agent_start" });
  send({ type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "Run nmap?", message: "nmap acme.test" });
});
`;

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Puts an agent called `omp` into `dir`. The processes it starts can be found by their session. */
export function installFakeAgent(dir: string) {
  const path = join(dir, "omp");
  writeFileSync(path, SCRIPT);
  chmodSync(path, 0o755);
  const of = (sessionId: string) =>
    JSON.parse(readFileSync(join(dir, sessionId), "utf8")) as {
      pid: number; args: string[]; commands: number[]; token: string;
    };
  return {
    path,
    of,
    isRunning: (sessionId: string): boolean => isAlive(of(sessionId).pid),
    /** How many of the commands that it started are still running. */
    runningCommands: (sessionId: string): number => of(sessionId).commands.filter(isAlive).length,
  };
}
