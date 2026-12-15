import { buildAgentBaseEnv } from "./sessionEnv.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  isAddableHost,
  isMeaninglessAssistantFiller,
  normalizeHost,
  type AgentRole,
  type AgentSession,
  type ApprovalKind,
  type ApprovalRequest,
  type AvailableModel,
  type Engagement,
  type Machine,
  type OrchestrationEvent,
  type ProviderKind,
  type Loose,
  omitUndefined,
} from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import { loadSecrets } from "../config.ts";
import { newId } from "../db/ids.ts";
import type { RiftorStores } from "../db/stores.ts";
import { recordSessionTokenUsage } from "../telemetry/rollup.ts";
import { AcpClient, type AcpServerRequest } from "./acpClient.ts";
import { classifySessionError } from "./errorClassifier.ts";
import type { NodeHub, NodeSessionReconciliation } from "./nodeHub.ts";
import { PiRpcClient, type RpcUiRequestFrame } from "./piRpcClient.ts";
import { parseSessionStats } from "./sessionStats.ts";
import { buildSshBareRpcLaunch, buildSshRpcLaunch, stageExtensionToSshMachine } from "./sshTransport.ts";

/**
 * Typed error for approval conflicts and delivery failures. Transport drops
 * can be retried (`503`), while resolved approvals and runtime exits return `409`.
 */
export class ApprovalDeliveryError extends Error {
  readonly statusCode: 409 | 503;
  readonly retryable: boolean;
  readonly approval: ApprovalRequest | undefined;

  constructor(
    message: string,
    opts: { statusCode: 409 | 503; retryable: boolean; approval?: ApprovalRequest | undefined },
  ) {
    super(message);
    this.name = "ApprovalDeliveryError";
    this.statusCode = opts.statusCode;
    this.retryable = opts.retryable;
    this.approval = opts.approval;
  }
}

function approvalAlreadyResolved(approval: ApprovalRequest | null, id: string): ApprovalDeliveryError {
  return new ApprovalDeliveryError(`Approval already resolved: ${id}`, {
    statusCode: 409,
    retryable: false,
    approval: approval ?? undefined,
  });
}

export interface SessionTokenContext {
  sessionId: string;
  engagementId: string;
  machineId: string;
}

export type CreateSessionInput = Loose<{
  engagementId: string;
  machineId?: string;
  provider?: ProviderKind;
  role?: AgentRole;
  title?: string;
  model?: string;
  thinkingLevel?: string;
  workdir?: string;
  initialPrompt?: string;
  parentSessionId?: string;
  intentNodeId?: string;
  customCommand?: { command: string; args: string[] };
}>;

export interface SessionTurnResult {
  ok: boolean;
  error?: string;
}

interface LiveRuntime {
  kind: "pi_rpc" | "acp" | "remote_node";
  machineId?: string;
  piClient?: PiRpcClient;
  acpClient?: AcpClient;
  sessionToken: string;
  stopped?: boolean;
  lastTurnError: string | null;
  completedTurns: number;
  lastCompletedResult: SessionTurnResult | null;
  idleListeners: Array<(res: SessionTurnResult) => void>;
  /** ACP only: an in-flight `session/prompt` turn. */
  acpTurnActive?: boolean;
  /** ACP only: assistant text accumulated from `session/update` chunks. */
  acpTurnText?: string;
  /** ACP only: prompts received while a turn was in flight. */
  acpQueuedPrompts?: string[];
  /** Sequence watermark at `agent_start` so `agent_end` only checks this turn. */
  turnStartSeq?: number | undefined;
}

function extractTextFromAgentMessage(msg: unknown): { text: string; thinking: string; role: string } {
  if (!msg || typeof msg !== "object") return { text: "", thinking: "", role: "assistant" };
  const rec = msg as Record<string, unknown>;
  const role = typeof rec.role === "string" ? rec.role : "assistant";
  const content = rec.content;
  if (typeof content === "string") return { text: content, thinking: "", role };
  if (!Array.isArray(content)) return { text: "", thinking: "", role };

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") textParts.push(b.text);
    if (b.type === "thinking" && typeof b.thinking === "string") thinkingParts.push(b.thinking);
  }
  return { text: textParts.join("\n"), thinking: thinkingParts.join("\n"), role };
}

function extractToolOutputText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return JSON.stringify(result ?? "");
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    return rec.content
      .map((item) =>
        item && typeof item === "object" && "text" in item
          ? String((item as Record<string, unknown>).text)
          : JSON.stringify(item),
      )
      .join("\n");
  }
  return JSON.stringify(result);
}

/** Flattens ACP content blocks (text, or nested content) into plain text. */
function extractAcpContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractAcpContentText(rec.content);
  }
  return "";
}

const TERMINAL_SESSION_STATUSES: ReadonlySet<AgentSession["status"]> = new Set([
  "stopped",
  "settled",
  "archived",
]);

function isTerminalSessionStatus(status: AgentSession["status"]): boolean {
  return TERMINAL_SESSION_STATUSES.has(status);
}

function buildSessionBaseEnv(
  source: Record<string, string | undefined>,
  role: AgentRole,
  reconKeys: Loose<{ shodanApiKey?: string; githubToken?: string }>,
): Record<string, string> {
  const env = buildAgentBaseEnv(source);
  // OSINT credentials are only needed by the recon path. Injecting them into
  // every session would expose them to any prompt-injected bash command.
  if (role === "recon") {
    if (reconKeys.shodanApiKey) env.SHODAN_API_KEY = reconKeys.shodanApiKey;
    if (reconKeys.githubToken) env.GITHUB_TOKEN = reconKeys.githubToken;
  }
  return env;
}

export class SessionManager {
  private static readonly STDERR_COALESCE_MS = 250;
  private static readonly STDERR_FLUSH_CHARS = 8_192;
  private static readonly MAX_ACP_TURN_TEXT_CHARS = 512_000;
  private static readonly MAX_RETIRED_SESSIONS = 2_000;

  private readonly runtimes = new Map<string, LiveRuntime>();
  private readonly sessionTokens = new Map<string, SessionTokenContext>();
  private readonly pendingUiToApproval = new Map<string, string>();
  private readonly budgetTurnOverrides = new Set<string>();
  /** Sessions whose runtime was torn down; late frames from it must be ignored. */
  private readonly retiredRuntimeSessions = new Set<string>();
  private readonly stderrBuffers = new Map<
    string,
    { chunks: string[]; chars: number; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly modelCache = new Map<string, { fetchedAt: number; models: AvailableModel[] }>();
  private readonly nodeDisconnectGraceMs: number;
  private readonly nodeDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private browserHooks?: {
    onBrowserInstallApproved?: (machineId: string, approval: ApprovalRequest) => void | Promise<void>;
    onSessionClosed?: (sessionId: string) => void | Promise<void>;
    onEngagementScopeUpdated?: (engagementId: string, scope: Engagement["scope"]) => void | Promise<void>;
  };
  private actualServerPort: number;
  private shuttingDown = false;

  constructor(
    private readonly stores: RiftorStores,
    private readonly wsHub: WsHub,
    private readonly config: RiftorConfig,
    private readonly nodeHub?: NodeHub,
    options?: { nodeDisconnectGraceMs?: number },
  ) {
    this.actualServerPort = config.port;
    this.nodeDisconnectGraceMs = options?.nodeDisconnectGraceMs ?? 60_000;
    this.nodeHub?.setSessionEventHandlers({
      onFrame: (sessionId, frame) => this.handlePiFrame(sessionId, frame),
      onUiRequest: (sessionId, req) => this.handleUiRequest(sessionId, req),
      onStderr: (sessionId, chunk) => this.enqueueStderrDiagnostic(sessionId, chunk),
      onExit: (sessionId, code) => {
        const activeRt = this.runtimes.get(sessionId);
        if (activeRt && activeRt.kind === "remote_node") {
          this.handleProcessExit(sessionId, activeRt, code);
        }
      },
      onNodeDisconnected: (machineId) => this.handleNodeDisconnected(machineId),
      onNodeReconnected: (machineId) => this.handleNodeReconnected(machineId),
      onSessionsReconciled: (result) => this.handleSessionsReconciled(result),
    });
  }

  private clearNodeDisconnectTimer(machineId: string): void {
    const existing = this.nodeDisconnectTimers.get(machineId);
    if (existing) {
      clearTimeout(existing);
      this.nodeDisconnectTimers.delete(machineId);
    }
  }

  private getPendingApprovalSessionIds(): Set<string> {
    return new Set(this.stores.listApprovals("pending").map((a) => a.sessionId));
  }

  /**
   * After a control-plane restart, sessions on remote nodes are left live and
   * waiting (see `reconcileStaleOnStartup`). Treat each such node as freshly
   * disconnected: surface `machine_offline` now and escalate after the grace
   * window unless the node reconnects, whose `node.hello` then reattaches the
   * sessions it still runs and retires the rest.
   */
  awaitRemoteNodesAfterRestart(machineIds: readonly string[]): void {
    for (const machineId of machineIds) {
      if (this.nodeHub?.isConnected(machineId)) continue;
      this.handleNodeDisconnected(machineId);
    }
  }

  private handleNodeDisconnected(machineId: string): void {
    if (this.shuttingDown) return;
    this.clearNodeDisconnectTimer(machineId);

    const sessions = this.stores
      .listSessions()
      .filter(
        (s) =>
          s.machineId === machineId &&
          s.status !== "settled" &&
          s.status !== "archived" &&
          s.status !== "stopped",
      );

    if (sessions.length === 0) return;

    const pendingApprovalSessions = this.getPendingApprovalSessionIds();
    let hasEscalatableSessions = false;

    for (const s of sessions) {
      const hasApprovalBlock =
        s.status === "blocked" &&
        (pendingApprovalSessions.has(s.id) || s.errorCategory === "approval_blocked");
      if (hasApprovalBlock || s.status === "error") {
        const updated = this.stores.updateSessionState(s.id, {
          connectionWarning: "machine_offline",
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
        continue;
      }

      hasEscalatableSessions = true;
      const updated = this.stores.updateSessionState(s.id, {
        connectionWarning: "machine_offline",
        errorCategory: "machine_offline",
        statusDetail: "Remote node disconnected — waiting for reconnect...",
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    }

    if (!hasEscalatableSessions) return;

    const timer = setTimeout(() => {
      this.nodeDisconnectTimers.delete(machineId);
      if (this.shuttingDown) return;
      if (this.nodeHub?.isConnected(machineId)) return;

      try {
        const currentPending = this.getPendingApprovalSessionIds();
        const stillLive = this.stores
          .listSessions()
          .filter(
            (s) =>
              s.machineId === machineId &&
              s.status !== "settled" &&
              s.status !== "archived" &&
              s.status !== "stopped",
          );

        for (const s of stillLive) {
          const hasApprovalBlock =
            s.status === "blocked" &&
            (currentPending.has(s.id) || s.errorCategory === "approval_blocked");
          if (hasApprovalBlock || s.status === "error") continue;

          const escalated = this.stores.updateSessionState(s.id, {
            status: "blocked",
            connectionWarning: "machine_offline",
            errorCategory: "machine_offline",
            statusDetail: "Remote node offline past reconnect window — check Node Fleet to reconnect",
          });
          if (escalated) this.wsHub.broadcast({ type: "session.updated", session: escalated });
        }
      } catch {
        // ignore if DB closed concurrently during shutdown
      }
    }, this.nodeDisconnectGraceMs);

    this.nodeDisconnectTimers.set(machineId, timer);
  }

  private handleNodeReconnected(machineId: string): void {
    this.clearNodeDisconnectTimer(machineId);
    if (this.shuttingDown) return;

    const pendingApprovalSessions = this.getPendingApprovalSessionIds();
    const sessions = this.stores
      .listSessions()
      .filter((s) => s.machineId === machineId && s.connectionWarning === "machine_offline");

    for (const s of sessions) {
      const hasPendingApproval = pendingApprovalSessions.has(s.id);
      const isApprovalBlocked = hasPendingApproval || s.errorCategory === "approval_blocked";

      if (isApprovalBlocked) {
        const updated = this.stores.updateSessionState(s.id, {
          connectionWarning: null,
          ...(hasPendingApproval && s.errorCategory === "machine_offline"
            ? { errorCategory: "approval_blocked" }
            : {}),
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
        continue;
      }

      if (s.status === "error") {
        const updated = this.stores.updateSessionState(s.id, {
          connectionWarning: null,
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
        continue;
      }

      const clearOfflineCategory = s.errorCategory === "machine_offline";
      const shouldRestoreIdle = s.status === "blocked" && clearOfflineCategory;
      const updated = this.stores.updateSessionState(s.id, {
        connectionWarning: null,
        ...(clearOfflineCategory ? { errorCategory: null, statusDetail: null } : {}),
        ...(shouldRestoreIdle ? { status: "idle" } : {}),
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    }
  }

  /**
   * Runtime-level glue for `NodeHub.reconcileSessions` (after `node.hello`):
   * - lost sessions: tear down a stale runtime, release idle waiters, expire
   *   pending approvals, and notify browser hooks;
   * - reattached sessions: re-adopt the live node session when this control
   *   plane has no runtime for it (e.g. after a control-plane restart), so
   *   incoming frames are accepted again.
   */
  private handleSessionsReconciled(result: NodeSessionReconciliation): void {
    if (this.shuttingDown) return;

    for (const sessionId of result.lostSessionIds) {
      const rt = this.runtimes.get(sessionId);
      if (rt) {
        rt.stopped = true;
        this.markSessionRetired(sessionId);
        this.sessionTokens.delete(rt.sessionToken);
        this.budgetTurnOverrides.delete(sessionId);
        rt.piClient?.stop();
        rt.acpClient?.stop();
        this.runtimes.delete(sessionId);
        const listeners = rt.idleListeners.splice(0, rt.idleListeners.length);
        for (const listener of listeners) listener({ ok: false, error: "machine_offline" });
      }

      const pending = this.stores.listApprovals("pending").filter((a) => a.sessionId === sessionId);
      for (const approval of pending) {
        const resolved = this.stores.resolveApproval(
          approval.id,
          "expired",
          "Session was lost after node reconnect",
          undefined,
          "System",
        );
        if (resolved) this.wsHub.broadcast({ type: "approval.resolved", approval: resolved });
      }

      void Promise.resolve(this.browserHooks?.onSessionClosed?.(sessionId)).catch(() => {});
    }

    for (const sessionId of result.reattachedSessionIds) {
      if (this.runtimes.has(sessionId)) continue;
      const session = this.stores.getSession(sessionId);
      if (!session || isTerminalSessionStatus(session.status)) continue;
      this.retiredRuntimeSessions.delete(sessionId);
      this.runtimes.set(sessionId, {
        kind: "remote_node",
        machineId: result.machineId,
        // The real token lives in the node process; this control plane cannot
        // recover it after a restart, so an empty token means nothing to revoke.
        sessionToken: "",
        lastTurnError: null,
        completedTurns: 0,
        lastCompletedResult: null,
        idleListeners: [],
      });
    }
  }

  setServerPort(port: number): void {
    this.actualServerPort = port;
  }

  setBrowserHooks(hooks: {
    onBrowserInstallApproved?: (machineId: string, approval: ApprovalRequest) => void | Promise<void>;
    onSessionClosed?: (sessionId: string) => void | Promise<void>;
    onEngagementScopeUpdated?: (engagementId: string, scope: Engagement["scope"]) => void | Promise<void>;
  }): void {
    this.browserHooks = hooks;
  }

  verifySessionToken(token: string): SessionTokenContext | null {
    return this.sessionTokens.get(token) ?? null;
  }

  private emitOrchestrationEvent(input: Omit<OrchestrationEvent, "id" | "createdAt">): OrchestrationEvent {
    const event = this.stores.addOrchestrationEvent(input);
    this.wsHub.broadcast({ type: "orchestration.event", event });
    return event;
  }

  private markSessionRetired(sessionId: string): void {
    if (this.retiredRuntimeSessions.has(sessionId)) {
      this.retiredRuntimeSessions.delete(sessionId);
    } else if (this.retiredRuntimeSessions.size >= SessionManager.MAX_RETIRED_SESSIONS) {
      const oldest = this.retiredRuntimeSessions.values().next().value;
      if (oldest !== undefined) this.retiredRuntimeSessions.delete(oldest);
    }
    this.retiredRuntimeSessions.add(sessionId);
  }

  private teardownRuntime(sessionId: string): void {
    this.flushStderrBuffer(sessionId);
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    rt.stopped = true;
    this.markSessionRetired(sessionId);
    this.sessionTokens.delete(rt.sessionToken);
    this.budgetTurnOverrides.delete(sessionId);
    if (rt.kind === "remote_node" && rt.machineId && this.nodeHub) {
      this.nodeHub.stopRemoteSession(rt.machineId, sessionId);
    }
    rt.piClient?.stop();
    rt.acpClient?.stop();
    this.runtimes.delete(sessionId);
    void Promise.resolve(this.browserHooks?.onSessionClosed?.(sessionId)).catch(() => {});
  }

  private resolveMachineAndBinary(
    machineId: string | undefined,
    provider: ProviderKind,
  ): { machine: Machine; binary: string } {
    const machines = this.stores.listMachines();
    const chosen =
      (machineId ? machines.find((m) => m.id === machineId) : undefined) ??
      machines.find((m) => m.kind === "local") ??
      machines[0];
    if (!chosen) throw new Error("No machine registered");

    const providers = chosen.capabilities.providers;
    const binary =
      provider === "omp"
        ? providers.omp || "omp"
        : provider === "pi"
          ? providers.pi || "pi"
          : providers.omp || providers.pi || "omp";

    return { machine: chosen, binary };
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    if (input.parentSessionId) {
      const parent = this.stores.getSession(input.parentSessionId);
      if (!parent) throw new Error(`Parent session not found: ${input.parentSessionId}`);
      if (parent.engagementId !== engagement.id) throw new Error("Parent session belongs to another engagement");
    }

    const provider: ProviderKind = input.provider ?? "omp";
    const role: AgentRole = input.role ?? "operator";
    const { machine, binary } = this.resolveMachineAndBinary(input.machineId, provider);
    const isRemote = machine.kind === "ssh" || machine.kind === "remote_daemon";
    const workdir =
      input.workdir ||
      (isRemote ? machine.remoteWorkdir || `/tmp/riftor/${engagement.slug}` : engagement.workdir);

    const sessionId = newId("ses");
    const sessionDir = isRemote
      ? `~/.riftor/sessions/${sessionId}`
      : join(this.config.dataDir, "sessions", sessionId);

    const session = this.stores.createSessionRecord({
      id: sessionId,
      engagementId: engagement.id,
      machineId: machine.id,
      provider,
      role,
      title: input.title || `${role} (${machine.name})`,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      workdir,
      sessionDir,
      parentSessionId: input.parentSessionId,
      intentNodeId: input.intentNodeId,
    });
    this.wsHub.broadcast({ type: "session.updated", session });

    if (input.parentSessionId) {
      const parentUpdated = this.stores.updateSessionState(input.parentSessionId, {
        lastActivity: `Delegated ${role}: ${session.title}`,
      });
      if (parentUpdated) this.wsHub.broadcast({ type: "session.updated", session: parentUpdated });
      this.emitOrchestrationEvent({
        engagementId: engagement.id,
        kind: "delegate",
        fromSessionId: input.parentSessionId,
        toSessionId: session.id,
        label: `Delegated ${role}`,
        detail: session.title,
      });
    }

    try {
      return await this.launchRuntime(session, engagement, machine, binary, {
        continueSession: false,
        initialPrompt: input.initialPrompt,
        customCommand: input.customCommand,
      });
    } catch (err) {
      const latest = this.stores.getSession(session.id);
      if (latest && latest.status !== "error") {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errored = this.stores.updateSessionState(session.id, {
          status: "error",
          statusDetail: errMsg,
          errorCategory: classifySessionError(errMsg),
        })!;
        this.wsHub.broadcast({ type: "session.updated", session: errored });
        this.recordDiagnostic(session.id, errMsg, true);
      }
      throw err;
    }
  }

  async resumeSession(sessionId: string): Promise<AgentSession> {
    const session = this.stores.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (this.runtimes.has(sessionId)) return session;

    const engagement = this.stores.getEngagement(session.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${session.engagementId}`);
    const { machine, binary } = this.resolveMachineAndBinary(session.machineId, session.provider);

    const updated = this.stores.updateSessionState(session.id, {
      status: "starting",
      statusDetail: "Resuming session...",
      errorCategory: null,
      connectionWarning: null,
      settledAt: null,
      archivedAt: null,
      lastActivity: "Resuming session...",
    })!;
    this.wsHub.broadcast({ type: "session.updated", session: updated });

    return await this.launchRuntime(updated, engagement, machine, binary, {
      continueSession: true,
    });
  }

  private async launchRuntime(
    session: AgentSession,
    engagement: Engagement,
    machine: Machine,
    binary: string,
    opts: Loose<{
      continueSession: boolean;
      initialPrompt?: string;
      customCommand?: { command: string; args: string[] };
    }>,
  ): Promise<AgentSession> {
    const sessionToken = randomBytes(24).toString("hex");
    this.sessionTokens.set(sessionToken, {
      sessionId: session.id,
      engagementId: engagement.id,
      machineId: machine.id,
    });

    const secrets = loadSecrets(this.config.dataDir);
    const nonce = randomBytes(8).toString("hex");
    const remoteTunnelPort = 39000 + Math.floor(Math.random() * 8000);
    const apiUrl =
      machine.kind === "ssh"
        ? `http://127.0.0.1:${remoteTunnelPort}`
        : `http://127.0.0.1:${this.actualServerPort}`;

    const localEnv: Record<string, string> = buildSessionBaseEnv(
      machine.kind === "local" ? process.env : {},
      session.role,
      { shodanApiKey: secrets.shodanApiKey, githubToken: secrets.githubToken },
    );

    const injectedEnv: Record<string, string> = {
      // Only an allowlisted subset of this host's environment reaches a local
      // session (PATH, HOME, locale, ...). Remote sessions get none of it:
      // their host/daemon owns HOME/PATH. Riftor, proxy and OSINT secrets are
      // never inherited; recon keys are added for recon sessions only.
      ...localEnv,
      RIFTOR_API_URL: apiUrl,
      RIFTOR_SESSION_TOKEN: sessionToken,
      RIFTOR_ENGAGEMENT_ID: engagement.id,
      RIFTOR_SESSION_ID: session.id,
      RIFTOR_ROLE: session.role,
      RIFTOR_NOISE_PROFILE: engagement.noiseProfile,
      RIFTOR_NONCE: nonce,
    };

    if (machine.kind === "remote_daemon" && !opts.customCommand) {
      if (!this.nodeHub) throw new Error("NodeHub is not configured");
      const nodeRt: LiveRuntime = {
        kind: "remote_node",
        machineId: machine.id,
        sessionToken,
        lastTurnError: null,
        completedTurns: 0,
        lastCompletedResult: null,
        idleListeners: [],
      };
      this.runtimes.set(session.id, nodeRt);
      try {
        const started = await this.nodeHub.startRemoteSession(machine.id, {
          sessionId: session.id,
          engagementId: engagement.id,
          machineId: machine.id,
          provider: session.provider,
          binary,
          role: session.role,
          workdir: session.workdir,
          model: session.model,
          thinkingLevel: session.thinkingLevel,
          continueSession: opts.continueSession,
          env: injectedEnv,
        });
        const ready = this.stores.updateSessionState(session.id, {
          status: "idle",
          statusDetail: null,
          errorCategory: null,
          ...(started.model ? { model: started.model } : {}),
          ...(started.thinkingLevel ? { thinkingLevel: started.thinkingLevel } : {}),
        })!;
        this.wsHub.broadcast({ type: "session.updated", session: ready });
        if (opts.initialPrompt) {
          await this.sendPrompt(session.id, opts.initialPrompt);
        }
        return this.stores.getSession(session.id)!;
      } catch (err) {
        this.runtimes.delete(session.id);
        this.markSessionRetired(session.id);
        this.sessionTokens.delete(sessionToken);
        this.nodeHub.stopRemoteSession(machine.id, session.id);
        const errMsg = err instanceof Error ? err.message : String(err);
        const errored = this.stores.updateSessionState(session.id, {
          status: "error",
          statusDetail: errMsg,
          errorCategory: classifySessionError(errMsg),
        })!;
        this.wsHub.broadcast({ type: "session.updated", session: errored });
        this.recordDiagnostic(session.id, errMsg, true);
        throw err;
      }
    }

    let spawnCommand = binary;
    let spawnArgs: string[] = [];
    let spawnCwd: string | undefined = session.workdir;

    if (opts.customCommand) {
      // New engagements get their folder in the background. Without one, starting
      // a process fails as if the command were missing.
      mkdirSync(session.workdir, { recursive: true });
      spawnCommand = opts.customCommand.command;
      spawnArgs = opts.customCommand.args;
    } else if (machine.kind === "ssh") {
      await stageExtensionToSshMachine(machine, this.config.extensionBundlePath);
      const launch = buildSshRpcLaunch({
        machine,
        remoteBinary: binary,
        provider: session.provider,
        workdir: session.workdir,
        sessionId: session.id,
        continueSession: opts.continueSession,
        localServerPort: this.actualServerPort,
        remoteTunnelPort,
        env: injectedEnv,
      });
      spawnCommand = launch.command;
      spawnArgs = launch.args;
      spawnCwd = undefined;
    } else {
      mkdirSync(session.workdir, { recursive: true });
      const localSessionDir = session.sessionDir || join(this.config.dataDir, "sessions", session.id);
      mkdirSync(localSessionDir, { recursive: true });
      const extArgs = existsSync(this.config.extensionBundlePath)
        ? ["--no-extensions", "-e", this.config.extensionBundlePath]
        : ["--no-extensions"];
      spawnArgs = [
        "--mode",
        session.provider === "acp" ? "acp" : "rpc",
        "--session-dir",
        localSessionDir,
        ...(opts.continueSession ? ["--continue"] : []),
        ...extArgs,
      ];
      if (session.model) spawnArgs.push("--model", session.model);
      if (session.thinkingLevel) spawnArgs.push("--thinking", session.thinkingLevel);
    }

    if (session.provider === "acp") {
      const acpRt: LiveRuntime = {
        kind: "acp",
        sessionToken,
        lastTurnError: null,
        completedTurns: 0,
        lastCompletedResult: null,
        idleListeners: [],
      };
      const acpClient = new AcpClient({
        command: spawnCommand,
        args: spawnArgs,
        cwd: spawnCwd,
        env: injectedEnv,
        handlers: {
          onNotification: (method, params) => this.handleAcpNotification(session.id, acpRt, method, params),
          onRequest: (req) => this.handleAcpRequest(session.id, acpRt, req),
          onStderr: (chunk) => {
            if (!acpRt.stopped && this.runtimes.get(session.id) === acpRt) {
              this.enqueueStderrDiagnostic(session.id, chunk);
            }
          },
          onExit: (code) => this.handleProcessExit(session.id, acpRt, code),
        },
      });
      acpRt.acpClient = acpClient;
      try {
        acpClient.start();
        await acpClient.initialize(session.workdir);
      } catch (err) {
        acpRt.stopped = true;
        acpClient.stop();
        this.markSessionRetired(session.id);
        this.sessionTokens.delete(sessionToken);
        const errMsg = err instanceof Error ? err.message : String(err);
        const errored = this.stores.updateSessionState(session.id, {
          status: "error",
          statusDetail: errMsg,
          errorCategory: classifySessionError(errMsg),
        })!;
        this.wsHub.broadcast({ type: "session.updated", session: errored });
        this.recordDiagnostic(session.id, errMsg, true);
        throw err;
      }
      this.runtimes.set(session.id, acpRt);
      this.retiredRuntimeSessions.delete(session.id);
      const idleSession = this.stores.updateSessionState(session.id, { status: "idle", statusDetail: null })!;
      this.wsHub.broadcast({ type: "session.updated", session: idleSession });
      if (opts.initialPrompt) {
        // ACP prompt dispatch returns as soon as the turn is sent; its
        // completion is handled asynchronously like a pi `agent_end` frame.
        try {
          await this.sendPrompt(session.id, opts.initialPrompt);
        } catch (err) {
          // Dispatch failed before the turn started: don't leave a live runtime
          // behind for a session whose creation is about to fail.
          this.teardownRuntime(session.id);
          throw err;
        }
      }
      return this.stores.getSession(session.id) ?? idleSession;
    }

    const piRt: LiveRuntime = {
      kind: "pi_rpc",
      sessionToken,
      lastTurnError: null,
      completedTurns: 0,
      lastCompletedResult: null,
      idleListeners: [],
    };
    const piClient = new PiRpcClient({
      command: spawnCommand,
      args: spawnArgs,
      cwd: spawnCwd,
      env: injectedEnv,
      handlers: {
        onFrame: (frame) => this.handlePiFrame(session.id, frame),
        onUiRequest: (req) => this.handleUiRequest(session.id, req),
        onStderr: (chunk) => this.enqueueStderrDiagnostic(session.id, chunk),
        onExit: (code) => this.handleProcessExit(session.id, piRt, code),
      },
    });
    piRt.piClient = piClient;

    try {
      piClient.start();
      this.runtimes.set(session.id, piRt);
      this.retiredRuntimeSessions.delete(session.id);
      const state = await piClient.getState(12_000);
      const modelObj = state?.model as Record<string, unknown> | undefined;
      const modelName =
        modelObj && typeof modelObj.provider === "string" && typeof modelObj.id === "string"
          ? `${modelObj.provider}/${modelObj.id}`
          : session.model;
      const thinkingLevel =
        typeof state?.thinkingLevel === "string" ? state.thinkingLevel : session.thinkingLevel;

      const ready = this.stores.updateSessionState(session.id, {
        status: "idle",
        statusDetail: null,
        errorCategory: null,
        ...(modelName ? { model: modelName } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      })!;
      this.wsHub.broadcast({ type: "session.updated", session: ready });
    } catch (err) {
      // A failed launch must not leave a live process, runtime entry or session
      // token behind: Resume would no-op on the stale runtime and the agent
      // process would keep running with a valid token.
      piRt.stopped = true;
      piClient.stop();
      if (this.runtimes.get(session.id) === piRt) this.runtimes.delete(session.id);
      this.markSessionRetired(session.id);
      this.sessionTokens.delete(sessionToken);
      const errMsg = err instanceof Error ? err.message : String(err);
      const errored = this.stores.updateSessionState(session.id, {
        status: "error",
        statusDetail: errMsg,
        errorCategory: classifySessionError(errMsg),
      })!;
      this.wsHub.broadcast({ type: "session.updated", session: errored });
      this.recordDiagnostic(session.id, errMsg, true);
      throw err;
    }

    if (opts.initialPrompt) {
      await this.sendPrompt(session.id, opts.initialPrompt);
    }
    return this.stores.getSession(session.id)!;
  }

  onSessionIdle(sessionId: string, cb: (result: SessionTurnResult) => void): void {
    const rt = this.runtimes.get(sessionId);
    const ses = this.stores.getSession(sessionId);
    if (!rt) {
      cb(
        ses?.status === "error"
          ? { ok: false, error: ses.statusDetail || "Session failed" }
          : { ok: true },
      );
      return;
    }
    if (rt.completedTurns > 0 && rt.lastCompletedResult && ses && (ses.status === "idle" || ses.status === "error")) {
      const res = rt.lastCompletedResult;
      queueMicrotask(() => cb(res));
      return;
    }
    rt.idleListeners.push(cb);
  }

  private handlePiFrame(sessionId: string, frame: Record<string, unknown>): void {
    const session = this.stores.getSession(sessionId);
    if (!session) return;
    // Late frames must never resurrect a terminal session (or re-notify its
    // parent), and frames from a runtime that was already torn down are stale.
    if (isTerminalSessionStatus(session.status)) return;
    const rt = this.runtimes.get(sessionId);
    if (!rt && this.retiredRuntimeSessions.has(sessionId)) return;
    const type = String(frame.type || "");
    if (type === "agent_start") {
      if (!rt || rt.stopped) return;
      rt.lastTurnError = null;
      rt.turnStartSeq = Number(
        (
          this.stores.db
            .query("SELECT COALESCE(MAX(seq), 0) AS m FROM session_messages WHERE session_id = ?")
            .get(sessionId) as { m: number } | null
        )?.m ?? 0,
      );
      const updated = this.stores.updateSessionState(sessionId, {
        status: "working",
        statusDetail: null,
        errorCategory: null,
        connectionWarning: null,
        lastActivity: "Thinking & executing…",
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
      return;
    }

    if (type === "agent_end") {
      const turnError = rt?.lastTurnError ?? null;
      if (rt) rt.lastTurnError = null;
      const afterSeq = rt?.turnStartSeq ?? 0;
      if (rt) rt.turnStartSeq = undefined;

      const candidateRows = this.stores.db
        .query(
          "SELECT content FROM session_messages WHERE session_id = ? AND role = 'assistant' AND seq > ? ORDER BY seq DESC LIMIT 20",
        )
        .all(sessionId, afterSeq) as Array<{ content: string }>;
      const latestAssistant = candidateRows.find((m) => !isMeaninglessAssistantFiller(m.content));
      const latestText = latestAssistant?.content?.trim() ?? "";

      this.finishTurn(sessionId, rt, turnError, latestText);

      if (rt?.piClient) {
        void rt.piClient
          .request({ type: "get_session_stats" }, 2_000)
          .then((res) => {
            if (!res.success) return;
            const currentRt = this.runtimes.get(sessionId);
            if (currentRt && currentRt !== rt) return;
            this.applySessionStats(sessionId, res.data);
          })
          .catch(() => {});
      } else if (rt?.kind === "remote_node" && rt.machineId && this.nodeHub) {
        void this.nodeHub
          .getRemoteSessionStats(rt.machineId, sessionId)
          .then((data) => {
            const currentRt = this.runtimes.get(sessionId);
            if (currentRt && currentRt !== rt) return;
            this.applySessionStats(sessionId, data);
          })
          .catch(() => {});
      }
      return;
    }

    if (type === "message_update") {
      const ev = frame.assistantMessageEvent as Record<string, unknown> | undefined;
      if (ev?.type === "text_delta" && typeof ev.delta === "string") {
        this.wsHub.broadcast({ type: "session.delta", sessionId, kind: "text", delta: ev.delta });
      } else if (ev?.type === "thinking_delta" && typeof ev.delta === "string") {
        this.wsHub.broadcast({ type: "session.delta", sessionId, kind: "thinking", delta: ev.delta });
      }
      return;
    }

    if (type === "message_end") {
      const msgObj = (frame.message ?? {}) as Record<string, unknown>;
      const stopReason = typeof msgObj.stopReason === "string" ? msgObj.stopReason : undefined;
      const errorMessage = typeof msgObj.errorMessage === "string" ? msgObj.errorMessage : undefined;
      const errorStatus = msgObj.errorStatus !== undefined ? String(msgObj.errorStatus) : undefined;
      const extracted = extractTextFromAgentMessage(msgObj);

      if (stopReason === "error" || errorMessage) {
        const modelTag = [msgObj.provider, msgObj.model].filter(Boolean).join("/");
        const detail = errorMessage || (errorStatus ? `HTTP ${errorStatus}` : "Provider turn failed");
        const content = modelTag ? `Provider error (${modelTag}): ${detail}` : `Provider error: ${detail}`;
        if (rt) rt.lastTurnError = content;
        const errMsg = this.stores.appendSessionMessage({
          sessionId,
          role: "system",
          kind: "error",
          content,
          isError: true,
        });
        this.wsHub.broadcast({ type: "session.message", message: errMsg });
      }

      if (extracted.role === "assistant" && !isMeaninglessAssistantFiller(extracted.text)) {
        const msg = this.stores.appendSessionMessage({
          sessionId,
          role: "assistant",
          kind: "text",
          content: extracted.text,
        });
        this.wsHub.broadcast({ type: "session.message", message: msg });
      }
      return;
    }

    if (type === "tool_execution_start") {
      const toolName = String(frame.toolName || "tool");
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "tool",
        kind: "tool_call",
        toolName,
        toolCallId: typeof frame.toolCallId === "string" ? frame.toolCallId : undefined,
        toolInput: (frame.args as Record<string, unknown>) ?? {},
        content: `Running ${toolName}`,
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
      const actUpd = this.stores.updateSessionState(sessionId, { lastActivity: `Running ${toolName}` });
      if (actUpd) this.wsHub.broadcast({ type: "session.updated", session: actUpd });
      return;
    }

    if (type === "tool_execution_end") {
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "tool",
        kind: "tool_result",
        toolName: String(frame.toolName || "tool"),
        toolCallId: typeof frame.toolCallId === "string" ? frame.toolCallId : undefined,
        content: extractToolOutputText(frame.result).slice(0, 12000),
        isError: Boolean(frame.isError),
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
    }
  }

  /**
   * Shared turn-completion path for every runtime kind: persists the final
   * session state, reports to a parent orchestrator and drains idle listeners
   * exactly once per completed turn.
   */
  private finishTurn(
    sessionId: string,
    rt: LiveRuntime | undefined,
    turnError: string | null,
    latestText: string,
    activity?: string,
  ): void {
    const current = this.stores.getSession(sessionId);
    // A late turn completion from a runtime that was already stopped or from a
    // settled/archived session must not resurrect it or re-notify its parent.
    if (!current || isTerminalSessionStatus(current.status)) return;

    const summary = latestText.trim() ? latestText.replace(/\s+/g, " ").slice(0, 260) : undefined;
    const updated = this.stores.updateSessionState(sessionId, {
      status: turnError ? "error" : "idle",
      statusDetail: turnError,
      errorCategory: turnError ? classifySessionError(turnError) : null,
      ...(summary ? { summary } : {}),
      lastActivity: activity ?? (turnError ? "Turn failed" : "Turn completed"),
    });
    if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });

    if (updated?.parentSessionId && !rt?.stopped) {
      this.notifyParentOfChildCompletion(updated, latestText, turnError);
    }

    if (rt) {
      const result: SessionTurnResult = turnError ? { ok: false, error: turnError } : { ok: true };
      rt.completedTurns += 1;
      rt.lastCompletedResult = result;
      const listeners = rt.idleListeners.splice(0, rt.idleListeners.length);
      for (const fn of listeners) fn(result);
    }
  }

  /** Records cumulative usage reported by the runtime's `get_session_stats`. */
  private applySessionStats(sessionId: string, data: unknown): void {
    const stats = parseSessionStats(data);
    if (stats.costUsd !== undefined) {
      const updated = this.stores.updateSessionState(sessionId, { costUsd: stats.costUsd });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    }
    if (stats.tokens !== undefined) {
      const session = this.stores.getSession(sessionId);
      if (session) {
        try {
          recordSessionTokenUsage(this.stores.db, session, stats.tokens);
        } catch {
          // never fail turn handling over telemetry bookkeeping
        }
      }
    }
  }

  private handleAcpNotification(
    sessionId: string,
    rt: LiveRuntime,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (rt.stopped || this.runtimes.get(sessionId) !== rt || this.retiredRuntimeSessions.has(sessionId)) return;
    const session = this.stores.getSession(sessionId);
    if (!session || isTerminalSessionStatus(session.status)) return;
    if (method !== "session/update") return;
    const update = params.update;
    if (!update || typeof update !== "object") return;
    const u = update as Record<string, unknown>;
    const kind = typeof u.sessionUpdate === "string" ? u.sessionUpdate : "";

    if (kind === "agent_message_chunk") {
      const text = extractAcpContentText(u.content);
      if (!text) return;
      const cur = rt.acpTurnText ?? "";
      if (cur.length < SessionManager.MAX_ACP_TURN_TEXT_CHARS) {
        const remaining = SessionManager.MAX_ACP_TURN_TEXT_CHARS - cur.length;
        rt.acpTurnText =
          text.length <= remaining
            ? cur + text
            : `${cur}${text.slice(0, remaining)}\n[output truncated]`;
      }
      this.wsHub.broadcast({ type: "session.delta", sessionId, kind: "text", delta: text });
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractAcpContentText(u.content);
      if (text) this.wsHub.broadcast({ type: "session.delta", sessionId, kind: "thinking", delta: text });
      return;
    }

    if (kind === "tool_call") {
      const title =
        typeof u.title === "string" && u.title ? u.title : typeof u.kind === "string" ? u.kind : "tool";
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "tool",
        kind: "tool_call",
        toolName: title,
        toolCallId: typeof u.toolCallId === "string" ? u.toolCallId : undefined,
        toolInput: (u.rawInput as Record<string, unknown>) ?? {},
        content: `Running ${title}`,
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
      const actUpd = this.stores.updateSessionState(sessionId, { lastActivity: `Running ${title}` });
      if (actUpd) this.wsHub.broadcast({ type: "session.updated", session: actUpd });
      return;
    }

    if (kind === "tool_call_update") {
      const status = typeof u.status === "string" ? u.status : "";
      if (status !== "completed" && status !== "failed") return;
      const title =
        typeof u.title === "string" && u.title ? u.title : typeof u.kind === "string" ? u.kind : "tool";
      const output = extractAcpContentText(u.content) || title;
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "tool",
        kind: "tool_result",
        toolName: title,
        toolCallId: typeof u.toolCallId === "string" ? u.toolCallId : undefined,
        content: output.slice(0, 12000),
        isError: status === "failed",
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
    }
  }

  private handleAcpRequest(sessionId: string, rt: LiveRuntime, req: AcpServerRequest): void {
    const client = rt.acpClient;
    if (!client) return;
    const session = this.stores.getSession(sessionId);
    if (
      rt.stopped ||
      this.runtimes.get(sessionId) !== rt ||
      this.retiredRuntimeSessions.has(sessionId) ||
      !session ||
      isTerminalSessionStatus(session.status)
    ) {
      if (req.method === "session/request_permission") {
        client.respondPermission(req.id, null);
      }
      return;
    }

    if (req.method === "session/request_permission") {
      this.handleAcpPermissionRequest(sessionId, rt, req);
      return;
    }

    // The ACP client advertises no filesystem or terminal capabilities, so a
    // compliant agent must not ask for them. If it does anyway, answer with a
    // JSON-RPC method-not-found instead of leaving the agent waiting forever.
    client.respondError(req.id, -32601, `Riftor ACP client does not support ${req.method}`);
    this.recordDiagnostic(
      sessionId,
      `ACP agent requested unsupported method ${req.method}; replied method-not-found`,
    );
  }

  private handleAcpPermissionRequest(sessionId: string, rt: LiveRuntime, req: AcpServerRequest): void {
    const client = rt.acpClient;
    if (!client) return;
    const session = this.stores.getSession(sessionId);
    // Never re-block a terminal session or a runtime that was torn down.
    if (!session || isTerminalSessionStatus(session.status) || rt.stopped) {
      client.respondPermission(req.id, null);
      return;
    }

    const toolCall =
      req.params.toolCall && typeof req.params.toolCall === "object"
        ? (req.params.toolCall as Record<string, unknown>)
        : {};
    const rawOptions = Array.isArray(req.params.options) ? req.params.options : [];
    const options = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
      .map((o) => ({
        optionId: typeof o.optionId === "string" ? o.optionId : "",
        name: typeof o.name === "string" ? o.name : "",
        kind: typeof o.kind === "string" ? o.kind : "",
      }))
      .filter((o) => o.optionId);
    if (options.length === 0) {
      client.respondPermission(req.id, null);
      this.recordDiagnostic(sessionId, "ACP permission request had no options; replied cancelled");
      return;
    }

    const title =
      typeof toolCall.title === "string" && toolCall.title.trim()
        ? toolCall.title.trim()
        : "ACP agent permission";
    const rawInput =
      toolCall.rawInput && typeof toolCall.rawInput === "object" ? JSON.stringify(toolCall.rawInput) : "";
    const message = [
      title,
      typeof toolCall.kind === "string" ? `Tool kind: ${toolCall.kind}` : "",
      rawInput ? `Input: ${rawInput.slice(0, 2000)}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    let kind: ApprovalKind = "agent_confirm";
    const lower = title.toLowerCase();
    if (lower.includes("scope") || lower.includes("unlisted")) kind = "out_of_scope";
    else if (toolCall.kind === "execute" || lower.includes("command") || lower.includes("shell")) {
      kind = "dangerous_command";
    }

    const approval = this.stores.createApproval({
      engagementId: session.engagementId,
      sessionId,
      machineId: session.machineId,
      kind,
      title,
      message,
      details: { acp: true, acpRequestId: req.id, acpOptions: options },
      options: options.map((o) => o.name || o.optionId),
      rpcRequestId: `acp:${req.id}`,
    });
    this.pendingUiToApproval.set(approval.id, `acp:${req.id}`);
    const blocked = this.stores.updateSessionState(sessionId, {
      status: "blocked",
      statusDetail: approval.title,
      errorCategory: "approval_blocked",
    });
    if (blocked) this.wsHub.broadcast({ type: "session.updated", session: blocked });
    this.wsHub.broadcast({ type: "approval.created", approval });
  }

  private startAcpTurn(sessionId: string, rt: LiveRuntime, message: string): void {
    const client = rt.acpClient;
    if (!client) throw new Error("Missing ACP client");
    const turn = client.startPrompt(message);
    rt.acpTurnActive = true;
    rt.acpTurnText = "";
    void turn.done
      .then((result) => {
        rt.acpTurnActive = false;
        this.completeAcpTurn(sessionId, rt, result);
      })
      .catch((err) => {
        rt.acpTurnActive = false;
        this.failAcpTurn(sessionId, rt, err);
      })
      .finally(() => {
        try {
          this.drainAcpQueue(sessionId, rt);
        } catch (err) {
          this.failAcpTurn(sessionId, rt, err);
        }
      });
  }

  private completeAcpTurn(sessionId: string, rt: LiveRuntime, result: unknown): void {
    const rec = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    const stopReason = typeof rec.stopReason === "string" ? rec.stopReason : undefined;
    const text = (rt.acpTurnText ?? "").trim();
    rt.acpTurnText = "";

    if (text && !isMeaninglessAssistantFiller(text)) {
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "assistant",
        kind: "text",
        content: text,
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
    }

    if (stopReason === "refusal") {
      this.finishTurn(sessionId, rt, "ACP agent refused the turn", text);
    } else if (stopReason === "cancelled") {
      this.finishTurn(sessionId, rt, null, text, "Turn cancelled");
    } else {
      this.finishTurn(sessionId, rt, null, text);
    }
  }

  private failAcpTurn(sessionId: string, rt: LiveRuntime, err: unknown): void {
    rt.acpTurnText = "";
    const errMsg = err instanceof Error ? err.message : String(err);
    this.recordDiagnostic(sessionId, errMsg, true);
    this.finishTurn(sessionId, rt, errMsg, "");
  }

  private drainAcpQueue(sessionId: string, rt: LiveRuntime): void {
    if (rt.stopped || this.runtimes.get(sessionId) !== rt) return;
    const next = rt.acpQueuedPrompts?.shift();
    if (next === undefined) return;
    const session = this.stores.getSession(sessionId);
    if (!session || isTerminalSessionStatus(session.status)) return;
    const engagement = this.stores.getEngagement(session.engagementId);
    if (engagement?.budgetUsd && engagement.budgetUsd > 0) {
      const totalSpend = this.getEngagementSpend(engagement.id);
      if (totalSpend >= engagement.budgetUsd) {
        if (this.budgetTurnOverrides.has(sessionId)) {
          this.budgetTurnOverrides.delete(sessionId);
        } else {
          this.blockSessionForBudget(session, engagement, totalSpend, next, false, {
            alreadyLoggedUserMessage: true,
          });
          return;
        }
      }
    }
    const working = this.stores.updateSessionState(sessionId, {
      status: "working",
      statusDetail: null,
      errorCategory: null,
    });
    if (working) this.wsHub.broadcast({ type: "session.updated", session: working });
    this.startAcpTurn(sessionId, rt, next);
  }

  private handleUiRequest(sessionId: string, req: RpcUiRequestFrame): void {
    const session = this.stores.getSession(sessionId);
    if (!session) return;
    // A stopped/settled/archived session must not be re-blocked by a late
    // approval request, and a request from a torn-down runtime is stale.
    if (isTerminalSessionStatus(session.status)) return;
    const rt = this.runtimes.get(sessionId);
    if (!rt || rt.stopped) return;

    if (req.method === "setStatus") {
      const updated = this.stores.updateSessionState(sessionId, { statusDetail: req.statusText ?? null });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
      return;
    }

    if (req.method === "notify" && req.message) {
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "system",
        kind: req.notifyType === "error" ? "error" : "notice",
        content: req.message,
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
      return;
    }

    if (req.method === "confirm" || req.method === "select" || req.method === "input" || req.method === "editor") {
      let kind: ApprovalKind = "agent_confirm";
      if (req.method === "select") kind = "agent_select";
      else if (req.method === "input" || req.method === "editor") kind = "agent_input";
      else if (req.title?.toLowerCase().includes("scope") || req.title?.toLowerCase().includes("unlisted")) {
        kind = "out_of_scope";
      } else if (req.title?.toLowerCase().includes("dangerous")) {
        kind = "dangerous_command";
      }

      let extractedHost: string | undefined;
      if (typeof req.message === "string") {
        const m1 = req.message.match(/(?:Unlisted host|OUT OF SCOPE):\s*([^\s—\n]+)/i);
        const m2 = req.message.match(/targets\s+"([^"]+)"/i);
        extractedHost = (m1?.[1] || m2?.[1])?.trim() || undefined;
      }

      const approval = this.stores.createApproval({
        engagementId: session.engagementId,
        sessionId,
        machineId: session.machineId,
        kind,
        title: req.title || "Agent Approval Required",
        message: req.message || req.placeholder || req.title || "",
        details: {
          method: req.method,
          placeholder: req.placeholder,
          prefill: req.prefill,
          ...(extractedHost ? { host: extractedHost } : {}),
        },
        options: req.options,
        rpcRequestId: req.id,
      });
      this.pendingUiToApproval.set(approval.id, req.id);
      const blocked = this.stores.updateSessionState(sessionId, {
        status: "blocked",
        statusDetail: approval.title,
        errorCategory: "approval_blocked",
      });
      if (blocked) this.wsHub.broadcast({ type: "session.updated", session: blocked });
      this.wsHub.broadcast({ type: "approval.created", approval });
    }
  }

  resolveApproval(
    approvalId: string,
    decision: Loose<{
      approved: boolean;
      value?: string;
      note?: string;
      allowHostForEngagement?: boolean;
      resolvedBy?: string;
    }>,
  ): ApprovalRequest {
    const existing = this.stores.getApproval(approvalId);
    if (!existing) throw new Error(`Approval not found: ${approvalId}`);
    if (existing.status !== "pending") throw approvalAlreadyResolved(existing, approvalId);

    const rt = this.runtimes.get(existing.sessionId);
    const rpcReqId = existing.rpcRequestId || this.pendingUiToApproval.get(approvalId);
    const needsRuntimeDispatch =
      Boolean(rpcReqId) && existing.kind !== "browser_install" && existing.kind !== "budget_limit";

    // Deliver to the agent *before* committing the decision: a runtime that
    // cannot receive it must never leave a committed-but-undelivered approval.
    if (needsRuntimeDispatch) {
      this.dispatchApprovalToRuntime(existing, rpcReqId!, decision, rt);
    }

    const resolved = this.stores.resolveApproval(
      approvalId,
      decision.approved ? "approved" : "denied",
      decision.note,
      decision.value,
      decision.resolvedBy,
    );
    if (!resolved) throw approvalAlreadyResolved(this.stores.getApproval(approvalId), approvalId);

    if (decision.approved && decision.allowHostForEngagement) {
      const rawHost = typeof existing.details?.host === "string" ? existing.details.host.trim() : "";
      // The command parser can also yield code fragments; only real destinations
      // are written into the engagement's scope.
      const host = isAddableHost(rawHost) ? normalizeHost(rawHost) : "";
      if (host) {
        const eng = this.stores.getEngagement(existing.engagementId);
        if (eng) {
          const nextScope = {
            ...eng.scope,
            inScope: [...new Set([...eng.scope.inScope, host])],
            outOfScope: eng.scope.outOfScope.filter((r) => r.toLowerCase() !== host.toLowerCase()),
          };
          const updEng = this.stores.updateEngagement(eng.id, { scope: nextScope });
          if (updEng) {
            this.wsHub.broadcast({ type: "engagement.updated", engagement: updEng });
            void Promise.resolve(this.browserHooks?.onEngagementScopeUpdated?.(eng.id, updEng.scope)).catch(() => {});
          }
        }
      }
    }

    this.wsHub.broadcast({ type: "approval.resolved", approval: resolved });

    if (existing.kind === "browser_install") {
      this.pendingUiToApproval.delete(approvalId);
      const hasLiveRt = Boolean(rt && !rt.stopped);
      const ses = this.stores.getSession(existing.sessionId);
      if (ses && ses.status === "blocked" && ses.errorCategory === "approval_blocked") {
        const updated = this.stores.updateSessionState(existing.sessionId, {
          status: hasLiveRt ? "idle" : "stopped",
          statusDetail: decision.approved
            ? "Browser runtime install approved"
            : decision.note?.trim()
              ? `Browser install denied: ${decision.note.trim()}`
              : "Browser runtime install denied",
          errorCategory: null,
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
      }
      if (decision.approved) {
        void Promise.resolve(this.browserHooks?.onBrowserInstallApproved?.(existing.machineId, resolved)).catch(
          () => {},
        );
      }
      return resolved;
    }
    if (existing.kind === "budget_limit") {
      this.pendingUiToApproval.delete(approvalId);
      const hasLiveRt = Boolean(rt && !rt.stopped);
      if (decision.approved) {
        this.budgetTurnOverrides.add(existing.sessionId);
        const cleared = this.stores.updateSessionState(existing.sessionId, {
          status: hasLiveRt ? "idle" : "stopped",
          statusDetail: null,
          errorCategory: null,
        });
        if (cleared) this.wsHub.broadcast({ type: "session.updated", session: cleared });

        const pendingPrompt =
          typeof existing.details?.pendingPrompt === "string" && existing.details.pendingPrompt.length > 0
            ? existing.details.pendingPrompt
            : undefined;
        const steer = Boolean(existing.details?.steer);
        if (pendingPrompt && hasLiveRt) {
          void this.sendPromptInternal(existing.sessionId, pendingPrompt, steer, {
            skipUserMessage: Boolean(existing.details?.alreadyLoggedUserMessage),
          }).catch(() => {});
        }
      } else {
        this.budgetTurnOverrides.delete(existing.sessionId);
        if (rt?.acpQueuedPrompts) rt.acpQueuedPrompts.length = 0;
        const deniedDetail = decision.note?.trim()
          ? `Budget override denied: ${decision.note.trim()}`
          : "Budget override denied — engagement budget limit reached";
        const updated = this.stores.updateSessionState(existing.sessionId, {
          status: hasLiveRt ? "idle" : "stopped",
          statusDetail: deniedDetail,
          errorCategory: null,
          lastActivity: "Budget override denied",
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
      }
      return resolved;
    }

    this.pendingUiToApproval.delete(approvalId);
    if (needsRuntimeDispatch) {
      const resumed = this.stores.updateSessionState(existing.sessionId, {
        status: "working",
        statusDetail: null,
        errorCategory: null,
        connectionWarning: null,
      });
      if (resumed) this.wsHub.broadcast({ type: "session.updated", session: resumed });
    }
    return resolved;
  }

  /**
   * Delivers an approval decision to the live agent runtime. Throws without
   * committing anything when the runtime can no longer receive it; a transient
   * write failure leaves the approval pending so the operator can retry.
   */
  private dispatchApprovalToRuntime(
    approval: ApprovalRequest,
    rpcRequestId: string,
    decision: { approved: boolean; value?: string | undefined },
    rt: LiveRuntime | undefined,
  ): void {
    if (!rt || rt.stopped) {
      this.failUndeliverableApproval(approval.id, approval.sessionId, "the agent runtime is no longer running");
    }

    if (rt.kind === "remote_node") {
      const nodeHub = this.nodeHub;
      if (!rt.machineId || !nodeHub) {
        this.failUndeliverableApproval(approval.id, approval.sessionId, "the remote node runtime is unavailable");
      }
      try {
        if (approval.kind === "agent_select" || approval.kind === "agent_input") {
          if (decision.approved && decision.value !== undefined) {
            nodeHub.sendRemoteUiResponse(rt.machineId, approval.sessionId, rpcRequestId, { value: decision.value });
          } else {
            nodeHub.sendRemoteUiResponse(rt.machineId, approval.sessionId, rpcRequestId, { cancelled: true });
          }
        } else {
          nodeHub.sendRemoteUiResponse(rt.machineId, approval.sessionId, rpcRequestId, {
            confirmed: decision.approved,
          });
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        throw new ApprovalDeliveryError(
          `Approval ${approval.id} is still pending: it could not be delivered to the agent (${errMsg}). Retry once the node is back online.`,
          { statusCode: 503, retryable: true, approval },
        );
      }
      return;
    }

    if (rt.kind === "acp") {
      const acpClient = rt.acpClient;
      if (!acpClient || acpClient.isClosed) {
        this.failUndeliverableApproval(approval.id, approval.sessionId, "the ACP agent process has exited");
      }
      const acpOptions = Array.isArray(approval.details?.acpOptions)
        ? (approval.details.acpOptions as Array<Record<string, unknown>>)
            .map((o) => ({
              optionId: typeof o.optionId === "string" ? o.optionId : "",
              name: typeof o.name === "string" ? o.name : "",
              kind: typeof o.kind === "string" ? o.kind : "",
            }))
            .filter((o) => o.optionId)
        : [];
      const rawId = approval.details?.acpRequestId;
      const requestId =
        typeof rawId === "number" || typeof rawId === "string"
          ? rawId
          : rpcRequestId.replace(/^acp:/, "");
      const optionId = chooseAcpOption(acpOptions, decision.approved);
      if (!acpClient.respondPermission(requestId, optionId ?? null)) {
        this.failUndeliverableApproval(
          approval.id,
          approval.sessionId,
          "the ACP agent process is no longer accepting input",
        );
      }
      return;
    }

    const piClient = rt.piClient;
    if (!piClient) {
      this.failUndeliverableApproval(approval.id, approval.sessionId, "the agent RPC client is unavailable");
    }
    if (piClient.isClosed) {
      this.failUndeliverableApproval(approval.id, approval.sessionId, "the agent RPC process has exited");
    }
    try {
      if (approval.kind === "agent_select" || approval.kind === "agent_input") {
        if (decision.approved && decision.value !== undefined) {
          piClient.respondUiValue(rpcRequestId, decision.value);
        } else {
          piClient.respondUiCancel(rpcRequestId);
        }
      } else {
        piClient.respondUiConfirm(rpcRequestId, decision.approved);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.failUndeliverableApproval(approval.id, approval.sessionId, errMsg);
    }
  }

  /**
   * Marks an approval that can never be delivered as failed (expired) and
   * releases the session from its approval block so it is not stranded.
   */
  private failUndeliverableApproval(approvalId: string, sessionId: string, reason: string): never {
    const failed = this.stores.resolveApproval(approvalId, "expired", `Delivery to agent failed: ${reason}`);
    if (failed) this.wsHub.broadcast({ type: "approval.resolved", approval: failed });
    this.pendingUiToApproval.delete(approvalId);

    const ses = this.stores.getSession(sessionId);
    if (ses && (ses.status === "blocked" || ses.errorCategory === "approval_blocked")) {
      const unblocked = this.stores.updateSessionState(sessionId, {
        status: "error",
        statusDetail: `Approval could not be delivered to the agent: ${reason}`,
        errorCategory: classifySessionError(reason),
        lastActivity: "Approval delivery failed",
      });
      if (unblocked) this.wsHub.broadcast({ type: "session.updated", session: unblocked });
    }

    throw new ApprovalDeliveryError(`Approval ${approvalId} could not be delivered to the agent: ${reason}`, {
      statusCode: 409,
      retryable: false,
      approval: failed ?? undefined,
    });
  }

  private enqueueStderrDiagnostic(sessionId: string, chunk: string): void {
    if (this.shuttingDown || !chunk.trim()) return;
    const existing = this.stderrBuffers.get(sessionId);
    if (existing) {
      existing.chunks.push(chunk);
      existing.chars += chunk.length;
      if (existing.chars >= SessionManager.STDERR_FLUSH_CHARS) {
        this.flushStderrBuffer(sessionId);
      }
      return;
    }
    const entry: { chunks: string[]; chars: number; timer: ReturnType<typeof setTimeout> } = {
      chunks: [chunk],
      chars: chunk.length,
      timer: setTimeout(() => this.flushStderrBuffer(sessionId), SessionManager.STDERR_COALESCE_MS),
    };
    entry.timer.unref?.();
    this.stderrBuffers.set(sessionId, entry);
    if (entry.chars >= SessionManager.STDERR_FLUSH_CHARS) {
      this.flushStderrBuffer(sessionId);
    }
  }

  private flushStderrBuffer(sessionId: string): void {
    const entry = this.stderrBuffers.get(sessionId);
    if (!entry) return;
    this.stderrBuffers.delete(sessionId);
    clearTimeout(entry.timer);
    if (this.shuttingDown) return;
    const combined = entry.chunks
      .map((c) => (c.endsWith("\n") ? c : `${c}\n`))
      .join("")
      .trim();
    if (!combined) return;
    try {
      this.recordDiagnostic(sessionId, combined);
    } catch {
      // ignore if database closed concurrently during shutdown
    }
  }

  private recordDiagnostic(sessionId: string, text: string, isError = false): void {
    if (this.shuttingDown) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    const msg = this.stores.appendSessionMessage({
      sessionId,
      role: "system",
      kind: isError ? "error" : "notice",
      content: trimmed,
      isError,
    });
    this.wsHub.broadcast({ type: "session.message", message: msg });
  }

  private handleProcessExit(sessionId: string, exitedRt: LiveRuntime, code: number | null): void {
    // Ignore late process-exit callbacks from superseded or explicitly stopped runtimes
    if (this.shuttingDown || exitedRt.stopped) return;
    const activeRt = this.runtimes.get(sessionId);
    if (activeRt && activeRt !== exitedRt) return;

    this.flushStderrBuffer(sessionId);
    if (activeRt === exitedRt) {
      this.markSessionRetired(sessionId);
      this.sessionTokens.delete(exitedRt.sessionToken);
      this.budgetTurnOverrides.delete(sessionId);
      const listeners = exitedRt.idleListeners.splice(0, exitedRt.idleListeners.length);
      for (const fn of listeners) {
        fn(code === 0 || code === null ? { ok: true } : { ok: false, error: `Exited with code ${code}` });
      }
      this.runtimes.delete(sessionId);
      void Promise.resolve(this.browserHooks?.onSessionClosed?.(sessionId)).catch(() => {});
    }

    try {
      const existing = this.stores.getSession(sessionId);
      if (existing && existing.status !== "stopped" && existing.status !== "error") {
        const nextStatus = code === 0 || code === null ? "stopped" : "error";
        const errDetail = code && code !== 0 ? `Exited with code ${code}` : null;
        const updated = this.stores.updateSessionState(sessionId, {
          status: nextStatus,
          statusDetail: errDetail,
          errorCategory: errDetail ? classifySessionError(errDetail) : null,
        });
        if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
      }
    } catch {
      // ignore if database closed concurrently during shutdown
    }
  }

  private getEngagementSpend(engagementId: string): number {
    return this.stores
      .listSessions(engagementId)
      .reduce((sum, s) => sum + (Number.isFinite(s.costUsd) ? s.costUsd : 0), 0);
  }

  private blockSessionForBudget(
    session: AgentSession,
    engagement: Engagement,
    totalSpend: number,
    pendingPrompt: string,
    steer: boolean,
    opts?: { alreadyLoggedUserMessage?: boolean | undefined },
  ): ApprovalRequest {
    for (const prior of this.stores.listApprovals("pending")) {
      if (prior.sessionId === session.id && prior.kind === "budget_limit") {
        const expired = this.stores.resolveApproval(prior.id, "expired", "Superseded by newer prompt");
        if (expired) this.wsHub.broadcast({ type: "approval.resolved", approval: expired });
      }
    }

    const budgetUsd = engagement.budgetUsd!;
    const statusDetail = `Engagement budget exceeded ($${totalSpend.toFixed(2)} / $${budgetUsd.toFixed(2)}) — awaiting operator approval`;
    const promptPreview = pendingPrompt.trim().replace(/\s+/g, " ").slice(0, 240);
    const approvalMessage = [
      `Engagement "${engagement.name}" spend ($${totalSpend.toFixed(2)}) has reached its budget limit ($${budgetUsd.toFixed(2)}).`,
      `Approve to allow one additional turn for session "${session.title}", or deny to keep it paused.`,
      promptPreview ? `\nQueued prompt: ${promptPreview}${pendingPrompt.trim().length > 240 ? "…" : ""}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const approval = this.stores.createApproval({
      engagementId: session.engagementId,
      sessionId: session.id,
      machineId: session.machineId,
      kind: "budget_limit",
      title: `Engagement budget exceeded ($${totalSpend.toFixed(2)} / $${budgetUsd.toFixed(2)})`,
      message: approvalMessage,
      details: {
        totalSpend,
        budgetUsd,
        pendingPrompt,
        steer,
        ...(opts?.alreadyLoggedUserMessage ? { alreadyLoggedUserMessage: true } : {}),
      },
    });

    const blocked = this.stores.updateSessionState(session.id, {
      status: "blocked",
      errorCategory: "approval_blocked",
      statusDetail,
      lastActivity: "Paused at budget limit",
    });
    if (blocked) this.wsHub.broadcast({ type: "session.updated", session: blocked });
    this.wsHub.broadcast({ type: "approval.created", approval });
    return approval;
  }

  async sendPrompt(sessionId: string, message: string, steer = false): Promise<void> {
    await this.sendPromptInternal(sessionId, message, steer);
  }

  private async sendPromptInternal(
    sessionId: string,
    message: string,
    steer = false,
    opts?: { skipUserMessage?: boolean },
  ): Promise<{ dispatched: boolean }> {
    const rt = this.runtimes.get(sessionId);
    const session = this.stores.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!rt) throw new Error(`Session ${sessionId} is not running — click Resume to restart it`);

    const engagement = this.stores.getEngagement(session.engagementId);
    if (engagement?.budgetUsd && engagement.budgetUsd > 0) {
      const totalSpend = this.getEngagementSpend(engagement.id);
      if (totalSpend >= engagement.budgetUsd) {
        if (this.budgetTurnOverrides.has(sessionId)) {
          this.budgetTurnOverrides.delete(sessionId);
        } else {
          this.blockSessionForBudget(session, engagement, totalSpend, message, steer, {
            alreadyLoggedUserMessage: opts?.skipUserMessage,
          });
          return { dispatched: false };
        }
      }
    }

    if (!opts?.skipUserMessage) {
      const userMsg = this.stores.appendSessionMessage({
        sessionId,
        role: "user",
        kind: "text",
        content: message,
      });
      this.wsHub.broadcast({ type: "session.message", message: userMsg });
    }

    const working = this.stores.updateSessionState(sessionId, {
      status: "working",
      statusDetail: null,
      errorCategory: null,
    });
    if (working) this.wsHub.broadcast({ type: "session.updated", session: working });

    if (rt.kind === "acp" && rt.acpClient) {
      // ACP turns are long-lived requests. Dispatch and let the turn's
      // completion drive idle listeners exactly like a pi `agent_end` frame;
      // only dispatch failures are thrown back to the caller.
      if (rt.acpTurnActive) {
        rt.acpQueuedPrompts ??= [];
        rt.acpQueuedPrompts.push(message);
        return { dispatched: true };
      }
      try {
        this.startAcpTurn(sessionId, rt, message);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.recordDiagnostic(sessionId, errMsg, true);
        this.finishTurn(sessionId, rt, errMsg, "");
        throw err;
      }
      return { dispatched: true };
    }

    if (rt.kind === "remote_node") {
      try {
        if (!rt.machineId || !this.nodeHub) throw new Error("Remote node offline");
        await this.nodeHub.promptRemoteSession(rt.machineId, sessionId, message, steer);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.recordDiagnostic(sessionId, errMsg, true);
        const errored = this.stores.updateSessionState(sessionId, {
          status: "error",
          statusDetail: errMsg,
          errorCategory: classifySessionError(errMsg),
        });
        if (errored) this.wsHub.broadcast({ type: "session.updated", session: errored });
        throw err;
      }
      return { dispatched: true };
    }

    if (!rt.piClient) throw new Error("Missing RPC client");
    try {
      if (steer) {
        await rt.piClient.steer(message);
      } else {
        await rt.piClient.prompt(message);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.recordDiagnostic(sessionId, errMsg, true);
      const errored = this.stores.updateSessionState(sessionId, {
        status: "error",
        statusDetail: errMsg,
        errorCategory: classifySessionError(errMsg),
      });
      if (errored) this.wsHub.broadcast({ type: "session.updated", session: errored });
      throw err;
    }
    return { dispatched: true };
  }

  async setSessionModel(sessionId: string, provider: string, modelId: string): Promise<AgentSession> {
    const rt = this.runtimes.get(sessionId);
    const session = this.stores.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!rt) throw new Error(`Session ${sessionId} is not live — Resume first or select when creating`);

    if (rt.kind === "remote_node") {
      if (!rt.machineId || !this.nodeHub) throw new Error("Remote node offline");
      await this.nodeHub.setRemoteModel(rt.machineId, sessionId, provider, modelId);
    } else if (rt.piClient) {
      await rt.piClient.setModel(provider, modelId);
    } else {
      throw new Error(`Session ${sessionId} does not support live model switching`);
    }
    const fullModel = `${provider}/${modelId}`;
    const updated = this.stores.updateSessionState(sessionId, {
      model: fullModel,
      statusDetail: null,
      errorCategory: null,
      ...(session.status === "error" ? { status: "idle" } : {}),
    })!;
    this.wsHub.broadcast({ type: "session.updated", session: updated });
    this.recordDiagnostic(sessionId, `Switched model to ${fullModel}`);
    return updated;
  }

  async setSessionThinkingLevel(sessionId: string, level: string): Promise<AgentSession> {
    const rt = this.runtimes.get(sessionId);
    const session = this.stores.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!rt) throw new Error(`Session ${sessionId} is not live`);

    if (rt.kind === "remote_node") {
      if (!rt.machineId || !this.nodeHub) throw new Error("Remote node offline");
      await this.nodeHub.setRemoteThinking(rt.machineId, sessionId, level);
    } else if (rt.piClient) {
      await rt.piClient.setThinkingLevel(level);
    } else {
      throw new Error(`Session ${sessionId} is not live`);
    }
    const updated = this.stores.updateSessionState(sessionId, { thinkingLevel: level })!;
    this.wsHub.broadcast({ type: "session.updated", session: updated });
    this.recordDiagnostic(sessionId, `Switched thinking level to ${level}`);
    return updated;
  }

  async abortSession(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    if (rt.kind === "remote_node" && rt.machineId && this.nodeHub) {
      await this.nodeHub.abortRemoteSession(rt.machineId, sessionId);
      return;
    }
    if (rt.kind === "acp") {
      this.abortAcpSession(sessionId, rt);
      return;
    }
    if (!rt.piClient) return;
    await rt.piClient.abort();
  }

  private abortAcpSession(sessionId: string, rt: LiveRuntime): void {
    const current = this.stores.getSession(sessionId);
    const wasApprovalBlocked =
      current?.status === "blocked" && current.errorCategory === "approval_blocked";

    // Expire permission gates first: an agent waiting for a permission
    // response may otherwise ignore the cancel and stay blocked forever.
    for (const approval of this.stores.listApprovals("pending")) {
      if (approval.sessionId !== sessionId || approval.details?.acp !== true) continue;
      const rawId = approval.details?.acpRequestId;
      const requestId =
        typeof rawId === "number" || typeof rawId === "string"
          ? rawId
          : approval.rpcRequestId?.replace(/^acp:/, "");
      if (requestId !== undefined) rt.acpClient?.respondPermission(requestId, null);
      const expired = this.stores.resolveApproval(approval.id, "expired", "Session aborted");
      if (expired) this.wsHub.broadcast({ type: "approval.resolved", approval: expired });
      this.pendingUiToApproval.delete(approval.id);
    }

    rt.acpClient?.cancel();

    if (wasApprovalBlocked) {
      const updated = this.stores.updateSessionState(sessionId, {
        status: "working",
        statusDetail: "Aborting turn…",
        errorCategory: null,
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    }
  }

  async listModels(sessionId: string): Promise<AvailableModel[]> {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return [];
    if (rt.kind === "remote_node") {
      const ses = this.stores.getSession(sessionId);
      if (!ses) return [];
      return await this.listModelsForMachine(ses.machineId, ses.provider);
    }
    if (!rt.piClient) return [];
    const raw = await rt.piClient.getAvailableModels(8_000);
    return normalizeAvailableModels(raw);
  }

  async listModelsForMachine(
    machineId: string,
    provider: ProviderKind = "omp",
    refresh = false,
  ): Promise<AvailableModel[]> {
    return (await this.probeProviderModels(machineId, provider, refresh)).models;
  }

  /**
   * Like `listModelsForMachine`, but reports whether the list came from a failed
   * check (`error` set, models possibly from a stale cache) versus a provider that
   * genuinely answered — so readiness diagnostics can tell "no credentials" apart
   * from "could not ask". Successful answers are cached for 60s.
   */
  async probeProviderModels(
    machineId: string,
    provider: ProviderKind = "omp",
    refresh = false,
  ): Promise<{ models: AvailableModel[]; error?: string }> {
    const machine = this.stores.getMachine(machineId);
    if (!machine) throw new Error(`Machine not found: ${machineId}`);

    const cacheKey = `${machineId}:${provider}`;
    const cached = this.modelCache.get(cacheKey);
    if (!refresh && cached && Date.now() - cached.fetchedAt < 60_000) {
      return { models: cached.models };
    }

    const binary =
      provider === "pi"
        ? machine.capabilities.providers.pi || "pi"
        : machine.capabilities.providers.omp || "omp";
    const failed = (err: unknown) => ({
      models: cached?.models ?? [],
      error: err instanceof Error ? err.message : String(err),
    });

    if (machine.kind === "remote_daemon") {
      if (!this.nodeHub || !this.nodeHub.isConnected(machine.id)) {
        return failed("Node daemon is offline");
      }
      try {
        const models = await this.nodeHub.listRemoteModels(machine.id, provider, binary);
        this.modelCache.set(cacheKey, { fetchedAt: Date.now(), models });
        return { models };
      } catch (err) {
        return failed(err);
      }
    }

    let command = binary;
    let args = ["--mode", "rpc", "--no-session", "--no-extensions"];
    if (machine.kind === "ssh") {
      const sshLaunch = buildSshBareRpcLaunch(machine, binary);
      command = sshLaunch.command;
      args = sshLaunch.args;
    }

    const client = new PiRpcClient({
      command,
      args,
      ...(machine.kind === "local" ? { env: buildSessionBaseEnv(process.env, "tester", {}) } : {}),
    });
    client.start();
    try {
      const raw = await client.getAvailableModels(10_000);
      const models = normalizeAvailableModels(raw);
      this.modelCache.set(cacheKey, { fetchedAt: Date.now(), models });
      return { models };
    } catch (err) {
      return failed(err);
    } finally {
      client.stop();
    }
  }

  private notifyParentOfChildCompletion(
    child: AgentSession,
    latestText: string,
    turnError: string | null,
  ): void {
    if (!child.parentSessionId || child.parentSessionId === child.id) return;
    if (!latestText.trim() && !turnError) return;

    const parent = this.stores.getSession(child.parentSessionId);
    if (!parent || parent.status === "settled" || parent.status === "archived") return;

    const rawDetail = (turnError || latestText).trim();
    this.emitOrchestrationEvent({
      engagementId: child.engagementId,
      kind: "report_up",
      fromSessionId: child.id,
      toSessionId: parent.id,
      label: turnError ? "Reported error" : "Reported output",
      detail: rawDetail.replace(/\s+/g, " ").slice(0, 220),
    });

    const childUpd = this.stores.updateSessionState(child.id, {
      lastActivity: "Reported output to orchestrator",
    });
    if (childUpd) this.wsHub.broadcast({ type: "session.updated", session: childUpd });

    const parentUpd = this.stores.updateSessionState(parent.id, {
      lastActivity: `Received report from ${child.title}`,
    });
    if (parentUpd) this.wsHub.broadcast({ type: "session.updated", session: parentUpd });

    const excerpt = rawDetail.slice(0, 1600);
    const reportText = [
      `[SUBAGENT REPORT] ${child.title} (${child.id}) [${child.role}] on ${child.machineId} -> ${child.status}`,
      turnError ? `Error: ${turnError}` : `Output summary:\n${excerpt}`,
      "",
      `Next actions via riftor_sessions:`,
      `- Inspect full log: action="read", sessionId="${child.id}"`,
      `- Guide next step: action="send", sessionId="${child.id}", message="..."`,
      `- Mark done cleanly: action="settle", sessionId="${child.id}", summary="..."`,
      `- Retire/prune track: action="archive", sessionId="${child.id}", reason="..."`,
    ].join("\n");

    const parentRt = this.runtimes.get(parent.id);
    if (parentRt && !parentRt.stopped && (parent.status === "idle" || parent.status === "working")) {
      void this.sendPrompt(parent.id, reportText, parent.status === "working").catch(() => {});
    } else {
      const noticeMsg = this.stores.appendSessionMessage({
        sessionId: parent.id,
        role: "system",
        kind: "notice",
        content: reportText,
      });
      this.wsHub.broadcast({ type: "session.message", message: noticeMsg });
    }
  }

  recordOutputRead(readerSessionId: string, targetSessionId: string): void {
    if (!readerSessionId || !targetSessionId || readerSessionId === targetSessionId) return;
    const reader = this.stores.getSession(readerSessionId);
    const target = this.stores.getSession(targetSessionId);
    if (!reader || !target || reader.engagementId !== target.engagementId) return;

    this.emitOrchestrationEvent({
      engagementId: target.engagementId,
      kind: "read_output",
      fromSessionId: reader.id,
      toSessionId: target.id,
      label: "Read output",
      detail: `Inspected ${target.title}`,
    });

    const readerUpd = this.stores.updateSessionState(reader.id, {
      lastActivity: `Reading ${target.title}`,
    });
    if (readerUpd) this.wsHub.broadcast({ type: "session.updated", session: readerUpd });
  }

  async guideSession(
    targetSessionId: string,
    message: string,
    opts?: Loose<{ steer?: boolean; fromSessionId?: string }>,
  ): Promise<void> {
    const target = this.stores.getSession(targetSessionId);
    if (!target) throw new Error(`Session not found: ${targetSessionId}`);
    if (target.status === "settled" || target.status === "archived") {
      throw new Error(`Session ${targetSessionId} is ${target.status} — resume it before guiding`);
    }

    let dispatched = false;
    try {
      if (!this.runtimes.has(targetSessionId) && opts?.fromSessionId) {
        await this.resumeSession(targetSessionId);
      }

      const res = await this.sendPromptInternal(targetSessionId, message, Boolean(opts?.steer));
      dispatched = res.dispatched;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const latest = this.stores.getSession(targetSessionId);
      if (latest && latest.status !== "error") {
        const errored = this.stores.updateSessionState(targetSessionId, {
          status: "error",
          statusDetail: errMsg,
          errorCategory: classifySessionError(errMsg),
        });
        if (errored) this.wsHub.broadcast({ type: "session.updated", session: errored });
        this.recordDiagnostic(targetSessionId, errMsg, true);
      } else if (latest && latest.status === "error" && !latest.errorCategory) {
        const errored = this.stores.updateSessionState(targetSessionId, {
          errorCategory: classifySessionError(latest.statusDetail ?? errMsg),
        });
        if (errored) this.wsHub.broadcast({ type: "session.updated", session: errored });
      }
      throw err;
    }

    if (!dispatched) return;

    const targetUpd = this.stores.updateSessionState(targetSessionId, {
      lastActivity: opts?.steer ? "Steered by orchestrator" : "Guided by orchestrator",
    });
    if (targetUpd) this.wsHub.broadcast({ type: "session.updated", session: targetUpd });

    if (opts?.fromSessionId && opts.fromSessionId !== targetSessionId) {
      const actorUpd = this.stores.updateSessionState(opts.fromSessionId, {
        lastActivity: `Guided ${target.title}`,
      });
      if (actorUpd) this.wsHub.broadcast({ type: "session.updated", session: actorUpd });
    }

    this.emitOrchestrationEvent({
      engagementId: target.engagementId,
      kind: "guide",
      fromSessionId: opts?.fromSessionId || target.parentSessionId || target.id,
      toSessionId: target.id,
      label: opts?.steer ? "Steered subagent" : "Guided subagent",
      detail: message.trim().slice(0, 200),
    });
  }

  settleSession(
    sessionId: string,
    opts?: Loose<{ summary?: string; actorSessionId?: string }>,
  ): AgentSession {
    const existing = this.stores.getSession(sessionId);
    if (!existing) throw new Error(`Session not found: ${sessionId}`);

    this.teardownRuntime(sessionId);
    const cleanSummary = opts?.summary?.trim();
    const settledAt = new Date().toISOString();

    const updated = this.stores.updateSessionState(sessionId, {
      status: "settled",
      settledAt,
      archivedAt: null,
      statusDetail: cleanSummary || "Settled",
      errorCategory: null,
      connectionWarning: null,
      ...(cleanSummary ? { summary: cleanSummary } : {}),
      lastActivity: "Settled",
    })!;
    this.wsHub.broadcast({ type: "session.updated", session: updated });
    this.recordDiagnostic(sessionId, cleanSummary ? `Settled: ${cleanSummary}` : "Session settled");

    this.emitOrchestrationEvent({
      engagementId: existing.engagementId,
      kind: "settled",
      fromSessionId: opts?.actorSessionId || existing.parentSessionId || sessionId,
      toSessionId: sessionId,
      label: "Settled",
      detail: cleanSummary || "Completed & settled",
    });

    if (existing.parentSessionId) {
      const parentUpd = this.stores.updateSessionState(existing.parentSessionId, {
        lastActivity: `Settled ${existing.title}`,
      });
      if (parentUpd) this.wsHub.broadcast({ type: "session.updated", session: parentUpd });
    }

    return updated;
  }

  archiveSession(
    sessionId: string,
    opts?: Loose<{ reason?: string; actorSessionId?: string }>,
  ): AgentSession {
    const existing = this.stores.getSession(sessionId);
    if (!existing) throw new Error(`Session not found: ${sessionId}`);

    this.teardownRuntime(sessionId);
    const cleanReason = opts?.reason?.trim();
    const archivedAt = new Date().toISOString();

    const updated = this.stores.updateSessionState(sessionId, {
      status: "archived",
      archivedAt,
      statusDetail: cleanReason || "Archived",
      errorCategory: null,
      connectionWarning: null,
      lastActivity: "Archived",
    })!;
    this.wsHub.broadcast({ type: "session.updated", session: updated });
    this.recordDiagnostic(sessionId, cleanReason ? `Archived: ${cleanReason}` : "Session archived");

    this.emitOrchestrationEvent({
      engagementId: existing.engagementId,
      kind: "archived",
      fromSessionId: opts?.actorSessionId || existing.parentSessionId || sessionId,
      toSessionId: sessionId,
      label: "Archived",
      detail: cleanReason || "Archived",
    });

    if (existing.parentSessionId) {
      const parentUpd = this.stores.updateSessionState(existing.parentSessionId, {
        lastActivity: `Archived ${existing.title}`,
      });
      if (parentUpd) this.wsHub.broadcast({ type: "session.updated", session: parentUpd });
    }

    return updated;
  }

  reparentSession(sessionId: string, parentSessionId: string | null): AgentSession {
    const existing = this.stores.getSession(sessionId);
    if (!existing) throw new Error(`Session not found: ${sessionId}`);

    if (parentSessionId) {
      if (parentSessionId === sessionId) {
        throw new Error("A session cannot report to itself");
      }
      const parent = this.stores.getSession(parentSessionId);
      if (!parent) throw new Error(`Parent session not found: ${parentSessionId}`);
      if (parent.engagementId !== existing.engagementId) {
        throw new Error("Parent session belongs to another engagement");
      }
      let cursor: AgentSession | null = parent;
      const seen = new Set<string>([sessionId]);
      while (cursor) {
        if (seen.has(cursor.id)) {
          throw new Error("Cannot create reporting cycle");
        }
        seen.add(cursor.id);
        cursor = cursor.parentSessionId ? this.stores.getSession(cursor.parentSessionId) : null;
      }
    }

    const updated = this.stores.updateSessionState(sessionId, {
      parentSessionId: parentSessionId ?? null,
    })!;
    this.wsHub.broadcast({ type: "session.updated", session: updated });
    if (parentSessionId) {
      this.emitOrchestrationEvent({
        engagementId: existing.engagementId,
        kind: "reparent",
        fromSessionId: parentSessionId,
        toSessionId: sessionId,
        label: "Assigned to orchestrator",
        detail: existing.title,
      });
    }
    return updated;
  }

  stopSession(sessionId: string): AgentSession | null {
    this.teardownRuntime(sessionId);
    const updated = this.stores.updateSessionState(sessionId, {
      status: "stopped",
      errorCategory: null,
      connectionWarning: null,
      lastActivity: "Stopped",
    });
    if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    return updated;
  }

  shutdown(): void {
    this.stopAll();
  }

  stopAll(): void {
    this.shuttingDown = true;
    for (const entry of this.stderrBuffers.values()) {
      clearTimeout(entry.timer);
    }
    this.stderrBuffers.clear();
    for (const timer of this.nodeDisconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.nodeDisconnectTimers.clear();
    for (const id of [...this.runtimes.keys()]) {
      this.stopSession(id);
    }
  }
}

/**
 * Maps an approval decision onto one of the ACP permission options.
 * Returns undefined when no option matches (caller replies "cancelled").
 */
function chooseAcpOption(
  options: Array<{ optionId: string; name: string; kind: string }>,
  approved: boolean,
): string | undefined {
  const preferredKinds = approved
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const match = options.find((o) => o.kind === kind);
    if (match) return match.optionId;
  }
  const fallback = approved ? /allow|approv|accept/i : /reject|deny|declin/i;
  return options.find((o) => fallback.test(o.kind) || fallback.test(o.name))?.optionId;
}

function normalizeAvailableModels(raw: Array<Record<string, unknown>>): AvailableModel[] {
  const out: AvailableModel[] = [];
  for (const m of raw) {
    const provider = typeof m.provider === "string" ? m.provider : "";
    const id = typeof m.id === "string" ? m.id : "";
    if (!provider || !id) continue;
    out.push(omitUndefined<AvailableModel>({
      provider,
      id,
      name: typeof m.name === "string" ? m.name : undefined,
      reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
    }));
  }
  return out;
}
