#!/usr/bin/env bun
import { createInterface } from "node:readline";
import type {
  AgentSession,
  ApprovalRequest,
  Engagement,
  Machine,
  ServerWsEvent,
  SessionMessage,
} from "@riftor/contracts";
import { loadConfig, startRiftorServer } from "@riftor/server";

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function resolveClientConn(flags: Record<string, string | boolean>) {
  const cfg = loadConfig({
    dataDir: flagStr(flags, "data-dir"),
    port: flagStr(flags, "port") ? Number(flagStr(flags, "port")) : undefined,
    host: flagStr(flags, "host"),
  });
  const baseUrl = (flagStr(flags, "url") || `http://${cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host}:${cfg.port}`).replace(/\/+$/, "");
  return { baseUrl, token: cfg.authToken, cfg };
}

async function apiReq<T>(
  conn: { baseUrl: string; token: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${conn.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error || `HTTP ${res.status}`));
  }
  return data as T;
}

function printHelp() {
  console.log(`Riftor — Multi-Machine Red-Team Harness & Mission Control

Usage:
  riftor start [--port 4777] [--host 127.0.0.1] [--data-dir ~/.riftor] [--no-open]
  riftor status
  riftor engagements list
  riftor engagements create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible]
  riftor machines list
  riftor machines add <name> --ssh <user@host> [--port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor]
  riftor machines probe <machineId>
  riftor attach <sessionId>
  riftor approvals [approve <id> | deny <id>]`);
}

async function cmdStart(flags: Record<string, string | boolean>) {
  const port = flagStr(flags, "port") ? Number(flagStr(flags, "port")) : undefined;
  const host = flagStr(flags, "host");
  const dataDir = flagStr(flags, "data-dir");
  const noOpen = Boolean(flags["no-open"]);

  const srv = await startRiftorServer({ port, host, dataDir });
  const localMachine = srv.stores.listMachines().find((m) => m.kind === "local");

  console.log(`\n  Riftor Control Plane online`);
  console.log(`  Mission Control: ${srv.url}/#token=${srv.config.authToken}`);
  console.log(`  Data Directory:  ${srv.config.dataDir}`);
  if (localMachine) {
    console.log(
      `  Local Host:      ${localMachine.capabilities.hostname} (omp=${localMachine.capabilities.providers.omp ? "yes" : "no"}, pi=${localMachine.capabilities.providers.pi ? "yes" : "no"}, tools=${localMachine.capabilities.tools.length})`,
    );
  }
  if (srv.config.host === "0.0.0.0") {
    console.log(`  Remote Access:   Listening on 0.0.0.0:${srv.port} (use Tailscale/VPN IP + #token=...)`);
  }
  console.log("");

  if (!noOpen) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
    if (opener) {
      try {
        Bun.spawn([opener, `${srv.url}/#token=${srv.config.authToken}`], { stdout: "ignore", stderr: "ignore" });
      } catch {
        // ignore headless open failure
      }
    }
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      srv.stop();
      resolve();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

async function cmdStatus(flags: Record<string, string | boolean>) {
  const conn = resolveClientConn(flags);
  const state = await apiReq<{
    engagements: Engagement[];
    machines: Machine[];
    sessions: AgentSession[];
    approvals: ApprovalRequest[];
  }>(conn, "GET", "/api/state");

  const pendingApprovals = state.approvals.filter((a) => a.status === "pending");
  console.log(`Riftor @ ${conn.baseUrl}`);
  console.log(`  Engagements: ${state.engagements.length}`);
  console.log(`  Machines:    ${state.machines.length} (${state.machines.filter((m) => m.status === "online").length} online)`);
  console.log(`  Sessions:    ${state.sessions.length} (${state.sessions.filter((s) => s.status === "working").length} working, ${state.sessions.filter((s) => s.status === "blocked").length} blocked)`);
  console.log(`  Approvals:   ${pendingApprovals.length} pending`);
}

async function cmdEngagements(args: string[], flags: Record<string, string | boolean>) {
  const conn = resolveClientConn(flags);
  const sub = args[0] || "list";
  if (sub === "list") {
    const { engagements } = await apiReq<{ engagements: Engagement[] }>(conn, "GET", "/api/engagements");
    for (const e of engagements) {
      console.log(`${e.id}  ${e.name}  [${e.scope.target}]  (${e.scope.mode} / ${e.noiseProfile})`);
    }
    return;
  }
  if (sub === "create") {
    const name = args[1];
    if (!name) throw new Error("Usage: riftor engagements create <name> --target <host>");
    const target = flagStr(flags, "target") || name;
    const inScope = (flagStr(flags, "in-scope") || target).split(",").map((s) => s.trim()).filter(Boolean);
    const outOfScope = (flagStr(flags, "out-of-scope") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const mode = flagStr(flags, "mode") === "flexible" ? "flexible" : "strict";
    const { engagement } = await apiReq<{ engagement: Engagement }>(conn, "POST", "/api/engagements", {
      name,
      scope: { target, inScope, outOfScope, mode },
    });
    console.log(`Created engagement ${engagement.id} (${engagement.name})`);
    return;
  }
  throw new Error(`Unknown engagements subcommand: ${sub}`);
}

async function cmdMachines(args: string[], flags: Record<string, string | boolean>) {
  const conn = resolveClientConn(flags);
  const sub = args[0] || "list";
  if (sub === "list") {
    const { machines } = await apiReq<{ machines: Machine[] }>(conn, "GET", "/api/machines");
    for (const m of machines) {
      const kali = m.capabilities.isKali ? " [Kali]" : "";
      console.log(`${m.id}  ${m.name}${kali}  kind=${m.kind}  status=${m.status}  tools=${m.capabilities.tools.length}`);
    }
    return;
  }
  if (sub === "add") {
    const name = args[1];
    const sshTarget = flagStr(flags, "ssh");
    if (!name || !sshTarget) throw new Error("Usage: riftor machines add <name> --ssh <user@host>");
    const { machine } = await apiReq<{ machine: Machine }>(conn, "POST", "/api/machines", {
      name,
      kind: "ssh",
      sshTarget,
      sshPort: flagStr(flags, "port") ? Number(flagStr(flags, "port")) : 22,
      sshIdentityFile: flagStr(flags, "identity"),
      remoteWorkdir: flagStr(flags, "workdir"),
    });
    console.log(`Added machine ${machine.id} (${machine.sshTarget}). Probing...`);
    const probe = await apiReq<{ machine: Machine; error?: string }>(conn, "POST", `/api/machines/${machine.id}/probe`);
    console.log(`Probe status=${probe.machine.status}${probe.error ? ` (${probe.error})` : ""}`);
    return;
  }
  if (sub === "probe") {
    const id = args[1];
    if (!id) throw new Error("Usage: riftor machines probe <machineId>");
    const probe = await apiReq<{ machine: Machine; error?: string }>(conn, "POST", `/api/machines/${id}/probe`);
    console.log(`${probe.machine.id} status=${probe.machine.status} os=${probe.machine.capabilities.os} kali=${probe.machine.capabilities.isKali}${probe.error ? ` err=${probe.error}` : ""}`);
    return;
  }
  throw new Error(`Unknown machines subcommand: ${sub}`);
}

async function cmdApprovals(args: string[], flags: Record<string, string | boolean>) {
  const conn = resolveClientConn(flags);
  const sub = args[0];
  if (sub === "approve" || sub === "deny") {
    const id = args[1];
    if (!id) throw new Error(`Usage: riftor approvals ${sub} <approvalId>`);
    const { approval } = await apiReq<{ approval: ApprovalRequest }>(conn, "POST", `/api/approvals/${id}/resolve`, {
      approved: sub === "approve",
    });
    console.log(`${approval.id} -> ${approval.status}`);
    return;
  }
  const { approvals } = await apiReq<{ approvals: ApprovalRequest[] }>(conn, "GET", "/api/approvals?status=pending");
  if (approvals.length === 0) {
    console.log("No pending approvals.");
    return;
  }
  for (const a of approvals) {
    console.log(`${a.id}  [${a.kind}]  session=${a.sessionId}  ${a.title}: ${a.message}`);
  }
}

async function cmdAttach(args: string[], flags: Record<string, string | boolean>) {
  const sessionId = args[0];
  if (!sessionId) throw new Error("Usage: riftor attach <sessionId>");
  const conn = resolveClientConn(flags);
  const { messages } = await apiReq<{ messages: SessionMessage[] }>(
    conn,
    "GET",
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  for (const m of messages) {
    console.log(`[${m.role}/${m.kind}] ${m.content}`);
  }

  const wsUrl = `${conn.baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(conn.token)}`;
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const event = JSON.parse(String(ev.data)) as ServerWsEvent;
    if (event.type === "session.delta" && event.sessionId === sessionId) {
      process.stdout.write(event.delta);
    } else if (event.type === "session.message" && event.message.sessionId === sessionId) {
      console.log(`\n[${event.message.role}/${event.message.kind}] ${event.message.content}`);
    } else if (event.type === "approval.created" && event.approval.sessionId === sessionId) {
      console.log(`\n[APPROVAL NEEDED ${event.approval.id}] ${event.approval.title}: ${event.approval.message}`);
    }
  };

  console.log(`\nAttached to ${sessionId}. Type prompt to send, /abort to abort, /quit to exit.\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === "/quit" || trimmed === "/exit") break;
    if (trimmed === "/abort") {
      await apiReq(conn, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/abort`);
      console.log("[aborted]");
      continue;
    }
    await apiReq(conn, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/prompt`, { message: trimmed });
  }
  ws.close();
  rl.close();
}

async function main() {
  const { positional, flags } = parseCliArgs(process.argv.slice(2));
  const cmd = positional[0];
  const rest = positional.slice(1);

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "start") return await cmdStart(flags);
  if (cmd === "status") return await cmdStatus(flags);
  if (cmd === "engagements") return await cmdEngagements(rest, flags);
  if (cmd === "machines") return await cmdMachines(rest, flags);
  if (cmd === "approvals") return await cmdApprovals(rest, flags);
  if (cmd === "attach") return await cmdAttach(rest, flags);

  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
