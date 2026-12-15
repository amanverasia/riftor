import { existsSync } from "node:fs";
import { ExpectedError } from "../expectedError.ts";

export interface AgentProcessOptions {
  command: string;
  args: string[];
  cwd?: string | undefined;
  env?: Record<string, string | undefined>;
}

/** Starts an agent that is controlled through its standard input and output. */
export function startAgentProcess({ command, args, cwd, env = process.env }: AgentProcessOptions) {
  try {
    return Bun.spawn([command, ...args], {
      ...(cwd ? { cwd } : {}),
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    // Without the directory, the system says that the program is missing.
    if (cwd && !existsSync(cwd)) throw new ExpectedError(`Working directory not found: ${cwd}`, 502);
    throw new ExpectedError(error instanceof Error ? error.message : String(error), 502);
  }
}
