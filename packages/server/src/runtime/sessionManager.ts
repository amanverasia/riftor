import { randomBytes, randomUUID } from "node:crypto";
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
} from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import { loadSecrets } from "../config.ts";
import type { RiftorStores } from "../db/stores.ts";
import { AcpClient } from "./acpClient.ts";
import { classifySessionError } from "./errorClassifier.ts";
import type { NodeHub } from "./nodeHub.ts";
import { PiRpcClient, type RpcUiRequestFrame } from "./piRpcClient.ts";
import { buildSshBareRpcLaunch, buildSshRpcLaunch, stageExtensionToSshMachine } from "./sshTransport.ts";

export interface SessionTokenContext {
  sessionId: string;
  engagementId: string;
  machineId: string;
}

export interface CreateSessionInput {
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
}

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

export class SessionManager {
  private readonly runtimes = new Map<string, LiveRuntime>();
  private readonly sessionTokens = new Map<string, SessionTokenContext>();
  private readonly pendingUiToApproval = new Map<string, string>();
  private readonly budgetTurnOverrides = new Set<string>();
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
      onStderr: (sessionId, chunk) => this.recordDiagnostic(sessionId, chunk),
      onExit: (sessionId, code) => {
        const activeRt = this.runtimes.get(sessionId);
        if (activeRt && activeRt.kind === "remote_node") {
          this.handleProcessExit(sessionId, activeRt, code);
        }
      },
      onNodeDisconnected: (machineId) => this.handleNodeDisconnected(machineId),
      onNodeReconnected: (machineId) => this.handleNodeReconnected(machineId),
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

  private teardownRuntime(sessionId: string): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    rt.stopped = true;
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

    const provider: ProviderKind = input.provider ?? "omp";
    const role: AgentRole = input.role ?? "operator";
    const { machine, binary } = this.resolveMachineAndBinary(input.machineId, provider);
    const isRemote = machine.kind === "ssh" || machine.kind === "remote_daemon";
    const workdir =
      input.workdir ||
      (isRemote ? machine.remoteWorkdir || `/tmp/riftor/${engagement.slug}` : engagement.workdir);

    const sessionId = `ses_${randomUUID().slice(0, 8)}`;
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
    opts: {
      continueSession: boolean;
      initialPrompt?: string;
      customCommand?: { command: string; args: string[] };
    },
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

    const localEnv: Record<string, string> =
      machine.kind === "local"
        ? Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};

    const injectedEnv: Record<string, string> = {
      // Local sessions inherit this host's environment (provider keys, PATH).
      // Remote sessions must not: their host/daemon owns HOME/PATH.
      ...localEnv,
      RIFTOR_API_URL: apiUrl,
      RIFTOR_SESSION_TOKEN: sessionToken,
      RIFTOR_ENGAGEMENT_ID: engagement.id,
      RIFTOR_SESSION_ID: session.id,
      RIFTOR_ROLE: session.role,
      RIFTOR_NOISE_PROFILE: engagement.noiseProfile,
      RIFTOR_NONCE: nonce,
      ...(secrets.shodanApiKey ? { SHODAN_API_KEY: secrets.shodanApiKey } : {}),
      ...(secrets.githubToken ? { GITHUB_TOKEN: secrets.githubToken } : {}),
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
    }

    let spawnCommand = binary;
    let spawnArgs: string[] = [];
    let spawnCwd: string | undefined = session.workdir;

    if (opts.customCommand) {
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

    if (session.provider === "acp" && !opts.customCommand) {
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
        env: { ...process.env, ...injectedEnv },
        handlers: {
          onNotification: (_method, params) => {
            const text = typeof params.text === "string" ? params.text : JSON.stringify(params);
            this.wsHub.broadcast({ type: "session.delta", sessionId: session.id, kind: "text", delta: text });
          },
          onStderr: (chunk) => this.recordDiagnostic(session.id, chunk),
          onExit: (code) => this.handleProcessExit(session.id, acpRt, code),
        },
      });
      acpRt.acpClient = acpClient;
      acpClient.start();
      await acpClient.initialize(session.workdir);
      this.runtimes.set(session.id, acpRt);
      const idleSession = this.stores.updateSessionState(session.id, { status: "idle", statusDetail: null })!;
      this.wsHub.broadcast({ type: "session.updated", session: idleSession });
      if (opts.initialPrompt) {
        void this.sendPrompt(session.id, opts.initialPrompt);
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
      env: { ...process.env, ...injectedEnv },
      handlers: {
        onFrame: (frame) => this.handlePiFrame(session.id, frame),
        onUiRequest: (req) => this.handleUiRequest(session.id, req),
        onStderr: (chunk) => this.recordDiagnostic(session.id, chunk),
        onExit: (code) => this.handleProcessExit(session.id, piRt, code),
      },
    });
    piRt.piClient = piClient;

    piClient.start();
    this.runtimes.set(session.id, piRt);

    try {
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

      if (opts.initialPrompt) {
        await this.sendPrompt(session.id, opts.initialPrompt);
      }
      return this.stores.getSession(session.id)!;
    } catch (err) {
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
    const type = String(frame.type || "");
    if (type === "agent_start") {
      const rt = this.runtimes.get(sessionId);
      if (rt) rt.lastTurnError = null;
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
      const rt = this.runtimes.get(sessionId);
      const turnError = rt?.lastTurnError ?? null;
      if (rt) rt.lastTurnError = null;

      const msgs = this.stores.listSessionMessages(sessionId);
      const latestAssistant = [...msgs]
        .reverse()
        .find((m) => m.role === "assistant" && !isMeaninglessAssistantFiller(m.content));
      const latestText = latestAssistant?.content?.trim() ?? "";
      const summary = latestText
        ? latestText.replace(/\s+/g, " ").slice(0, 260)
        : undefined;

      const updated = this.stores.updateSessionState(sessionId, {
        status: turnError ? "error" : "idle",
        statusDetail: turnError,
        errorCategory: turnError ? classifySessionError(turnError) : null,
        ...(summary ? { summary } : {}),
        lastActivity: turnError ? "Turn failed" : "Turn completed",
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });

      if (rt?.piClient) {
        void rt.piClient
          .request({ type: "get_session_stats" }, 2_000)
          .then((res) => {
            const cost = res.data?.cost as { total?: number } | undefined;
            if (typeof cost?.total === "number") {
              const costUpd = this.stores.updateSessionState(sessionId, { costUsd: cost.total });
              if (costUpd) this.wsHub.broadcast({ type: "session.updated", session: costUpd });
            }
          })
          .catch(() => {});
      }

      if (
        updated?.parentSessionId &&
        !rt?.stopped &&
        updated.status !== "settled" &&
        updated.status !== "archived"
      ) {
        this.notifyParentOfChildCompletion(updated, latestText, turnError);
      }

      if (rt) {
        const result: SessionTurnResult = turnError ? { ok: false, error: turnError } : { ok: true };
        rt.completedTurns += 1;
        rt.lastCompletedResult = result;
        const listeners = rt.idleListeners.splice(0, rt.idleListeners.length);
        for (const fn of listeners) fn(result);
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
        const rt = this.runtimes.get(sessionId);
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

  private handleUiRequest(sessionId: string, req: RpcUiRequestFrame): void {
    const session = this.stores.getSession(sessionId);
    if (!session) return;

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
    decision: {
      approved: boolean;
      value?: string;
      note?: string;
      allowHostForEngagement?: boolean;
      resolvedBy?: string;
    },
  ): ApprovalRequest {
    const existing = this.stores.getApproval(approvalId);
    if (!existing) throw new Error(`Approval not found: ${approvalId}`);
    if (existing.status !== "pending") return existing;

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

    const resolved = this.stores.resolveApproval(
      approvalId,
      decision.approved ? "approved" : "denied",
      decision.note,
      decision.value,
      decision.resolvedBy,
    )!;
    this.wsHub.broadcast({ type: "approval.resolved", approval: resolved });

    const rt = this.runtimes.get(existing.sessionId);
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
          void this.sendPrompt(existing.sessionId, pendingPrompt, steer).catch(() => {});
        }
      } else {
        this.budgetTurnOverrides.delete(existing.sessionId);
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

    const rpcReqId = existing.rpcRequestId || this.pendingUiToApproval.get(approvalId);
    if (rpcReqId && rt) {
      let dispatched = false;
      if (rt.kind === "remote_node" && rt.machineId && this.nodeHub) {
        if (existing.kind === "agent_select" || existing.kind === "agent_input") {
          if (decision.approved && decision.value !== undefined) {
            this.nodeHub.sendRemoteUiResponse(rt.machineId, existing.sessionId, rpcReqId, { value: decision.value });
          } else {
            this.nodeHub.sendRemoteUiResponse(rt.machineId, existing.sessionId, rpcReqId, { cancelled: true });
          }
        } else {
          this.nodeHub.sendRemoteUiResponse(rt.machineId, existing.sessionId, rpcReqId, { confirmed: decision.approved });
        }
        dispatched = true;
      } else if (rt.piClient) {
        if (existing.kind === "agent_select" || existing.kind === "agent_input") {
          if (decision.approved && decision.value !== undefined) {
            rt.piClient.respondUiValue(rpcReqId, decision.value);
          } else {
            rt.piClient.respondUiCancel(rpcReqId);
          }
        } else {
          rt.piClient.respondUiConfirm(rpcReqId, decision.approved);
        }
        dispatched = true;
      }
      if (dispatched) {
        const resumed = this.stores.updateSessionState(existing.sessionId, {
          status: "working",
          statusDetail: null,
          errorCategory: null,
          connectionWarning: null,
        });
        if (resumed) this.wsHub.broadcast({ type: "session.updated", session: resumed });
      }
    }
    this.pendingUiToApproval.delete(approvalId);
    return resolved;
  }

  private recordDiagnostic(sessionId: string, text: string, isError = false): void {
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

    if (activeRt === exitedRt) {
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
      details: { totalSpend, budgetUsd, pendingPrompt, steer },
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
          this.blockSessionForBudget(session, engagement, totalSpend, message, steer);
          return { dispatched: false };
        }
      }
    }

    const userMsg = this.stores.appendSessionMessage({
      sessionId,
      role: "user",
      kind: "text",
      content: message,
    });
    this.wsHub.broadcast({ type: "session.message", message: userMsg });

    const working = this.stores.updateSessionState(sessionId, {
      status: "working",
      statusDetail: null,
      errorCategory: null,
    });
    if (working) this.wsHub.broadcast({ type: "session.updated", session: working });

    if (rt.kind === "acp" && rt.acpClient) {
      try {
        const result = await rt.acpClient.prompt(message);
        const text = typeof result === "string" ? result : JSON.stringify(result);
        if (!isMeaninglessAssistantFiller(text)) {
          const msg = this.stores.appendSessionMessage({
            sessionId,
            role: "assistant",
            kind: "text",
            content: text,
          });
          this.wsHub.broadcast({ type: "session.message", message: msg });
        }
        const idle = this.stores.updateSessionState(sessionId, { status: "idle", errorCategory: null });
        if (idle) this.wsHub.broadcast({ type: "session.updated", session: idle });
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
    if (!rt.piClient) return;
    await rt.piClient.abort();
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

    const client = new PiRpcClient({ command, args });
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
    opts?: { steer?: boolean; fromSessionId?: string },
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
    opts?: { summary?: string; actorSessionId?: string },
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
    opts?: { reason?: string; actorSessionId?: string },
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
    for (const timer of this.nodeDisconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.nodeDisconnectTimers.clear();
    for (const id of [...this.runtimes.keys()]) {
      this.stopSession(id);
    }
  }
}

function normalizeAvailableModels(raw: Array<Record<string, unknown>>): AvailableModel[] {
  const out: AvailableModel[] = [];
  for (const m of raw) {
    const provider = typeof m.provider === "string" ? m.provider : "";
    const id = typeof m.id === "string" ? m.id : "";
    if (!provider || !id) continue;
    out.push({
      provider,
      id,
      name: typeof m.name === "string" ? m.name : undefined,
      reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
    });
  }
  return out;
}
