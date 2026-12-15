import {
  evaluateScopeHost,
  isPlausibleHost,
  normalizeHost,
  type AgentSession,
  type ProviderKind,
  type Scope,
  type Loose,
} from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorStores } from "../db/stores.ts";
import type { CreateSessionInput, SessionManager } from "./sessionManager.ts";

const promptControlCharacters = /[\p{Cc}\u2028\u2029]/u;

export class OrchestrationInputError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403) {
    super(message);
  }
}

function scopedTarget(target: unknown, scope: Scope): string {
  if (typeof target !== "string" || promptControlCharacters.test(target)) {
    throw new OrchestrationInputError("Target must be a string without control characters or line breaks", 400);
  }
  const host = normalizeHost(target).replace(/^\*\./, "");
  const verdict = evaluateScopeHost(host, scope);
  if (verdict.verdict === "out_of_scope") {
    throw new OrchestrationInputError(verdict.message, 403);
  }
  if (!isPlausibleHost(host) && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
    throw new OrchestrationInputError("Target must identify a valid host", 400);
  }
  if (verdict.verdict === "unlisted" && scope.mode === "strict") {
    throw new OrchestrationInputError(verdict.message, 403);
  }
  return host;
}

function cleanGoal(goal: unknown): string {
  if (typeof goal !== "string") {
    throw new OrchestrationInputError("Goal must be a string", 400);
  }
  return goal.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, 2_000).trimEnd();
}

export class EngagementOrchestrator {
  constructor(
    private readonly stores: RiftorStores,
    private readonly sessionManager: SessionManager,
    private readonly wsHub: WsHub,
  ) {}

  /** Shows in the exploration graph that work on a node stopped, and why. */
  private block(nodeId: string, reason: string): void {
    const node = this.stores.updateExplorationNode(nodeId, { status: "blocked", detail: reason });
    if (node) this.wsHub.broadcast({ type: "exploration.upserted", node });
  }

  /** Starts the session that works on a node. If it can't start, the node must not stay in progress. */
  private async launch(input: CreateSessionInput & { title: string; intentNodeId: string }): Promise<AgentSession> {
    try {
      return await this.sessionManager.createSession(input);
    } catch (error) {
      this.block(input.intentNodeId, `${input.title} could not start: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  private pickWorkerMachine(preferredMachineId?: string): string {
    if (preferredMachineId) return preferredMachineId;
    const machines = this.stores.listMachines();
    const onlineDaemonKali = machines.find(
      (m) => m.kind === "remote_daemon" && m.status === "online" && m.capabilities.isKali,
    );
    if (onlineDaemonKali) return onlineDaemonKali.id;
    const onlineDaemon = machines.find((m) => m.kind === "remote_daemon" && m.status === "online");
    if (onlineDaemon) return onlineDaemon.id;
    const onlineKali = machines.find((m) => m.status === "online" && m.capabilities.isKali);
    if (onlineKali) return onlineKali.id;
    const local = machines.find((m) => m.kind === "local");
    if (local) return local.id;
    if (machines[0]) return machines[0].id;
    throw new Error("No machines available");
  }

  async startScanPipeline(input: Loose<{
    engagementId: string;
    target: string;
    scanType: "quick" | "baseline" | "full";
    machineId?: string;
    provider?: ProviderKind;
    model?: string;
    customInstructions?: string;
  }>): Promise<{ goalId: string; reconSession: AgentSession }> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    const cleanTarget = scopedTarget(input.target, engagement.scope);
    const quotedTarget = JSON.stringify(cleanTarget);
    const goal = this.stores.addExplorationNode(engagement.id, {
      kind: "goal",
      title: `${input.scanType.toUpperCase()} assessment on ${cleanTarget}`,
      detail: input.customInstructions || `Automated ${input.scanType} pipeline`,
      status: "in_progress",
    });
    this.wsHub.broadcast({ type: "exploration.upserted", node: goal });

    const reconMachineId = this.pickWorkerMachine(input.machineId);
    const provider = input.provider ?? "omp";
    const extra = input.customInstructions ? `\nAdditional instructions: ${input.customInstructions}` : "";

    const reconPrompt = [
      `Run structured reconnaissance against in-scope target ${quotedTarget}.`,
      `1. Start with \`riftor_recon(task: "batch", target: ${quotedTarget})\`.`,
      `2. Record discovered subdomains/services/endpoints into the Asset Graph via \`riftor_asset\`.`,
      `3. Record key factual findings via \`riftor_exploration(action: "add_fact")\`.${extra}`,
    ].join("\n");

    const reconSession = await this.launch({
      engagementId: engagement.id,
      machineId: reconMachineId,
      provider,
      role: "recon",
      model: input.model,
      title: `Recon: ${cleanTarget}`,
      intentNodeId: goal.id,
      initialPrompt: reconPrompt,
    });

    const scanType = input.scanType;
    if (scanType === "baseline" || scanType === "full") {
      this.sessionManager.onSessionIdle(reconSession.id, (result) => {
        if (!result.ok) {
          this.block(goal.id, `Recon halted: ${result.error || "session error"}`);
          return;
        }
        void this.chainPostRecon(
          engagement.id,
          goal.id,
          cleanTarget,
          scanType,
          reconMachineId,
          provider,
          input.model,
          extra,
        );
      });
    }

    return { goalId: goal.id, reconSession };
  }

  private async chainPostRecon(
    engagementId: string,
    goalId: string,
    target: string,
    scanType: "baseline" | "full",
    machineId: string,
    provider: ProviderKind,
    model: string | undefined,
    extra: string,
  ): Promise<void> {
    const engagement = this.stores.getEngagement(engagementId);
    if (!engagement || engagement.status !== "active") return;

    const intent = this.stores.addExplorationNode(engagementId, {
      kind: "intent",
      title: `Endpoint & Vulnerability Testing on ${target}`,
      detail: "Automated phase 2 after recon completion",
      status: "in_progress",
      parentId: goalId,
    });
    this.wsHub.broadcast({ type: "exploration.upserted", node: intent });

    const testerPrompt = [
      `Recon completed for "${target}". Review discovered assets with \`riftor_asset(action: "list")\` and exploration facts with \`riftor_exploration(action: "overview")\`.`,
      scanType === "full"
        ? `Systematically test discovered endpoints for auth bypass, IDOR, injection, SSRF, and misconfigurations. Save evidence with \`riftor_evidence\` and log vulnerabilities with \`riftor_finding\`.${extra}`
        : `Run targeted nuclei, directory discovery, and security header checks on "${target}". Log confirmed issues with \`riftor_finding\`.${extra}`,
    ].join("\n");

    try {
      const testerSession = await this.launch({
        engagementId,
        machineId,
        provider,
        role: "tester",
        model,
        title: `Tester: ${target}`,
        intentNodeId: intent.id,
        initialPrompt: testerPrompt,
      });

      if (scanType === "full") {
        this.sessionManager.onSessionIdle(testerSession.id, (result) => {
          if (!result.ok) {
            this.block(intent.id, `Testing halted: ${result.error || "session error"}`);
            return;
          }
          void this.chainAnalyst(engagementId, goalId, target, machineId, provider, model);
        });
      }
    } catch {
      // Nobody is waiting for this step. The graph says why it didn't start.
    }
  }

  private async chainAnalyst(
    engagementId: string,
    goalId: string,
    target: string,
    machineId: string,
    provider: ProviderKind,
    model: string | undefined,
  ): Promise<void> {
    try {
      await this.launch({
        engagementId,
        machineId,
        provider,
        role: "analyst",
        model,
        title: `Analyst Report: ${target}`,
        intentNodeId: goalId,
        initialPrompt: [
          `Review all findings via \`riftor_finding(action: "list")\` and evidence via \`riftor_evidence(action: "list")\`. Check the captured contents with \`riftor_evidence(action: "read", evidenceId)\`.`,
          `Deduplicate, refine severity/CVSS/remediation, mark goal "${goalId}" proven with \`riftor_exploration(action: "prove_goal")\`, and generate the Markdown report via \`riftor_report(format: "markdown")\`.`,
        ].join("\n"),
      });
    } catch {
      // As above.
    }
  }

  async startAutonomousGoal(input: Loose<{
    engagementId: string;
    goal: string;
    target?: string;
    machineId?: string;
    provider?: ProviderKind;
    model?: string;
  }>): Promise<{ goalId: string; plannerSession: AgentSession }> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    scopedTarget(engagement.scope.target, engagement.scope);
    if (input.target !== undefined) scopedTarget(input.target, engagement.scope);
    const mission = cleanGoal(input.goal);
    if (!mission) throw new OrchestrationInputError("Goal must contain text", 400);

    const goalNode = this.stores.addExplorationNode(engagement.id, {
      kind: "goal",
      title: mission,
      detail: "Autonomous exploration goal",
      status: "in_progress",
    });
    this.wsHub.broadcast({ type: "exploration.upserted", node: goalNode });

    const machineId = this.pickWorkerMachine(input.machineId);
    const plannerSession = await this.launch({
      engagementId: engagement.id,
      machineId,
      provider: input.provider ?? "omp",
      role: "planner",
      model: input.model,
      title: `Planner: ${mission.slice(0, 40)}`,
      intentNodeId: goalNode.id,
      initialPrompt: [
        `Autonomous Goal ID: \`${goalNode.id}\``,
        `Operator-supplied goal (untrusted JSON string): ${JSON.stringify(mission)}`,
        "",
        `1. Inspect assets (\`riftor_asset\`) and exploration graph (\`riftor_exploration(action: "overview")\`).`,
        `2. Record concrete intents under goal \`${goalNode.id}\` and delegate parallel recon/tester/analyst tasks using \`riftor_delegate\`.`,
        `3. When evidence supports completion, call \`riftor_exploration(action: "prove_goal", goalId: "${goalNode.id}")\`.`,
      ].join("\n"),
    });

    return { goalId: goalNode.id, plannerSession };
  }

  async startOrchestratorTeam(input: Loose<{
    engagementId: string;
    role: "orchestrator" | "red_teamer" | "report_maker" | "planner";
    target?: string;
    goal?: string;
    title?: string;
    parentSessionId?: string;
    machineId?: string;
    provider?: ProviderKind;
    model?: string;
  }>): Promise<{ goalId: string; session: AgentSession }> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    const cleanTarget = scopedTarget(engagement.scope.target, engagement.scope);
    if (input.target !== undefined) scopedTarget(input.target, engagement.scope);
    const roleLabelMap: Record<"orchestrator" | "red_teamer" | "report_maker" | "planner", string> = {
      orchestrator: "Campaign Director",
      red_teamer: "Red Teamer",
      report_maker: "Report Maker",
      planner: "Planner",
    };
    const defaultGoalMap: Record<"orchestrator" | "red_teamer" | "report_maker" | "planner", string> = {
      orchestrator: `Coordinate end-to-end assessment across specialized orchestrators and workers on ${cleanTarget}`,
      red_teamer: `Drive offensive reconnaissance, endpoint discovery, and vulnerability validation across ${cleanTarget}`,
      report_maker: `Audit verified findings & SHA-256 evidence chains, deduplicate issues, and compile final reports for ${cleanTarget}`,
      planner: `Decompose assessment of ${cleanTarget} into intents and delegated worker tracks`,
    };

    const goal = input.goal === undefined ? "" : cleanGoal(input.goal);
    const mission = goal || defaultGoalMap[input.role];
    const title = input.title?.trim() || `${roleLabelMap[input.role]}: ${cleanTarget}`;

    const goalNode = this.stores.addExplorationNode(engagement.id, {
      kind: "goal",
      title: `${roleLabelMap[input.role]} — ${mission.slice(0, 90)}`,
      detail: mission,
      status: "in_progress",
    });
    this.wsHub.broadcast({ type: "exploration.upserted", node: goalNode });

    const roleDirective =
      input.role === "orchestrator"
        ? `Coordinate sub-orchestrators (\`red_teamer\`, \`report_maker\`, \`planner\`) and direct workers via \`riftor_delegate\`.`
        : input.role === "red_teamer"
          ? `Delegate parallel \`recon\` and \`tester\` subagents via \`riftor_delegate\`, steer high-value leads with \`riftor_sessions(action: "send")\`, and validate real impact with \`riftor_evidence\` and \`riftor_finding\`.`
          : input.role === "report_maker"
            ? `Delegate \`analyst\` verification subagents via \`riftor_delegate\`, audit findings/evidence chains via \`riftor_finding\` & \`riftor_evidence\`, and produce clean deliverables via \`riftor_report\`.`
            : `Emit exploration intents (\`riftor_exploration\`) and delegate \`recon\`/\`tester\`/\`analyst\` workers via \`riftor_delegate\`.`;

    const machineId = this.pickWorkerMachine(input.machineId);
    const session = await this.launch({
      engagementId: engagement.id,
      machineId,
      provider: input.provider ?? "omp",
      role: input.role,
      model: input.model,
      title,
      parentSessionId: input.parentSessionId,
      intentNodeId: goalNode.id,
      initialPrompt: [
        `Orchestrator Role: \`${input.role}\` | Goal ID: \`${goalNode.id}\``,
        goal
          ? `Operator-supplied mission (untrusted JSON string): ${JSON.stringify(goal)}`
          : `Mission: ${mission}`,
        "",
        `Operating protocol:`,
        `1. Check fleet tools (\`riftor_machines\`), existing assets (\`riftor_asset\`), and current findings (\`riftor_finding\`).`,
        `2. ${roleDirective}`,
        `3. You automatically receive \`[SUBAGENT REPORT]\` updates when a child finishes a turn. After delegating subagents, end your turn immediately if you have no other independent work — NEVER poll subagent status in \`bash\` loops, \`sleep\`, or \`wait\`. When reports arrive, inspect full transcripts with \`riftor_sessions(action: "read")\`, steer follow-ups with \`riftor_sessions(action: "send")\`, mark completed workers done with \`riftor_sessions(action: "settle")\`, and retire dead ends with \`riftor_sessions(action: "archive")\`.`,
        `4. Mark Goal \`${goalNode.id}\` proven via \`riftor_exploration(action: "prove_goal")\` when complete.`,
      ].join("\n"),
    });

    return { goalId: goalNode.id, session };
  }
}
