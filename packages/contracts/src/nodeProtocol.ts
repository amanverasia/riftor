import type { BrowserFramePayload, BrowserRuntimeStatus } from "./browser.ts";
import type { MachineCapabilities } from "./machine.ts";
import type { AgentRole, ProviderKind } from "./session.ts";

/** The control plane closes the connection of a node that sends more than this in one frame. */
export const MAX_NODE_FRAME_BYTES = 16 * 1024 * 1024;

export interface NodeHelloPayload {
  machineId?: string;
  name: string;
  capabilities: MachineCapabilities;
  activeSessionIds?: string[];
  /** Those of them whose agent is in the middle of a turn. */
  workingSessionIds?: string[];
  nodeVersion?: string;
  /** Identifies this run of the daemon, which numbers its frames. Older nodes don't do that. */
  runId?: string;
}

/** Result of verifying the extension bundle pushed in `ctrl.welcome`. */
export interface NodeExtensionStatus {
  ok: boolean;
  expectedHash?: string;
  actualHash?: string;
  /** True only when the verified bundle was written to disk. */
  written: boolean;
  detail?: string;
}

/** Non-fatal node-side problem the control plane should surface. */
export interface NodeWarning {
  code: string;
  message: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

/**
 * Frames with a `seq` must not get lost. The node keeps them until the control plane says that it has
 * received them, and sends the rest again after a reconnect.
 */
export type NodeToControlFrame = { seq?: number } & (
  | { type: "node.hello"; payload: NodeHelloPayload }
  | { type: "node.heartbeat"; capabilities?: MachineCapabilities; activeSessionIds?: string[] }
  | { type: "node.extension.status"; status: NodeExtensionStatus }
  | { type: "node.warning"; warning: NodeWarning }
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
  // Older nodes don't send a message.
  | { type: "node.session.exit"; sessionId: string; code: number | null; message?: string }
  | { type: "node.rpc.result"; requestId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "node.browser.frame"; frame: BrowserFramePayload }
  | { type: "node.browser.status"; status: Omit<BrowserRuntimeStatus, "machineId"> }
);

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
      /** The last numbered frame that arrived from this run of the daemon. */
      received?: number;
    }
  /** Answers every heartbeat of a node that numbers its frames. */
  | { type: "ctrl.received"; seq: number }
  | { type: "ctrl.session.start"; requestId: string; spec: NodeSessionStartSpec }
  | { type: "ctrl.session.prompt"; requestId: string; sessionId: string; message: string; steer: boolean }
  | { type: "ctrl.session.set_model"; requestId: string; sessionId: string; provider: string; modelId: string }
  | { type: "ctrl.session.set_thinking"; requestId: string; sessionId: string; level: string }
  | { type: "ctrl.session.abort"; requestId: string; sessionId: string }
  | { type: "ctrl.session.stop"; requestId: string; sessionId: string }
  | { type: "ctrl.session.stats"; requestId: string; sessionId: string }
  | {
      type: "ctrl.session.ui_response";
      /** Older nodes don't confirm it. */
      requestId?: string;
      sessionId: string;
      rpcRequestId: string;
      confirmed?: boolean;
      value?: string;
      cancelled?: boolean;
    }
  | { type: "ctrl.models.list"; requestId: string; provider: ProviderKind; binary?: string }
  | { type: "ctrl.probe"; requestId: string }
  | { type: "ctrl.browser.rpc"; requestId: string; method: string; params?: Record<string, unknown> };
