import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import type {
  AgentRole,
  AgentSession,
  ApprovalKind,
  ApprovalRequest,
  ProviderKind,
} from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import { loadSecrets } from "../config.ts";
import type { RiftorStores } from "../db/stores.ts";
import { AcpClient } from "./acpClient.ts";
import { PiRpcClient, type RpcUiRequestFrame } from "./piRpcClient.ts";
import { buildSshRpcLaunch, stageExtensionToSshMachine } from "./sshTransport.ts";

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
  // Optional test override for spawning mock RPC binaries
  customCommand?: { command: string; args: string[] };
}

interface LiveRuntime {
  kind: "pi_rpc" | "acp";
  piClient?: PiRpcClient;
  acpClient?: AcpClient;
  sessionToken: string;
  idleListeners: Array<() => void>;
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
  private actualServerPort: number;

  constructor(
    private readonly stores: RiftorStores,
    private readonly wsHub: WsHub,
    private readonly config: RiftorConfig,
  ) {
    this.actualServerPort = config.port;
  }

  setServerPort(port: number): void {
    this.actualServerPort = port;
  }

  verifySessionToken(token: string): SessionTokenContext | null {
    return this.sessionTokens.get(token) ?? null;
  }

  private resolveMachineAndBinary(
    machineId: string | undefined,
    provider: ProviderKind,
  ): { machineId: string; binary: string } {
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

    return { machineId: chosen.id, binary };
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    const provider: ProviderKind = input.provider ?? "omp";
    const role: AgentRole = input.role ?? "operator";
    const { machineId, binary } = this.resolveMachineAndBinary(input.machineId, provider);
    const machine = this.stores.getMachine(machineId)!;
    const workdir =
      input.workdir ||
      (machine.kind === "ssh" ? machine.remoteWorkdir || `/tmp/riftor/${engagement.slug}` : engagement.workdir);

    const session = this.stores.createSessionRecord({
      engagementId: engagement.id,
      machineId,
      provider,
      role,
      title: input.title || `${role} (${machine.name})`,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      workdir,
      parentSessionId: input.parentSessionId,
      intentNodeId: input.intentNodeId,
    });
    this.wsHub.broadcast({ type: "session.updated", session });

    const sessionToken = randomBytes(24).toString("hex");
    this.sessionTokens.set(sessionToken, {
      sessionId: session.id,
      engagementId: engagement.id,
      machineId,
    });

    const secrets = loadSecrets(this.config.dataDir);
    const nonce = randomBytes(8).toString("hex");
    const remoteTunnelPort = 39000 + Math.floor(Math.random() * 8000);
    const apiUrl =
      machine.kind === "ssh"
        ? `http://127.0.0.1:${remoteTunnelPort}`
        : `http://127.0.0.1:${this.actualServerPort}`;

    const injectedEnv: Record<string, string> = {
      RIFTOR_API_URL: apiUrl,
      RIFTOR_SESSION_TOKEN: sessionToken,
      RIFTOR_ENGAGEMENT_ID: engagement.id,
      RIFTOR_SESSION_ID: session.id,
      RIFTOR_ROLE: role,
      RIFTOR_NOISE_PROFILE: engagement.noiseProfile,
      RIFTOR_NONCE: nonce,
      ...(secrets.shodanApiKey ? { SHODAN_API_KEY: secrets.shodanApiKey } : {}),
      ...(secrets.githubToken ? { GITHUB_TOKEN: secrets.githubToken } : {}),
    };

    let spawnCommand = binary;
    let spawnArgs: string[] = [];
    let spawnCwd: string | undefined = workdir;

    if (input.customCommand) {
      spawnCommand = input.customCommand.command;
      spawnArgs = input.customCommand.args;
    } else if (machine.kind === "ssh") {
      await stageExtensionToSshMachine(machine, this.config.extensionBundlePath);
      const launch = buildSshRpcLaunch({
        machine,
        remoteBinary: binary,
        provider,
        workdir,
        localServerPort: this.actualServerPort,
        remoteTunnelPort,
        env: injectedEnv,
      });
      spawnCommand = launch.command;
      spawnArgs = launch.args;
      spawnCwd = undefined;
    } else {
      mkdirSync(workdir, { recursive: true });
      const extArgs = existsSync(this.config.extensionBundlePath)
        ? ["--no-extensions", "-e", this.config.extensionBundlePath]
        : ["--no-extensions"];
      spawnArgs = [
        "--mode",
        provider === "acp" ? "acp" : "rpc",
        "--no-session",
        ...extArgs,
      ];
      if (input.model) spawnArgs.push("--model", input.model);
      if (input.thinkingLevel) spawnArgs.push("--thinking", input.thinkingLevel);
    }

    if (provider === "acp" && !input.customCommand) {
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
          onExit: (code) => this.handleProcessExit(session.id, code),
        },
      });
      acpClient.start();
      await acpClient.initialize(workdir);
      this.runtimes.set(session.id, { kind: "acp", acpClient, sessionToken, idleListeners: [] });
      const idleSession = this.stores.updateSessionState(session.id, { status: "idle" })!;
      this.wsHub.broadcast({ type: "session.updated", session: idleSession });
      if (input.initialPrompt) {
        void this.sendPrompt(session.id, input.initialPrompt);
      }
      return idleSession;
    }

    const piClient = new PiRpcClient({
      command: spawnCommand,
      args: spawnArgs,
      cwd: spawnCwd,
      env: { ...process.env, ...injectedEnv },
      handlers: {
        onFrame: (frame) => this.handlePiFrame(session.id, frame),
        onUiRequest: (req) => this.handleUiRequest(session.id, req),
        onStderr: (chunk) => this.recordDiagnostic(session.id, chunk),
        onExit: (code) => this.handleProcessExit(session.id, code),
      },
    });

    piClient.start();
    this.runtimes.set(session.id, { kind: "pi_rpc", piClient, sessionToken, idleListeners: [] });

    try {
      const state = await piClient.getState(10_000);
      const modelObj = state?.model as Record<string, unknown> | undefined;
      const modelName =
        modelObj && typeof modelObj.provider === "string" && typeof modelObj.id === "string"
          ? `${modelObj.provider}/${modelObj.id}`
          : input.model;
      const ready = this.stores.updateSessionState(session.id, {
        status: "idle",
        ...(modelName ? { model: modelName } : {}),
      })!;
      this.wsHub.broadcast({ type: "session.updated", session: ready });

      if (input.initialPrompt) {
        await this.sendPrompt(session.id, input.initialPrompt);
      }
      return this.stores.getSession(session.id)!;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errored = this.stores.updateSessionState(session.id, {
        status: "error",
        statusDetail: errMsg,
      })!;
      this.wsHub.broadcast({ type: "session.updated", session: errored });
      this.recordDiagnostic(session.id, errMsg, true);
      throw err;
    }
  }

  onSessionIdle(sessionId: string, cb: () => void): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt) {
      cb();
      return;
    }
    rt.idleListeners.push(cb);
  }

  private handlePiFrame(sessionId: string, frame: Record<string, unknown>): void {
    const type = String(frame.type || "");
    if (type === "agent_start") {
      const updated = this.stores.updateSessionState(sessionId, { status: "working", statusDetail: null });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
      return;
    }

    if (type === "agent_end") {
      const rt = this.runtimes.get(sessionId);
      const updated = this.stores.updateSessionState(sessionId, { status: "idle", statusDetail: null });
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
      if (rt) {
        const listeners = rt.idleListeners.splice(0, rt.idleListeners.length);
        for (const fn of listeners) fn();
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
      const extracted = extractTextFromAgentMessage(frame.message);
      if (extracted.role === "assistant" && extracted.text.trim()) {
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
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "tool",
        kind: "tool_call",
        toolName: String(frame.toolName || "tool"),
        toolCallId: typeof frame.toolCallId === "string" ? frame.toolCallId : undefined,
        toolInput: (frame.args as Record<string, unknown>) ?? {},
        content: `Running ${String(frame.toolName || "tool")}`,
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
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

      const approval = this.stores.createApproval({
        engagementId: session.engagementId,
        sessionId,
        machineId: session.machineId,
        kind,
        title: req.title || "Agent Approval Required",
        message: req.message || req.placeholder || req.title || "",
        details: { method: req.method, placeholder: req.placeholder, prefill: req.prefill },
        options: req.options,
        rpcRequestId: req.id,
      });
      this.pendingUiToApproval.set(approval.id, req.id);
      const blocked = this.stores.updateSessionState(sessionId, {
        status: "blocked",
        statusDetail: approval.title,
      });
      if (blocked) this.wsHub.broadcast({ type: "session.updated", session: blocked });
      this.wsHub.broadcast({ type: "approval.created", approval });
    }
  }

  resolveApproval(
    approvalId: string,
    decision: { approved: boolean; value?: string; note?: string },
  ): ApprovalRequest {
    const existing = this.stores.getApproval(approvalId);
    if (!existing) throw new Error(`Approval not found: ${approvalId}`);
    if (existing.status !== "pending") return existing;

    const resolved = this.stores.resolveApproval(
      approvalId,
      decision.approved ? "approved" : "denied",
      decision.note,
      decision.value,
    )!;
    this.wsHub.broadcast({ type: "approval.resolved", approval: resolved });

    const rt = this.runtimes.get(existing.sessionId);
    const rpcReqId = existing.rpcRequestId || this.pendingUiToApproval.get(approvalId);
    if (rt?.piClient && rpcReqId) {
      if (existing.kind === "agent_select" || existing.kind === "agent_input") {
        if (decision.approved && decision.value !== undefined) {
          rt.piClient.respondUiValue(rpcReqId, decision.value);
        } else {
          rt.piClient.respondUiCancel(rpcReqId);
        }
      } else {
        rt.piClient.respondUiConfirm(rpcReqId, decision.approved);
      }
      const resumed = this.stores.updateSessionState(existing.sessionId, {
        status: "working",
        statusDetail: null,
      });
      if (resumed) this.wsHub.broadcast({ type: "session.updated", session: resumed });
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

  private handleProcessExit(sessionId: string, code: number | null): void {
    const rt = this.runtimes.get(sessionId);
    if (rt) {
      this.sessionTokens.delete(rt.sessionToken);
      const listeners = rt.idleListeners.splice(0, rt.idleListeners.length);
      for (const fn of listeners) fn();
      this.runtimes.delete(sessionId);
    }
    const existing = this.stores.getSession(sessionId);
    if (existing && existing.status !== "stopped") {
      const nextStatus = code === 0 || code === null ? "stopped" : "error";
      const updated = this.stores.updateSessionState(sessionId, {
        status: nextStatus,
        statusDetail: code && code !== 0 ? `Exited with code ${code}` : null,
      });
      if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    }
  }

  async sendPrompt(sessionId: string, message: string, steer = false): Promise<void> {
    const rt = this.runtimes.get(sessionId);
    const session = this.stores.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!rt) throw new Error(`Session ${sessionId} has no live process`);

    const userMsg = this.stores.appendSessionMessage({
      sessionId,
      role: "user",
      kind: "text",
      content: message,
    });
    this.wsHub.broadcast({ type: "session.message", message: userMsg });

    const working = this.stores.updateSessionState(sessionId, { status: "working" });
    if (working) this.wsHub.broadcast({ type: "session.updated", session: working });

    if (rt.kind === "acp" && rt.acpClient) {
      const result = await rt.acpClient.prompt(message);
      const text = typeof result === "string" ? result : JSON.stringify(result);
      const msg = this.stores.appendSessionMessage({
        sessionId,
        role: "assistant",
        kind: "text",
        content: text,
      });
      this.wsHub.broadcast({ type: "session.message", message: msg });
      const idle = this.stores.updateSessionState(sessionId, { status: "idle" });
      if (idle) this.wsHub.broadcast({ type: "session.updated", session: idle });
      return;
    }

    if (!rt.piClient) throw new Error("Missing RPC client");
    if (steer) {
      await rt.piClient.steer(message);
    } else {
      await rt.piClient.prompt(message);
    }
  }

  async abortSession(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId);
    if (!rt?.piClient) return;
    await rt.piClient.abort();
  }

  async listModels(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const rt = this.runtimes.get(sessionId);
    if (!rt?.piClient) return [];
    return await rt.piClient.getAvailableModels(8_000);
  }

  async listModelsForMachine(machineId: string, provider: ProviderKind = "omp"): Promise<Array<Record<string, unknown>>> {
    const machine = this.stores.getMachine(machineId);
    if (!machine) throw new Error(`Machine not found: ${machineId}`);
    if (machine.kind !== "local") return [];
    const binary = provider === "pi" ? machine.capabilities.providers.pi || "pi" : machine.capabilities.providers.omp || "omp";
    const client = new PiRpcClient({
      command: binary,
      args: ["--mode", "rpc", "--no-session", "--no-extensions"],
    });
    client.start();
    try {
      return await client.getAvailableModels(8_000);
    } finally {
      client.stop();
    }
  }

  stopSession(sessionId: string): AgentSession | null {
    const rt = this.runtimes.get(sessionId);
    if (rt) {
      this.sessionTokens.delete(rt.sessionToken);
      rt.piClient?.stop();
      rt.acpClient?.stop();
      this.runtimes.delete(sessionId);
    }
    const updated = this.stores.updateSessionState(sessionId, { status: "stopped" });
    if (updated) this.wsHub.broadcast({ type: "session.updated", session: updated });
    return updated;
  }

  stopAll(): void {
    for (const id of [...this.runtimes.keys()]) {
      this.stopSession(id);
    }
  }
}
