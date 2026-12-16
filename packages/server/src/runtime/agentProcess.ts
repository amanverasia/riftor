import { existsSync } from "node:fs";
import { ExpectedError } from "../expectedError.ts";

/** How long a stopped agent and its commands get to end by themselves. */
const KILL_AFTER_MS = 3_000;

/** What an agent wrote longer ago than this has nothing to do with how it ended. */
const REASON_MAX_AGE_MS = 5_000;

export interface AgentProcessOptions {
  command: string;
  args: string[];
  cwd?: string | undefined;
  env?: Record<string, string | undefined>;
  /** What it gets to read before anything else. */
  input?: string | undefined;
}

export type AgentProcess = ReturnType<typeof startAgentProcess>;

/** Starts an agent that is controlled through its standard input and output. */
export function startAgentProcess({ command, args, cwd, env = process.env, input }: AgentProcessOptions) {
  try {
    const agent = Bun.spawn([command, ...args], {
      ...(cwd ? { cwd } : {}),
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      // In its own group, so that Ctrl+C in Riftor's terminal doesn't end it before stopAgentProcess does.
      detached: true,
    });
    if (input) void agent.stdin.write(input);
    return agent;
  } catch (error) {
    // Without the directory, the system says that the program is missing.
    if (cwd && !existsSync(cwd)) throw new ExpectedError(`Working directory not found: ${cwd}`, 502);
    throw new ExpectedError(error instanceof Error ? error.message : String(error), 502);
  }
}

/** The text in one line, without its middle if it's long. */
function shorten(text: string): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length <= 400 ? line : `${line.slice(0, 200)} … ${line.slice(-200)}`;
}

/**
 * Passes on what an agent writes to stderr until it ends. The message then says how it ended,
 * with the last thing it wrote, because that's usually the reason.
 */
export async function watchAgentProcess(
  agent: AgentProcess,
  onStderr: ((text: string) => void) | undefined,
): Promise<{ code: number; message: string }> {
  const isRecent = () => Date.now() - writtenAt < REASON_MAX_AGE_MS;
  let lastText = "";
  let writtenAt = 0;
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of agent.stderr) {
      const text = decoder.decode(chunk, { stream: true });
      if (!text.trim()) continue;
      onStderr?.(text);
      lastText = ((isRecent() ? lastText : "") + text).slice(-4_000);
      writtenAt = Date.now();
    }
  })().catch(() => {});

  const code = await agent.exited;
  // Some of it may still be on its way. Don't wait for the end, because a command that the agent
  // left behind can keep stderr open.
  await Promise.race([reading, Bun.sleep(200)]);
  const reason = isRecent() ? shorten(lastText) : "";
  return { code, message: `The agent exited with code ${code}${reason && `: ${reason}`}` };
}

interface RunningProcess {
  pid: number;
  parent: number;
  /** The process that leads its group, which is usually the shell that started it. */
  group: number;
  /** Whether it inherited the environment of the session's agent. */
  fromSession: boolean;
}

function listProcesses(sessionId: string | undefined): RunningProcess[] {
  const marker = sessionId ? `RIFTOR_SESSION_ID=${sessionId}` : null;
  // Adds the environment to the command, as far as this user may see it.
  const withEnvironment = process.platform === "darwin" ? "-E" : "e";
  try {
    const columns = ["pid=", "ppid=", "pgid=", "command="].flatMap((column) => ["-o", column]);
    const { stdout } = Bun.spawnSync(["ps", "-A", "-ww", ...columns, withEnvironment]);
    return [...stdout.toString().matchAll(/^ *(\d+) +(\d+) +(\d+) (.*)$/gm)].map(([, pid, parent, group, command]) => ({
      pid: Number(pid),
      parent: Number(parent),
      group: Number(group),
      fromSession: marker !== null && command!.includes(marker),
    }));
  } catch {
    return []; // Without `ps`, only the agent's own group is known.
  }
}

/** The process groups of an agent and of everything it started. */
function groupsOf(agentPid: number, sessionId: string | undefined): Set<number> {
  const processes = listProcesses(sessionId);
  const running = new Set(processes.map(({ pid }) => pid));
  const family = new Set([agentPid]);
  for (const parent of family) {
    for (const child of processes) if (child.parent === parent) family.add(child.pid);
  }
  const groups = new Set([agentPid]);
  for (const { pid, group, fromSession } of processes) {
    // A command in the background outlives its shell, and then no longer descends from the agent.
    // One that left the shell's group is spared: the user may share it, like a `tmux` server.
    if (family.has(pid) || (fromSession && !running.has(group))) groups.add(group);
  }
  return groups;
}

/**
 * Ends an agent together with every command it's running. Most agents leave some of them
 * behind, and a scan would then go on without anyone seeing it.
 */
export function stopAgentProcess(agent: AgentProcess, sessionId: string | undefined): void {
  if (agent.exitCode !== null || agent.signalCode !== null) return; // Its id may be in use again.
  // Before the agent notices anything, because its commands lose their parent when it ends.
  const groups = groupsOf(agent.pid, sessionId);
  const signalAll = (signal: NodeJS.Signals | 0) => {
    for (const group of groups) {
      try {
        process.kill(-group, signal);
      } catch {
        groups.delete(group); // It ended, or belongs to another user.
      }
    }
  };

  signalAll("SIGTERM");
  void agent.stdin.end();

  const deadline = Date.now() + KILL_AFTER_MS;
  const timer = setInterval(() => {
    signalAll(0);
    if (groups.size > 0 && Date.now() < deadline) return;
    clearInterval(timer);
    signalAll("SIGKILL");
  }, 100);
}
