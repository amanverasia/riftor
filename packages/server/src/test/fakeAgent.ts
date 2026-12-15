import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A real process that speaks the agents' protocol. It notes who it is, asks for confirmation
// when it gets a prompt, and ends its turn once it's answered or aborted.
const SCRIPT = `#!${process.execPath}
const { RIFTOR_SESSION_ID, RIFTOR_SESSION_TOKEN } = process.env;
require("fs").writeFileSync(__dirname + "/" + RIFTOR_SESSION_ID, JSON.stringify({ pid: process.pid, token: RIFTOR_SESSION_TOKEN }));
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

/** Puts an agent called `omp` into `dir`. The processes it starts can be found by their session. */
export function installFakeAgent(dir: string) {
  const path = join(dir, "omp");
  writeFileSync(path, SCRIPT);
  chmodSync(path, 0o755);
  const of = (sessionId: string) =>
    JSON.parse(readFileSync(join(dir, sessionId), "utf8")) as { pid: number; token: string };
  return {
    path,
    of,
    isRunning(sessionId: string): boolean {
      try {
        return process.kill(of(sessionId).pid, 0);
      } catch {
        return false;
      }
    },
  };
}
