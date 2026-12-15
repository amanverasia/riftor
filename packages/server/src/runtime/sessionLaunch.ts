import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, Machine } from "@riftor/contracts";
import type { RiftorConfig } from "../config.ts";
import { buildSshRpcLaunch } from "./sshTransport.ts";

export interface LaunchInput {
  session: AgentSession;
  machine: Machine;
  binary: string;
  config: RiftorConfig;
  continueSession: boolean;
  /** Runs instead of the agent. Tests use it. */
  customCommand: { command: string; args: string[] } | undefined;
  serverPort: number;
  /** The port on an SSH machine that leads back to this server. */
  tunnelPort: number;
  env: Record<string, string>;
}

/** Create the folders a session needs, and return the command that starts its agent here or over SSH. */
export function prepareLaunch({
  session,
  machine,
  binary,
  config,
  continueSession,
  customCommand,
  serverPort,
  tunnelPort,
  env,
}: LaunchInput): { command: string; args: string[]; cwd: string | undefined } {
  let command = binary;
  let args: string[] = [];
  let cwd: string | undefined = session.workdir;

  if (customCommand) {
    // New engagements get their folder in the background. Without one, starting
    // a process fails as if the command were missing.
    mkdirSync(session.workdir, { recursive: true });
    command = customCommand.command;
    args = customCommand.args;
  } else if (machine.kind === "ssh") {
    const ssh = buildSshRpcLaunch({
      machine,
      remoteBinary: binary,
      provider: session.provider,
      workdir: session.workdir,
      sessionId: session.id,
      continueSession,
      localServerPort: serverPort,
      remoteTunnelPort: tunnelPort,
      env,
    });
    command = ssh.command;
    args = ssh.args;
    cwd = undefined;
  } else {
    mkdirSync(session.workdir, { recursive: true });
    const localSessionDir = session.sessionDir || join(config.dataDir, "sessions", session.id);
    mkdirSync(localSessionDir, { recursive: true });
    const extArgs = existsSync(config.extensionBundlePath)
      ? ["--no-extensions", "-e", config.extensionBundlePath]
      : ["--no-extensions"];
    args = [
      "--mode",
      session.provider === "acp" ? "acp" : "rpc",
      "--session-dir",
      localSessionDir,
      ...(continueSession ? ["--continue"] : []),
      ...extArgs,
    ];
    if (session.model) args.push("--model", session.model);
    if (session.thinkingLevel) args.push("--thinking", session.thinkingLevel);
  }

  return { command, args, cwd };
}
