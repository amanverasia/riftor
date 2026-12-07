import type { MachineCapabilities } from "./machine.ts";
import type { AgentRole, ProviderKind } from "./session.ts";

export interface NodeHelloPayload {
  machineId?: string;
  name: string;
  capabilities: MachineCapabilities;
  activeSessionIds?: string[];
  nodeVersion?: string;
}

export type NodeToControlFrame =
  | { type: "node.hello"; payload: NodeHelloPayload }
  | { type: "node.heartbeat"; capabilities?: MachineCapabilities; activeSessionIds?: string[] }
  | {
      type: "node.session.started";
      requestId: string;
      sessionId: string;
      ok: boolean;
      model?: string;
      thinkingLevel?: string;
      error?: string;
    }
  | { type: "node.session.frame"; sessionId: string; frame: Record<string, unknown> }
  | { type: "node.session.ui_request"; sessionId: string; request: Record<string, unknown> }
  | { type: "node.session.stderr"; sessionId: string; chunk: string }
  | { type: "node.session.exit"; sessionId: string; code: number | null }
  | { type: "node.browser.frame"; streamId: string; ts: number; mime: "image/jpeg"; data: string }
  | { type: "node.browser.status"; streamId: string; running: boolean; url?: string; error?: string }
  | { type: "node.rpc.result"; requestId: string; ok: boolean; data?: unknown; error?: string };

export interface NodeSessionStartSpec {
  sessionId: string;
  engagementId: string;
  machineId: string;
  provider: ProviderKind;
  binary?: string;
  role: AgentRole;
  workdir: string;
  model?: string;
  thinkingLevel?: string;
  continueSession: boolean;
  env: Record<string, string>;
}

export type ControlToNodeFrame =
  | {
      type: "ctrl.welcome";
      machineId: string;
      machineName: string;
      extensionBundleSource?: string;
      extensionHash?: string;
    }
  | { type: "ctrl.session.start"; requestId: string; spec: NodeSessionStartSpec }
  | { type: "ctrl.session.prompt"; requestId: string; sessionId: string; message: string; steer: boolean }
  | { type: "ctrl.session.set_model"; requestId: string; sessionId: string; provider: string; modelId: string }
  | { type: "ctrl.session.set_thinking"; requestId: string; sessionId: string; level: string }
  | { type: "ctrl.session.abort"; requestId: string; sessionId: string }
  | { type: "ctrl.session.stop"; requestId: string; sessionId: string }
  | {
      type: "ctrl.session.ui_response";
      sessionId: string;
      rpcRequestId: string;
      confirmed?: boolean;
      value?: string;
      cancelled?: boolean;
    }
  | { type: "ctrl.models.list"; requestId: string; provider: ProviderKind; binary?: string }
  | {
      type: "ctrl.browser.start";
      requestId: string;
      streamId: string;
      url: string;
      engine?: "camoufox" | "chromium";
      width?: number;
      height?: number;
    }
  | { type: "ctrl.browser.navigate"; requestId: string; streamId: string; url: string }
  | { type: "ctrl.browser.stop"; requestId: string; streamId: string }
  | { type: "ctrl.probe"; requestId: string };
