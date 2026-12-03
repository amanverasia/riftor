import { stripWildcardPrefix, type AgentSession, type ProviderKind } from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorStores } from "../db/stores.ts";
import type { SessionManager } from "./sessionManager.ts";

export class EngagementOrchestrator {
  constructor(
    private readonly stores: RiftorStores,
    private readonly sessionManager: SessionManager,
    private readonly wsHub: WsHub,
  ) {}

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

  async startScanPipeline(input: {
    engagementId: string;
    target: string;
    scanType: "quick" | "baseline" | "full";
    machineId?: string;
    provider?: ProviderKind;
    model?: string;
    customInstructions?: string;
  }): Promise<{ goalId: string; reconSession: AgentSession }> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    const cleanTarget = stripWildcardPrefix(input.target) || input.target;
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
      `Run structured reconnaissance against in-scope target "${cleanTarget}".`,
      `1. Start with \`riftor_recon(task: "batch", target: "${cleanTarget}")\`.`,
      `2. Record discovered subdomains/services/endpoints into the Asset Graph via \`riftor_asset\`.`,
      `3. Record key factual findings via \`riftor_exploration(action: "add_fact")\`.${extra}`,
    ].join("\n");

    const reconSession = await this.sessionManager.createSession({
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
          const blocked = this.stores.updateExplorationNode(goal.id, {
            status: "blocked",
            detail: `Recon halted: ${result.error || "session error"}`,
          });
          if (blocked) this.wsHub.broadcast({ type: "exploration.upserted", node: blocked });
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
      const testerSession = await this.sessionManager.createSession({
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
            const blocked = this.stores.updateExplorationNode(intent.id, {
              status: "blocked",
              detail: `Testing halted: ${result.error || "session error"}`,
            });
            if (blocked) this.wsHub.broadcast({ type: "exploration.upserted", node: blocked });
            return;
          }
          void this.chainAnalyst(engagementId, goalId, target, machineId, provider, model);
        });
      }
    } catch {
      // non-fatal background chain error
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
      await this.sessionManager.createSession({
        engagementId,
        machineId,
        provider,
        role: "analyst",
        model,
        title: `Analyst Report: ${target}`,
        intentNodeId: goalId,
        initialPrompt: [
          `Review all findings via \`riftor_finding(action: "list")\` and evidence via \`riftor_evidence(action: "list")\`.`,
          `Deduplicate, refine severity/CVSS/remediation, mark goal "${goalId}" proven with \`riftor_exploration(action: "prove_goal")\`, and generate the Markdown report via \`riftor_report(format: "markdown")\`.`,
        ].join("\n"),
      });
    } catch {
      // non-fatal
    }
  }

  async startAutonomousGoal(input: {
    engagementId: string;
    goal: string;
    machineId?: string;
    provider?: ProviderKind;
    model?: string;
  }): Promise<{ goalId: string; plannerSession: AgentSession }> {
    const engagement = this.stores.getEngagement(input.engagementId);
    if (!engagement) throw new Error(`Engagement not found: ${input.engagementId}`);

    const goalNode = this.stores.addExplorationNode(engagement.id, {
      kind: "goal",
      title: input.goal,
      detail: "Autonomous exploration goal",
      status: "in_progress",
    });
    this.wsHub.broadcast({ type: "exploration.upserted", node: goalNode });

    const machineId = this.pickWorkerMachine(input.machineId);
    const plannerSession = await this.sessionManager.createSession({
      engagementId: engagement.id,
      machineId,
      provider: input.provider ?? "omp",
      role: "planner",
      model: input.model,
      title: `Planner: ${input.goal.slice(0, 40)}`,
      intentNodeId: goalNode.id,
      initialPrompt: [
        `Autonomous Goal ID: \`${goalNode.id}\``,
        `Goal: ${input.goal}`,
        "",
        `1. Inspect assets (\`riftor_asset\`) and exploration graph (\`riftor_exploration(action: "overview")\`).`,
        `2. Record concrete intents under goal \`${goalNode.id}\` and delegate parallel recon/tester/analyst tasks using \`riftor_delegate\`.`,
        `3. When evidence supports completion, call \`riftor_exploration(action: "prove_goal", goalId: "${goalNode.id}")\`.`,
      ].join("\n"),
    });

    return { goalId: goalNode.id, plannerSession };
  }
}
