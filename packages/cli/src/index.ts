#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type {
  AccessRole,
  AccessTokenRecord,
  AgentSession,
  ApprovalRequest,
  Engagement,
  Machine,
  MachineReadiness,
  NodeJoinTokenRecord,
  ServerWsEvent,
  SessionMessage,
  TailscaleStatus,
} from "@riftor/contracts";
import {
  configureTailscaleServe,
  getTailscaleStatus,
  loadConfig,
  resolveTelemetryStatus,
  startRiftorNodeDaemon,
  startRiftorServer,
} from "@riftor/server";

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set(["tailscale", "serve", "no-open", "help", "no-auth", "refresh", "json"]);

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
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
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
  riftor start [--port 4777] [--host 127.0.0.1] [--tailscale] [--serve] [--data-dir ~/.riftor] [--no-open]
  riftor status
  riftor tailscale
  riftor share create <label> [--role operator|viewer|admin] [--engagement <id>] [--expires-hours 24]
  riftor share list
  riftor share revoke <tokenId>
  riftor node join <url> --token <rfn_...> [--name <label>] [--workdir ~/.riftor-node]
  riftor node token create <label> [--expires-hours 168]
  riftor node token list
  riftor node token revoke <tokenId>
  riftor engagements list
  riftor engagements create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible]
  riftor engagements seed-sample
  riftor engagements export <engagementId> [--out <file.json>]
  riftor engagements import <file.json>
  riftor machines list
  riftor machines add <name> --ssh <user@host> [--port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor]
  riftor machines probe <machineId> [--no-auth] [--refresh] [--json]   (readiness diagnostics)
  riftor attach <sessionId>
  riftor approvals [approve <id> | deny <id>]`);
}

async function cmdStart(flags: Record<string, string | boolean>) {
  const port = flagStr(flags, "port") ? Number(flagStr(flags, "port")) : undefined;
  const host = flagStr(flags, "host");
  const dataDir = flagStr(flags, "data-dir");
  const noOpen = Boolean(flags["no-open"]);
  const tailscale = Boolean(flags.tailscale);
  const serve = Boolean(flags.serve);

  const srv = await startRiftorServer({ port, host, dataDir, tailscale: tailscale || serve });
  const localMachine = srv.stores.listMachines().find((m) => m.kind === "local");

  console.log(`\n  Riftor Control Plane online (${srv.config.bindMode})`);
  console.log(`  Local URL:       ${srv.url}/#token=${srv.config.authToken}`);

  if (srv.config.bindMode !== "loopback") {
    let tsStatus = await getTailscaleStatus(srv.port, srv.config.bindMode);
    if (serve) {
      const res = await configureTailscaleServe(srv.port, true, srv.config.bindMode);
      tsStatus = res.status;
      if (!res.ok && res.error) {
        console.log(`  Tailscale Serve: warning — ${res.error}`);
      }
    }
    if (tsStatus.reachableUrls.tailscaleIp) {
      console.log(`  Tailscale IP:    ${tsStatus.reachableUrls.tailscaleIp}/#token=${srv.config.authToken}`);
    }
    if (tsStatus.reachableUrls.tailscaleDns) {
      console.log(`  Tailscale DNS:   ${tsStatus.reachableUrls.tailscaleDns}/#token=${srv.config.authToken}`);
    }
    if (tsStatus.reachableUrls.serve) {
      console.log(`  Tailscale HTTPS: ${tsStatus.reachableUrls.serve}/#token=${srv.config.authToken}`);
    }
    if (srv.config.bindMode === "tailscale") {
      console.log(`  Source Guard:    Loopback + Tailscale CGNAT/ULA IPs only`);
    }
  }

  console.log(`  Data Directory:  ${srv.config.dataDir}`);
  const telemetry = resolveTelemetryStatus({ dataDir: srv.config.dataDir }).status;
  if (telemetry.active) {
    console.log("  Usage Data:      anonymous usage counts on (heartbeat + daily per-model totals) · turn off in Settings or with DO_NOT_TRACK=1");
  } else if (telemetry.reason === "disabled_by_env" || telemetry.reason === "disabled_by_setting") {
    console.log("  Usage Data:      off");
  }
  if (localMachine) {
    console.log(
      `  Local Host:      ${localMachine.capabilities.hostname} (omp=${localMachine.capabilities.providers.omp ? "yes" : "no"}, pi=${localMachine.capabilities.providers.pi ? "yes" : "no"}, tools=${localMachine.capabilities.tools.length})`,
    );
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
  if (sub === "seed-sample") {
    const { engagement } = await apiReq<{ engagement: Engagement }>(
      conn,
      "POST",
      "/api/engagements/sample",
    );
    console.log(`Created synthetic sample engagement ${engagement.id} (${engagement.name})`);
    console.log("All targets, captures, and credentials are invented .test fixtures; no testing was performed.");
    return;
  }
  if (sub === "export") {
    const id = args[1];
    if (!id) throw new Error("Usage: riftor engagements export <engagementId> [--out <file.json>]");
    const archive = await apiReq<{ engagement: Engagement; chainValid: boolean; evidence: unknown[] }>(
      conn,
      "GET",
      `/api/engagements/${encodeURIComponent(id)}/archive`,
    );
    const outPath = flagStr(flags, "out") || `${archive.engagement.slug}-archive.json`;
    writeFileSync(outPath, JSON.stringify(archive, null, 2), "utf8");
    console.log(
      `Exported engagement ${archive.engagement.id} (${archive.engagement.name}) -> ${outPath} (evidence=${archive.evidence.length}, chainValid=${archive.chainValid})`,
    );
    return;
  }
  if (sub === "import") {
    const file = args[1];
    if (!file) throw new Error("Usage: riftor engagements import <file.json>");
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const res = await apiReq<{
      engagement: Engagement;
      remapped: boolean;
      chainValid: boolean;
      importedCounts: Record<string, number>;
    }>(conn, "POST", "/api/engagements/import", raw);
    console.log(
      `Imported engagement ${res.engagement.id} (${res.engagement.name}) remapped=${res.remapped} chainValid=${res.chainValid} findings=${res.importedCounts.findings ?? 0} evidence=${res.importedCounts.evidence ?? 0}`,
    );
    return;
  }
  throw new Error(`Unknown engagements subcommand: ${sub}`);
}

const READINESS_LABEL: Record<MachineReadiness["status"], string> = {
  ready: "READY",
  degraded: "DEGRADED (can launch, with warnings)",
  blocked: "BLOCKED (cannot launch a session)",
};

const AUTH_LABEL: Record<MachineReadiness["providers"][number]["auth"], string> = {
  ok: "signed in",
  expired: "EXPIRED (re-login needed)",
  missing: "NO CREDENTIALS",
  unknown: "check failed",
  not_checked: "not checked",
};

function printReadiness(r: MachineReadiness): void {
  console.log(`Readiness: ${READINESS_LABEL[r.status]}  (${r.online ? "online" : "offline"})`);
  for (const p of r.providers) {
    const models = p.modelCount !== undefined ? `, ${p.modelCount} model(s)` : "";
    console.log(`  ${p.provider.padEnd(4)} ${p.installed ? `installed (${p.binary})` : "not installed"}${p.installed ? ` — ${AUTH_LABEL[p.auth]}${models}` : ""}`);
  }
  if (r.online) {
    console.log(`  tools: ${r.tools.ok.length} verified${r.tools.broken.length ? `, ${r.tools.broken.length} broken` : ""}`);
  }
  for (const issue of r.issues) {
    console.log(`\n[${issue.severity.toUpperCase()}] ${issue.title}`);
    if (issue.detail) console.log(`  ${issue.detail}`);
    issue.remediation.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
  }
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
    console.log(`Added machine ${machine.id} (${machine.sshTarget}). Checking readiness...`);
    const res = await apiReq<{ machine: Machine; readiness: MachineReadiness }>(
      conn,
      "POST",
      `/api/machines/${machine.id}/readiness`,
      { checkAuth: !flags["no-auth"] },
    );
    printReadiness(res.readiness);
    return;
  }
  if (sub === "probe") {
    const id = args[1];
    if (!id) throw new Error("Usage: riftor machines probe <machineId> [--no-auth] [--refresh] [--json]");
    const res = await apiReq<{ machine: Machine; readiness: MachineReadiness }>(conn, "POST", `/api/machines/${id}/readiness`, {
      checkAuth: !flags["no-auth"],
      refresh: Boolean(flags.refresh),
    });
    if (flags.json) {
      console.log(JSON.stringify(res.readiness, null, 2));
    } else {
      const caps = res.machine.capabilities;
      console.log(`${res.machine.id}  ${res.machine.name}  os=${caps.os} kali=${caps.isKali}`);
      printReadiness(res.readiness);
    }
    if (res.readiness.status === "blocked") process.exitCode = 1;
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

async function cmdTailscale(flags: Record<string, string | boolean>) {
  const conn = resolveClientConn(flags);
  const ts = await apiReq<TailscaleStatus>(conn, "GET", "/api/tailscale/status");
  console.log(`Tailscale installed=${ts.installed} running=${ts.running} state=${ts.backendState} bindMode=${ts.bindMode}`);
  if (ts.self) {
    console.log(`  Self: ${ts.self.hostName} (${ts.self.dnsName}) IPs: ${ts.self.ips.join(", ")}`);
  }
  if (ts.reachableUrls.tailscaleIp) console.log(`  URL (IP):  ${ts.reachableUrls.tailscaleIp}`);
  if (ts.reachableUrls.tailscaleDns) console.log(`  URL (DNS): ${ts.reachableUrls.tailscaleDns}`);
  if (ts.reachableUrls.serve) console.log(`  Serve HTTPS: ${ts.reachableUrls.serve}`);
  console.log(`  Peers (${ts.peers.length}):`);
  for (const p of ts.peers) {
    console.log(`    ${p.online ? "●" : "○"} ${p.hostName} (${p.dnsName}) [${p.os}] ${p.ips[0] || ""}`);
  }
}

async function cmdShare(args: string[], flags: Record<string, string | boolean>) {
  const conn = resolveClientConn(flags);
  const sub = args[0] || "list";
  if (sub === "list") {
    const { tokens } = await apiReq<{ tokens: AccessTokenRecord[] }>(conn, "GET", "/api/access/tokens");
    for (const t of tokens) {
      const status = t.revokedAt ? "REVOKED" : t.expiresAt ? `exp=${t.expiresAt}` : "active";
      console.log(`${t.id}  ${t.tokenPrefix}…  [${t.role}]  ${t.label}  eng=${t.engagementId || "*"}  ${status}`);
    }
    return;
  }
  if (sub === "create") {
    const label = args[1] || "tailscale-user";
    const roleRaw = flagStr(flags, "role") || "operator";
    const role: AccessRole = roleRaw === "admin" || roleRaw === "viewer" ? roleRaw : "operator";
    const engagementId = flagStr(flags, "engagement");
    const expiresInHours = flagStr(flags, "expires-hours") ? Number(flagStr(flags, "expires-hours")) : undefined;

    const { record, rawToken } = await apiReq<{ record: AccessTokenRecord; rawToken: string }>(
      conn,
      "POST",
      "/api/access/tokens",
      { label, role, engagementId, expiresInHours },
    );
    const ts = await apiReq<TailscaleStatus>(conn, "GET", "/api/tailscale/status").catch(() => null);
    console.log(`Created access token ${record.id} (${record.label}, role=${record.role})`);
    console.log(`  Token:         ${rawToken}`);
    if (ts?.reachableUrls.tailscaleDns) {
      console.log(`  Tailscale DNS: ${ts.reachableUrls.tailscaleDns}/#token=${rawToken}`);
    }
    if (ts?.reachableUrls.tailscaleIp) {
      console.log(`  Tailscale IP:  ${ts.reachableUrls.tailscaleIp}/#token=${rawToken}`);
    }
    if (ts?.reachableUrls.serve) {
      console.log(`  Tailscale TLS: ${ts.reachableUrls.serve}/#token=${rawToken}`);
    }
    console.log(`  Local URL:     ${conn.baseUrl}/#token=${rawToken}`);
    return;
  }
  if (sub === "revoke") {
    const id = args[1];
    if (!id) throw new Error("Usage: riftor share revoke <tokenId>");
    await apiReq(conn, "DELETE", `/api/access/tokens/${encodeURIComponent(id)}`);
    console.log(`Revoked token ${id}`);
    return;
  }
  throw new Error(`Unknown share subcommand: ${sub}`);
}

async function cmdNode(args: string[], flags: Record<string, string | boolean>) {
  const sub = args[0];
  if (sub === "join") {
    const url = args[1] || flagStr(flags, "url");
    const token = flagStr(flags, "token");
    if (!url || !token) {
      throw new Error("Usage: riftor node join <controlPlaneUrl> --token <rfn_...> [--name <label>] [--workdir ~/.riftor-node]");
    }
    const name = flagStr(flags, "name");
    const workdir = flagStr(flags, "workdir");
    const machineId = flagStr(flags, "machine-id");

    const daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: url,
      token,
      name,
      workdir,
      machineId,
    });
    const assignedId = await daemon.waitConnected(15_000);
    console.log(`\n  Riftor Node Daemon connected as ${assignedId} -> ${url}`);
    console.log(`  Sessions remain live locally if transport briefly drops. Press Ctrl+C to disconnect.\n`);

    await new Promise<void>((resolve) => {
      const shutdown = () => {
        daemon.stop();
        resolve();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return;
  }

  if (sub === "token") {
    const conn = resolveClientConn(flags);
    const tokSub = args[1] || "list";
    if (tokSub === "list") {
      const { tokens } = await apiReq<{ tokens: NodeJoinTokenRecord[] }>(conn, "GET", "/api/nodes/tokens");
      for (const t of tokens) {
        const status = t.revokedAt ? "REVOKED" : t.expiresAt ? `exp=${t.expiresAt}` : "active";
        console.log(`${t.id}  ${t.tokenPrefix}…  ${t.label}  machine=${t.machineId || "pending"}  ${status}`);
      }
      return;
    }
    if (tokSub === "create") {
      const label = args[2] || "remote-node";
      const expiresInHours = flagStr(flags, "expires-hours") ? Number(flagStr(flags, "expires-hours")) : undefined;
      const res = await apiReq<{
        record: NodeJoinTokenRecord;
        rawToken: string;
        joinUrl: string;
        joinCommand: string;
      }>(conn, "POST", "/api/nodes/tokens", { label, expiresInHours });
      console.log(`Created node join token ${res.record.id} (${res.record.label})`);
      console.log(`  Token:   ${res.rawToken}`);
      console.log(`  Command: ${res.joinCommand}`);
      return;
    }
    if (tokSub === "revoke") {
      const id = args[2];
      if (!id) throw new Error("Usage: riftor node token revoke <tokenId>");
      await apiReq(conn, "DELETE", `/api/nodes/tokens/${encodeURIComponent(id)}`);
      console.log(`Revoked node token ${id}`);
      return;
    }
    throw new Error(`Unknown node token subcommand: ${tokSub}`);
  }

  throw new Error(`Usage: riftor node join <url> --token <rfn_...> | riftor node token create|list|revoke`);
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
  if (cmd === "tailscale") return await cmdTailscale(flags);
  if (cmd === "share") return await cmdShare(rest, flags);
  if (cmd === "node") return await cmdNode(rest, flags);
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
