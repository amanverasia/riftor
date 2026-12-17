#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  type AccessTokenRecord,
  type AgentSession,
  type ApprovalRequest,
  type Engagement,
  type Machine,
  type MachineReadiness,
  type NodeJoinTokenRecord,
  type ServerWsEvent,
  type TailscaleStatus,
  type TelemetryPreview,
  visibleText,
} from "@riftor/contracts";
import {
  configureTailscaleServe,
  getTailscaleStatus,
  masterTokenStartupLines,
  resolveTelemetryStatus,
  shouldShowSecretOnStdout,
  startRiftorNodeDaemon,
  startRiftorServer,
  surviveUnexpectedErrors,
} from "@riftor/server";
import {
  assertKnownFlags,
  flagStr,
  parseCliArgs,
  parseExpiresHours,
  parsePort,
  parseRole,
  parseScopeMode,
} from "./args.ts";
import { BROWSER_USAGE, runBrowserCommand } from "./browser.ts";
import { apiRequest, fetchTranscript, normalizeBaseUrl, resolveClientTarget, type ClientTarget } from "./client.ts";
import { formatDoctorReport, runDoctor, summarizeDoctor } from "./doctor.ts";
import {
  formatApprovalLine,
  formatEngagementLine,
  formatMachineLine,
  formatNodeTokenLine,
  formatSessionLine,
  formatShareTokenLine,
  jsonList,
  protectTerminal,
  type StateSnapshot,
  summarizeStatus,
} from "./output.ts";
import { NODE_JOIN_USAGE, resolveNodeJoinToken } from "./nodeJoin.ts";
import { detectStandaloneInstall, formatStandaloneUpdateResult, runStandaloneUpdate } from "./selfUpdate.ts";
import { runTelemetryCommand } from "./telemetry.ts";
import { processTerminal, runTui } from "./tui/app.ts";
import {
  autoUpdateDisabledByEnv,
  findSourceRoot,
  PendingUpdateError,
  formatUpdateResult,
  resolveSourceRoot,
  runUpdate,
  type UpdateResult,
} from "./update.ts";
import { RIFTOR_VERSION, versionLine } from "./version.ts";

/** Flags every client command understands. `--json` is added per read command. */
const CONN_FLAGS = ["url", "data-dir", "port", "host", "token", "timeout"] as const;

function resolveClientConn(flags: Record<string, string | boolean>): ClientTarget {
  return resolveClientTarget({ flags });
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function wantsJson(flags: Record<string, string | boolean>): boolean {
  return Boolean(flags.json);
}

function printHelp() {
  console.log(`Riftor ${RIFTOR_VERSION} — Multi-Machine Red-Team Harness & Mission Control

Usage:
  riftor --version | riftor version
  riftor start [--port 4777] [--host 127.0.0.1] [--tailscale] [--serve] [--data-dir ~/.riftor] [--no-open] [--no-auto-update] [--log-requests]
  riftor doctor [--json]
  riftor update [--check] [--no-build] [--dir <path>]
  riftor browser status [--json] [--dir <path>]
  riftor browser install [--force] [--dir <path>]     (headless Chromium for the Riftor Browser)
  riftor status [--json]
  riftor tailscale [--json]
  riftor sessions list [--json]
  riftor share create <label> [--role operator|viewer|admin] [--engagement <id>] [--expires-hours <hours>]
  riftor share list [--json]
  riftor share revoke <tokenId>
  riftor node join <url> [--token-stdin | --token <rfn_...>] [--name <label>] [--workdir ~/.riftor-node] [--machine-id <id>]   (or RIFTOR_NODE_TOKEN env)
  riftor node token create <label> [--expires-hours <hours>]
  riftor node token list [--json]
  riftor node token revoke <tokenId>
  riftor engagements list [--json]
  riftor engagements create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible]
  riftor engagements seed-sample
  riftor engagements export <engagementId> [--out <file.json>]
  riftor engagements import <file.json>
  riftor machines list [--json]
  riftor machines add <name> --ssh <user@host> [--port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor] [--no-auth]
  riftor machines probe <machineId> [--no-auth] [--refresh] [--json]   (readiness diagnostics)
  riftor tui [--engagement <id>]                      (live terminal dashboard)
  riftor attach <sessionId>
  riftor approvals [approve <id> | deny <id>] [--json]
  riftor telemetry [status|on|off|preview] [--json]

Connection options (client commands):
  --url <url>          Control plane base URL, e.g. http://127.0.0.1:4777
  --host <host>        Control plane host (default 127.0.0.1)
  --port <port>        Control plane port (default 4777)
  --token <token>      Auth token (default: RIFTOR_AUTH_TOKEN or ~/.riftor/config.json)
  --data-dir <dir>     Data directory holding config.json (default ~/.riftor)
  --timeout <seconds>  Request timeout (default 15)

  Read-only commands never create ~/.riftor/config.json; only \`riftor start\` does.`);
}

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_FETCH_TIMEOUT_MS = 30_000;
const UPDATE_RELAUNCH_ENV = "RIFTOR_UPDATE_RELAUNCH";

/**
 * Applies a pending source update before the control plane boots, then re-execs
 * this CLI: the server modules were imported before the pull, so only a fresh
 * process runs the new code. Standalone installs (no git checkout) skip this.
 */
async function autoUpdateBeforeStart(
  flags: Record<string, string | boolean>,
): Promise<string | null> {
  const relaunched = process.env[UPDATE_RELAUNCH_ENV] === "1";
  delete process.env[UPDATE_RELAUNCH_ENV];
  if (flags["no-auto-update"] || autoUpdateDisabledByEnv()) return null;
  const root = findSourceRoot(import.meta.dir);
  if (!root || relaunched) return root;

  console.log("Checking for Riftor updates…");
  let result: UpdateResult;
  try {
    result = await runUpdate({ sourceRoot: root, log: (line) => console.log(`  ${line}`) });
  } catch (err) {
    if (err instanceof PendingUpdateError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[riftor] Auto-update skipped: ${reason.split("\n")[0]}`);
    return root;
  }
  if (!result.updated) {
    if (result.built) {
      console.log("  Completed the pending Riftor update.");
      return root;
    }
    console.log(`  Up to date (${result.previousVersion}, ${result.previousCommit.slice(0, 7)}).`);
    return root;
  }
  console.log(
    `  Updated ${result.previousVersion} → ${result.newVersion} (${result.behind} commit${result.behind === 1 ? "" : "s"}).`,
  );
  // Let a relaunch failure abort startup: new assets with old server code is worse.
  await relaunchWithUpdatedCode();
  return root;
}

/** Replaces this process with a fresh CLI so a pulled checkout is what runs. */
async function relaunchWithUpdatedCode(): Promise<never> {
  console.log("  Restarting with the updated code…");
  const child = Bun.spawn([process.execPath, ...process.argv.slice(1)], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, [UPDATE_RELAUNCH_ENV]: "1" },
  });
  onShutdown((signal) => child.kill(signal));
  const code = await child.exited;
  process.exit(code ?? 0);
}

/**
 * A long-running control plane cannot safely apply source updates in place
 * (new Web UI/extension against old server code). Check periodically and tell
 * the operator to restart, which auto-applies the update before boot.
 */
function startUpdateAvailabilityCheck(sourceRoot: string): () => void {
  const shutdown = new AbortController();
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS)]);
      const result = await runUpdate({ sourceRoot, checkOnly: true, signal });
      if (!signal.aborted && result.behind > 0) {
        console.warn(
          `[riftor] Update available: ${result.behind} commit${result.behind === 1 ? "" : "s"} behind ${result.upstream}. ` +
            "Restart \`riftor start\` to apply it, or run \`riftor update\` and restart.",
        );
      }
    } catch {
      // Offline, no upstream, or a detached checkout.
    } finally {
      checking = false;
    }
  }, UPDATE_CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    shutdown.abort();
  };
}

/** Calls `stop` when someone ends this program, for example with Ctrl+C or by closing its terminal. */
function onShutdown(stop: (signal: NodeJS.Signals) => void): void {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Not with `nohup`, which redirects both. Adding a listener would undo that SIGHUP is ignored.
  if (process.stdout.isTTY || process.stderr.isTTY) process.on("SIGHUP", stop);
}

async function cmdStart(flags: Record<string, string | boolean>) {
  assertKnownFlags(
    flags,
    ["port", "host", "data-dir", "no-open", "tailscale", "serve", "no-auto-update", "log-requests"],
    "riftor start [--port 4777] [--host 127.0.0.1] [--tailscale] [--serve] [--data-dir ~/.riftor] [--no-open] [--no-auto-update] [--log-requests]",
  );
  const port = parsePort(flags.port);
  const host = flagStr(flags, "host");
  const dataDir = flagStr(flags, "data-dir");
  const noOpen = Boolean(flags["no-open"]);
  const tailscale = Boolean(flags.tailscale);
  const serve = Boolean(flags.serve);

  const updateRoot = await autoUpdateBeforeStart(flags);

  if (tailscale || serve) {
    const ts = await getTailscaleStatus(port ?? 4777, "tailscale");
    if (!ts.installed) {
      console.warn(
        "Warning: --tailscale/--serve requested, but the Tailscale CLI was not found. " +
          "Riftor will still start, but remote Tailscale access will not work. " +
          "Install Tailscale (https://tailscale.com/download) or drop the flag for local-only access.",
      );
    } else if (!ts.running) {
      console.warn(
        `Warning: --tailscale/--serve requested, but Tailscale is not running (state: ${ts.backendState}). ` +
          "Run `tailscale up` first. Riftor will still start, but remote Tailscale access will not work.",
      );
    }
  }

  const srv = await startRiftorServer({
    port,
    host,
    dataDir,
    tailscale: tailscale || serve,
    logRequests: flags["log-requests"] ? true : undefined,
  });
  surviveUnexpectedErrors();
  const localMachine = srv.stores.listMachines().find((m) => m.kind === "local");

  console.log(`\n  Riftor Control Plane online (${srv.config.bindMode})`);
  // The master token goes to stdout only on a TTY. Detached runs (logs, CI,
  // tmux capture) print bare URLs plus a pointer at the 0600 config file;
  // the sign-in screen accepts the pasted token, so detached use still works.
  const startupUrls = [{ label: "  Local URL:       ", url: srv.url }];
  let tailscaleMode = false;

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
      startupUrls.push({ label: "  Tailscale IP:    ", url: tsStatus.reachableUrls.tailscaleIp });
    }
    if (tsStatus.reachableUrls.tailscaleDns) {
      startupUrls.push({ label: "  Tailscale DNS:   ", url: tsStatus.reachableUrls.tailscaleDns });
    }
    if (tsStatus.reachableUrls.serve) {
      startupUrls.push({ label: "  Tailscale HTTPS: ", url: tsStatus.reachableUrls.serve });
    }
    tailscaleMode = srv.config.bindMode === "tailscale";
  }

  for (const line of masterTokenStartupLines({
    urls: startupUrls,
    token: srv.config.authToken,
    showToken: shouldShowSecretOnStdout(process.stdout),
    configPath: join(srv.config.dataDir, "config.json"),
    hintLabel: "  Token:           ",
  })) {
    console.log(line);
  }
  if (tailscaleMode) {
    console.log(`  Source Guard:    Loopback + Tailscale CGNAT/ULA IPs only`);
  }

  console.log(`  Data Directory:  ${srv.config.dataDir}`);
  const telemetry = resolveTelemetryStatus({ dataDir: srv.config.dataDir }).status;
  if (telemetry.active) {
    console.log(
      "  Usage Data:      anonymous usage counts on (heartbeat + daily per-model totals) · turn off via `riftor telemetry off`, Settings, or DO_NOT_TRACK=1",
    );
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

  const stopUpdateCheck = updateRoot ? startUpdateAvailabilityCheck(updateRoot) : () => {};

  const { promise: shutdownDone, resolve: resolveShutdown } = Promise.withResolvers<void>();
  const shutdown = () => {
    stopUpdateCheck();
    const remote = srv.sessionManager.remoteAgentCount;
    if (remote > 0) {
      console.log(`\n  Still running on remote nodes: ${remote === 1 ? "1 agent" : `${remote} agents`}. Start Riftor again to reconnect, or stop the nodes.`);
    }
    srv.stop();
    resolveShutdown();
  };
  onShutdown(shutdown);
  await shutdownDone;
}

async function cmdStatus(flags: Record<string, string | boolean>) {
  assertKnownFlags(flags, [...CONN_FLAGS, "json"], "riftor status [--json]");
  const conn = resolveClientConn(flags);
  const state = await apiRequest<StateSnapshot>(conn, "GET", "/api/state");

  if (wantsJson(flags)) {
    printJson(summarizeStatus(conn.baseUrl, state));
    return;
  }

  const summary = summarizeStatus(conn.baseUrl, state);
  console.log(`Riftor @ ${conn.baseUrl}`);
  console.log(`  Engagements: ${summary.engagements}`);
  console.log(`  Machines:    ${summary.machines.total} (${summary.machines.online} online)`);
  console.log(
    `  Sessions:    ${summary.sessions.total} (${summary.sessions.working} working, ${summary.sessions.blocked} blocked)`,
  );
  console.log(`  Approvals:   ${summary.approvals.pending} pending`);
}

const ENGAGEMENTS_USAGE =
  "riftor engagements list | create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible] | seed-sample | export <engagementId> [--out <file.json>] | import <file.json>";

async function cmdEngagements(args: string[], flags: Record<string, string | boolean>) {
  const sub = args[0] || "list";
  const subFlags: Record<string, readonly string[]> = {
    list: ["json"],
    create: ["target", "in-scope", "out-of-scope", "mode"],
    export: ["out"],
  };
  assertKnownFlags(flags, [...CONN_FLAGS, ...(subFlags[sub] ?? [])], ENGAGEMENTS_USAGE);
  const conn = resolveClientConn(flags);
  if (sub === "list") {
    const { engagements } = await apiRequest<{ engagements: Engagement[] }>(conn, "GET", "/api/engagements");
    if (wantsJson(flags)) {
      printJson(jsonList("engagements", engagements));
      return;
    }
    for (const e of engagements) {
      console.log(formatEngagementLine(e));
    }
    return;
  }
  if (sub === "create") {
    const name = args[1];
    if (!name) throw new Error("Usage: riftor engagements create <name> --target <host>");
    const target = flagStr(flags, "target");
    if (!target) throw new Error("Usage: riftor engagements create <name> --target <host>");
    const inScope = (flagStr(flags, "in-scope") || target).split(",").map((s) => s.trim()).filter(Boolean);
    const outOfScope = (flagStr(flags, "out-of-scope") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const mode = parseScopeMode(flags.mode);
    const { engagement } = await apiRequest<{ engagement: Engagement }>(conn, "POST", "/api/engagements", {
      name,
      scope: { target, inScope, outOfScope, mode },
    });
    console.log(`Created engagement ${engagement.id} (${engagement.name})`);
    return;
  }
  if (sub === "seed-sample") {
    const { engagement } = await apiRequest<{ engagement: Engagement }>(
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
    const archive = await apiRequest<{ engagement: Engagement; chainValid: boolean; evidence: unknown[] }>(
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
    const res = await apiRequest<{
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

const MACHINES_USAGE =
  "riftor machines list | add <name> --ssh <user@host> [--port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor] [--no-auth] | probe <machineId> [--no-auth] [--refresh] [--json]";

async function cmdMachines(args: string[], flags: Record<string, string | boolean>) {
  const sub = args[0] || "list";
  const subFlags: Record<string, readonly string[]> = {
    list: ["json"],
    add: ["ssh", "port", "identity", "workdir", "no-auth"],
    probe: ["no-auth", "refresh", "json"],
  };
  assertKnownFlags(flags, [...CONN_FLAGS, ...(subFlags[sub] ?? [])], MACHINES_USAGE);
  const conn = resolveClientConn(flags);
  if (sub === "list") {
    const { machines } = await apiRequest<{ machines: Machine[] }>(conn, "GET", "/api/machines");
    if (wantsJson(flags)) {
      printJson(jsonList("machines", machines));
      return;
    }
    for (const m of machines) {
      console.log(formatMachineLine(m));
    }
    return;
  }
  if (sub === "add") {
    const name = args[1];
    const sshTarget = flagStr(flags, "ssh");
    if (!name || !sshTarget) throw new Error("Usage: riftor machines add <name> --ssh <user@host>");
    const { machine } = await apiRequest<{ machine: Machine }>(conn, "POST", "/api/machines", {
      name,
      kind: "ssh",
      sshTarget,
      sshPort: parsePort(flags.port) ?? 22,
      sshIdentityFile: flagStr(flags, "identity"),
      remoteWorkdir: flagStr(flags, "workdir"),
    });
    console.log(`Added machine ${machine.id} (${machine.sshTarget}). Checking readiness...`);
    const res = await apiRequest<{ machine: Machine; readiness: MachineReadiness }>(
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
    const res = await apiRequest<{ machine: Machine; readiness: MachineReadiness }>(conn, "POST", `/api/machines/${id}/readiness`, {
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
  const sub = args[0];
  const isResolve = sub === "approve" || sub === "deny";
  assertKnownFlags(
    flags,
    isResolve ? CONN_FLAGS : [...CONN_FLAGS, "json"],
    "riftor approvals [approve <id> | deny <id>] [--json]",
  );
  const conn = resolveClientConn(flags);
  if (isResolve) {
    const id = args[1];
    if (!id) throw new Error(`Usage: riftor approvals ${sub} <approvalId>`);
    const { approval } = await apiRequest<{ approval: ApprovalRequest }>(conn, "POST", `/api/approvals/${id}/resolve`, {
      approved: sub === "approve",
    });
    console.log(`${approval.id} -> ${approval.status}`);
    return;
  }
  const { approvals } = await apiRequest<{ approvals: ApprovalRequest[] }>(conn, "GET", "/api/approvals?status=pending");
  if (wantsJson(flags)) {
    printJson(jsonList("approvals", approvals));
    return;
  }
  if (approvals.length === 0) {
    console.log("No pending approvals.");
    return;
  }
  for (const a of approvals) {
    console.log(formatApprovalLine(a));
  }
}

async function cmdAttach(args: string[], flags: Record<string, string | boolean>) {
  assertKnownFlags(flags, CONN_FLAGS, "riftor attach <sessionId>");
  const sessionId = args[0];
  if (!sessionId) throw new Error("Usage: riftor attach <sessionId>");
  const conn = resolveClientConn(flags);
  for (const m of await fetchTranscript(conn, sessionId)) {
    console.log(`[${m.role}/${m.kind}] ${m.content}`);
  }

  const wsUrl = `${conn.baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(conn.token)}`;
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const event = JSON.parse(String(ev.data)) as ServerWsEvent;
    if (event.type === "session.delta" && event.sessionId === sessionId) {
      process.stdout.write(visibleText(event.delta));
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
      await apiRequest(conn, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/abort`);
      console.log("[aborted]");
      continue;
    }
    await apiRequest(
      conn,
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
      { message: trimmed },
      { timeoutMs: flags.timeout !== undefined ? conn.timeoutMs : null },
    );
  }
  ws.close();
  rl.close();
}

const TUI_USAGE = "riftor tui [--engagement <id>]";

async function cmdTui(args: string[], flags: Record<string, string | boolean>) {
  assertKnownFlags(flags, [...CONN_FLAGS, "engagement"], TUI_USAGE);
  if (args.length > 0) throw new Error(`Usage: ${TUI_USAGE}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("riftor tui needs an interactive terminal. In scripts, use `riftor status` or `riftor sessions list`.");
  }
  await runTui({
    conn: resolveClientConn(flags),
    terminal: processTerminal(),
    engagementId: flagStr(flags, "engagement"),
  });
}

async function cmdSessions(args: string[], flags: Record<string, string | boolean>) {
  const sub = args[0] || "list";
  const usage = "riftor sessions list [--json]";
  assertKnownFlags(flags, [...CONN_FLAGS, "json"], usage);
  if (sub !== "list") throw new Error(`Unknown sessions subcommand: ${sub}\nUsage: ${usage}`);
  const conn = resolveClientConn(flags);
  const { sessions } = await apiRequest<{ sessions: AgentSession[] }>(conn, "GET", "/api/sessions");
  if (wantsJson(flags)) {
    printJson(jsonList("sessions", sessions));
    return;
  }
  if (sessions.length === 0) {
    console.log("No sessions.");
    return;
  }
  for (const s of sessions) {
    console.log(formatSessionLine(s));
  }
}

async function cmdDoctor(flags: Record<string, string | boolean>) {
  assertKnownFlags(flags, [...CONN_FLAGS, "json"], "riftor doctor [--json]");
  const dataDir = resolve(flagStr(flags, "data-dir") || process.env.RIFTOR_DATA_DIR || join(homedir(), ".riftor"));
  const rawUrl = flagStr(flags, "url");
  const parsedUrl = rawUrl ? new URL(normalizeBaseUrl(rawUrl)) : undefined;
  const host = parsedUrl?.hostname ?? flagStr(flags, "host") ?? process.env.RIFTOR_HOST ?? "127.0.0.1";
  const port = parsedUrl
    ? parsedUrl.port
      ? Number(parsedUrl.port)
      : parsedUrl.protocol === "https:"
        ? 443
        : 80
    : (parsePort(flags.port) ?? 4777);

  const checks = await runDoctor({ dataDir, host, port });
  const summary = summarizeDoctor(checks);
  if (wantsJson(flags)) {
    printJson({ checks, summary });
  } else {
    console.log(formatDoctorReport(checks));
  }
  if (!summary.ok) process.exitCode = 1;
}

async function cmdUpdate(flags: Record<string, string | boolean>) {
  assertKnownFlags(flags, ["check", "no-build", "dir"], "riftor update [--check] [--no-build] [--dir <path>]");
  const explicitDir = flagStr(flags, "dir");
  // A Homebrew or installer-script binary updates itself to the latest release,
  // unless --dir points it at a source checkout instead.
  const standalone = explicitDir ? null : detectStandaloneInstall(process.execPath);
  if (standalone) {
    if (flags["no-build"]) throw new Error("--no-build only applies to source checkouts.");
    const result = await runStandaloneUpdate(standalone, {
      checkOnly: Boolean(flags.check),
      currentVersion: RIFTOR_VERSION,
      log: (line) => console.log(line),
    });
    console.log(formatStandaloneUpdateResult(result));
    return;
  }
  const root = resolveSourceRoot(explicitDir, [import.meta.dir, process.cwd()]);
  const result = await runUpdate({
    sourceRoot: root,
    checkOnly: Boolean(flags.check),
    skipBuild: Boolean(flags["no-build"]),
    log: (line) => console.log(line),
  });
  console.log(formatUpdateResult(result));
}

async function cmdTailscale(flags: Record<string, string | boolean>) {
  assertKnownFlags(flags, [...CONN_FLAGS, "json"], "riftor tailscale [--json]");
  const conn = resolveClientConn(flags);
  const ts = await apiRequest<TailscaleStatus>(conn, "GET", "/api/tailscale/status");
  if (wantsJson(flags)) {
    printJson(ts);
    return;
  }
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

const SHARE_USAGE =
  "riftor share create <label> [--role operator|viewer|admin] [--engagement <id>] [--expires-hours <hours>] | riftor share list | riftor share revoke <tokenId>";

async function cmdShare(args: string[], flags: Record<string, string | boolean>) {
  const sub = args[0] || "list";
  const allowed =
    sub === "create" ? [...CONN_FLAGS, "role", "engagement", "expires-hours"] : sub === "list" ? [...CONN_FLAGS, "json"] : CONN_FLAGS;
  assertKnownFlags(flags, allowed, SHARE_USAGE);
  const conn = resolveClientConn(flags);
  if (sub === "list") {
    const { tokens } = await apiRequest<{ tokens: AccessTokenRecord[] }>(conn, "GET", "/api/access/tokens");
    if (wantsJson(flags)) {
      printJson(jsonList("tokens", tokens));
      return;
    }
    for (const t of tokens) {
      console.log(formatShareTokenLine(t));
    }
    return;
  }
  if (sub === "create") {
    const label = args[1] || "tailscale-user";
    const role = parseRole(flags.role);
    const engagementId = flagStr(flags, "engagement");
    const expiresInHours = parseExpiresHours(flags["expires-hours"]);

    const { record, rawToken } = await apiRequest<{ record: AccessTokenRecord; rawToken: string }>(
      conn,
      "POST",
      "/api/access/tokens",
      { label, role, engagementId, expiresInHours },
    );
    const ts = await apiRequest<TailscaleStatus>(conn, "GET", "/api/tailscale/status").catch(() => null);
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
    await apiRequest(conn, "DELETE", `/api/access/tokens/${encodeURIComponent(id)}`);
    console.log(`Revoked token ${id}`);
    return;
  }
  throw new Error(`Unknown share subcommand: ${sub}`);
}

async function cmdNode(args: string[], flags: Record<string, string | boolean>) {
  const sub = args[0];
  if (sub === "join") {
    assertKnownFlags(
      flags,
      ["url", "token", "token-stdin", "name", "workdir", "machine-id"],
      NODE_JOIN_USAGE,
    );
    const url = args[1] || flagStr(flags, "url");
    if (!url) {
      throw new Error(NODE_JOIN_USAGE);
    }
    // Token via stdin/env preferred (keeps it out of argv/shell history and
    // sends it in the WS Authorization header, never the URL); --token kept.
    const token = await resolveNodeJoinToken({
      flagToken: flagStr(flags, "token"),
      tokenStdin: Boolean(flags["token-stdin"]),
    });
    const name = flagStr(flags, "name");
    const workdir = flagStr(flags, "workdir");
    const machineId = flagStr(flags, "machine-id");

    const stoppedFor = Promise.withResolvers<string>();
    const daemon = await startRiftorNodeDaemon({
      controlPlaneUrl: url,
      token,
      name,
      workdir,
      machineId,
      onNotice: (message) => console.log(`  ${new Date().toLocaleTimeString()}  ${message}.`),
      onStopped: stoppedFor.resolve,
    });
    const assignedId = await daemon.waitConnected(15_000);
    surviveUnexpectedErrors();
    console.log(`\n  Riftor Node Daemon connected as ${assignedId} -> ${url}`);
    console.log(`  Sessions remain live locally if transport briefly drops. Press Ctrl+C to disconnect.\n`);

    const interrupted = Promise.withResolvers<undefined>();
    onShutdown(() => interrupted.resolve(undefined));
    const reason = await Promise.race([stoppedFor.promise, interrupted.promise]);
    daemon.stop();
    if (reason) throw new Error(reason);
    return;
  }

  if (sub === "token") {
    const tokSub = args[1] || "list";
    assertKnownFlags(
      flags,
      tokSub === "create" ? [...CONN_FLAGS, "expires-hours"] : tokSub === "list" ? [...CONN_FLAGS, "json"] : CONN_FLAGS,
      "riftor node token create <label> [--expires-hours <hours>] | riftor node token list [--json] | riftor node token revoke <tokenId>",
    );
    const conn = resolveClientConn(flags);
    if (tokSub === "list") {
      const { tokens } = await apiRequest<{ tokens: NodeJoinTokenRecord[] }>(conn, "GET", "/api/nodes/tokens");
      if (wantsJson(flags)) {
        printJson(jsonList("tokens", tokens));
        return;
      }
      for (const t of tokens) {
        console.log(formatNodeTokenLine(t));
      }
      return;
    }
    if (tokSub === "create") {
      const label = args[2] || "remote-node";
      const expiresInHours = parseExpiresHours(flags["expires-hours"]);
      const res = await apiRequest<{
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
      await apiRequest(conn, "DELETE", `/api/nodes/tokens/${encodeURIComponent(id)}`);
      console.log(`Revoked node token ${id}`);
      return;
    }
    throw new Error(`Unknown node token subcommand: ${tokSub}`);
  }

  throw new Error(`Usage: riftor node join <url> [--token-stdin | --token <rfn_...>] | riftor node token create|list|revoke`);
}

async function main() {
  const { positional, flags } = parseCliArgs(process.argv.slice(2));
  const cmd = positional[0];
  const rest = positional.slice(1);

  if (flags.version || cmd === "version") {
    console.log(versionLine());
    return;
  }
  if (flags.help) {
    printHelp();
    return;
  }
  if (!cmd || cmd === "help") {
    assertKnownFlags(flags, [], "riftor help");
    printHelp();
    return;
  }

  if (cmd === "start") return await cmdStart(flags);
  if (cmd === "doctor") return await cmdDoctor(flags);
  if (cmd === "update") return await cmdUpdate(flags);
  if (cmd === "browser") {
    assertKnownFlags(flags, ["json", "dir", "force"], BROWSER_USAGE);
    process.exitCode = await runBrowserCommand(rest, flags);
    return;
  }
  if (cmd === "status") return await cmdStatus(flags);
  if (cmd === "tailscale") return await cmdTailscale(flags);
  if (cmd === "sessions") return await cmdSessions(rest, flags);
  if (cmd === "share") return await cmdShare(rest, flags);
  if (cmd === "node") return await cmdNode(rest, flags);
  if (cmd === "engagements") return await cmdEngagements(rest, flags);
  if (cmd === "machines") return await cmdMachines(rest, flags);
  if (cmd === "approvals") return await cmdApprovals(rest, flags);
  if (cmd === "attach") return await cmdAttach(rest, flags);
  if (cmd === "tui") return await cmdTui(rest, flags);
  if (cmd === "telemetry") {
    return await runTelemetryCommand(rest, flags, CONN_FLAGS, {
      fetchPreview: () => apiRequest<TelemetryPreview>(resolveClientConn(flags), "GET", "/api/settings/telemetry/preview"),
    });
  }

  printHelp();
  process.exitCode = 1;
}

protectTerminal();
main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
