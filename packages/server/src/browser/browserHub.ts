import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type {
  ApprovalRequest,
  BrowserContextSummary,
  BrowserFramePayload,
  BrowserInputEvent,
  BrowserProfileMeta,
  BrowserRuntimeStatus,
  BrowserSnapshotResult,
  BrowserStorageState,
  EvidenceSummary,
  Machine,
  Scope,
  Loose,
} from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorConfig } from "../config.ts";
import type { RiftorStores } from "../db/stores.ts";
import { ExpectedError } from "../expectedError.ts";
import type { NodeHub } from "../runtime/nodeHub.ts";
import type { SessionTokenContext } from "../runtime/sessionManager.ts";
import { sessionFindingWriteError } from "../security/sessionAuthority.ts";
import {
  BrowserManager,
  BrowserNotInstalledError,
  BrowserScopeError,
  type BrowserManagerOptions,
} from "./browserManager.ts";
import { BrowserProfileStore, validateProfileName } from "./browserProfiles.ts";
import { evaluateBrowserRequestScopeAsync } from "./scopeGuard.ts";

export class BrowserHttpError extends ExpectedError {
  constructor(statusCode: number, message: string) {
    super(message, statusCode);
  }
}

export interface BrowserHubOptions {
  stores: RiftorStores;
  wsHub: WsHub;
  config: RiftorConfig;
  nodeHub?: NodeHub | undefined;
  browserManagerOptions?: Partial<BrowserManagerOptions> | undefined;
}

const VALID_INPUT_TYPES = new Set([
  "click",
  "type",
  "key",
  "scroll",
  "navigate",
  "back",
  "forward",
  "reload",
]);

/**
 * Context IDs come back from remote nodes, so they are untrusted input: only a
 * plain identifier is accepted, never a path fragment. The local manager mints
 * `bctx_<hex>`; the allowlist stays a little wider for other daemon builds.
 */
const CONTEXT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Identity the control plane already knows; a node may not rewrite any of it. */
interface PinnedContextIdentity {
  engagementId: string;
  machineId: string;
  kind: BrowserContextSummary["kind"];
  sessionId?: string | undefined;
  /** Set for updates to a known context: the node must answer for that context. */
  contextId?: string | undefined;
  label?: string | undefined;
  profileName?: string | undefined;
}

function stripViewerStatusFields(status: BrowserRuntimeStatus): BrowserRuntimeStatus {
  const { executablePath: _ignored, ...rest } = status;
  return { ...rest, canInstall: false };
}

/**
 * Control-plane browser coordinator uniting local `BrowserManager`, remote `NodeDaemon`
 * browser RPCs, per-engagement `BrowserProfileStore`, live frame caching, and SHA-256
 * screenshot evidence persistence.
 */
export class BrowserHub {
  private readonly localManager: BrowserManager;
  private readonly profiles: BrowserProfileStore;
  private readonly frames = new Map<string, BrowserFramePayload>();
  private readonly contexts = new Map<string, BrowserContextSummary>();
  private readonly remoteStatuses = new Map<string, BrowserRuntimeStatus>();
  private readonly sessionContextIds = new Map<string, string>();
  private readonly stores: RiftorStores;
  private readonly wsHub: WsHub;
  private readonly config: RiftorConfig;
  private readonly nodeHub: NodeHub | undefined;

  constructor(opts: BrowserHubOptions) {
    this.stores = opts.stores;
    this.wsHub = opts.wsHub;
    this.config = opts.config;
    this.nodeHub = opts.nodeHub;
    this.profiles = new BrowserProfileStore(opts.config.dataDir);

    this.localManager = new BrowserManager({
      machineId: "mch_local",
      runtimeDir: join(opts.config.dataDir, "browser-runtime"),
      ...opts.browserManagerOptions,
      onFrame: (frame) => {
        this.recordFrame(frame);
        opts.browserManagerOptions?.onFrame?.(frame);
      },
      onStatusUpdated: (status) => {
        this.wsHub.broadcast({ type: "browser.runtime.updated", status });
        opts.browserManagerOptions?.onStatusUpdated?.(status);
      },
      onContextUpdated: (context) => {
        this.upsertContextSummary(context);
        opts.browserManagerOptions?.onContextUpdated?.(context);
      },
      onContextClosed: (info) => {
        this.handleContextClosed(info.contextId, info.engagementId, info.machineId);
        opts.browserManagerOptions?.onContextClosed?.(info);
      },
    });

    this.nodeHub?.setBrowserEventHandlers({
      onFrame: (machineId, frame) => {
        const reg = this.contexts.get(frame.contextId);
        if (!reg || reg.machineId !== machineId || reg.engagementId !== frame.engagementId) {
          return;
        }
        this.recordFrame({ ...frame, machineId });
      },
      onStatus: (machineId, status) => {
        const full: BrowserRuntimeStatus = { ...status, machineId };
        this.remoteStatuses.set(machineId, full);
        this.wsHub.broadcast({ type: "browser.runtime.updated", status: full });
      },
      onNodeDisconnected: (machineId) => {
        this.handleNodeDisconnected(machineId);
      },
    });
  }

  private recordFrame(frame: BrowserFramePayload): void {
    const existing = this.contexts.get(frame.contextId);
    if (existing && (existing.machineId !== frame.machineId || existing.engagementId !== frame.engagementId)) {
      return;
    }
    this.frames.set(frame.contextId, frame);
    if (existing) {
      const nextUrl = frame.url || existing.url;
      const nextTitle = frame.title || existing.title;
      const changed = !existing.hasFrame || existing.url !== nextUrl || existing.title !== nextTitle;
      const updated: BrowserContextSummary = {
        ...existing,
        hasFrame: true,
        url: nextUrl,
        title: nextTitle,
        lastActivityAt: frame.capturedAt,
      };
      this.contexts.set(frame.contextId, updated);
      if (changed) {
        this.wsHub.broadcast({ type: "browser.context.updated", context: updated });
      }
    }
  }

  /**
   * Normalize a context summary returned by a machine RPC. The node controls the
   * payload, so identity fields are pinned from the request (or the known
   * context being updated), `contextId` must pass a strict allowlist, and a
   * contextId already owned by another engagement/machine/session is rejected
   * instead of silently reassigning that context. Anything else fails closed.
   */
  private normalizeReturnedContext(
    raw: BrowserContextSummary | undefined,
    pinned: PinnedContextIdentity,
  ): BrowserContextSummary {
    if (!raw || typeof raw !== "object" || typeof raw.contextId !== "string" || !CONTEXT_ID_PATTERN.test(raw.contextId)) {
      throw new BrowserHttpError(502, "Browser node returned an invalid context id");
    }
    if (pinned.contextId !== undefined && raw.contextId !== pinned.contextId) {
      throw new BrowserHttpError(502, "Browser node answered for a different context than requested");
    }
    const existing = this.contexts.get(raw.contextId);
    if (
      existing &&
      (existing.engagementId !== pinned.engagementId ||
        existing.machineId !== pinned.machineId ||
        existing.kind !== pinned.kind ||
        (existing.sessionId ?? undefined) !== (pinned.sessionId ?? undefined))
    ) {
      throw new BrowserHttpError(502, "Browser node returned a context id owned by another engagement, machine or session");
    }
    if (pinned.sessionId) {
      const mapped = this.sessionContextIds.get(pinned.sessionId);
      if (mapped && mapped !== raw.contextId && this.contexts.has(mapped)) {
        throw new BrowserHttpError(502, "Browser node returned a second context for a session that already has one");
      }
    }
    const summary: BrowserContextSummary = {
      ...raw,
      contextId: raw.contextId,
      engagementId: pinned.engagementId,
      machineId: pinned.machineId,
      kind: pinned.kind,
      ...(pinned.label !== undefined ? { label: pinned.label } : {}),
      ...(pinned.profileName !== undefined ? { profileName: pinned.profileName } : {}),
    };
    if (pinned.sessionId) summary.sessionId = pinned.sessionId;
    else delete summary.sessionId;
    if (pinned.profileName === undefined) delete summary.profileName;
    return summary;
  }

  private upsertContextSummary(summary: BrowserContextSummary): void {
    // Last line of defence for locally-originated updates: never let a summary
    // reassign a contextId to a different engagement/machine/session.
    const existing = this.contexts.get(summary.contextId);
    if (
      existing &&
      (existing.engagementId !== summary.engagementId ||
        existing.machineId !== summary.machineId ||
        existing.kind !== summary.kind ||
        (existing.sessionId ?? undefined) !== (summary.sessionId ?? undefined))
    ) {
      return;
    }
    const cachedFrame = this.frames.has(summary.contextId);
    const merged: BrowserContextSummary = {
      ...summary,
      hasFrame: summary.hasFrame || cachedFrame,
    };
    this.contexts.set(merged.contextId, merged);
    if (merged.sessionId && merged.kind === "session") {
      this.sessionContextIds.set(merged.sessionId, merged.contextId);
    }
    this.wsHub.broadcast({ type: "browser.context.updated", context: merged });
  }

  private handleContextClosed(contextId: string, engagementId: string, machineId: string): void {
    const prev = this.contexts.get(contextId);
    this.contexts.delete(contextId);
    this.frames.delete(contextId);
    if (prev?.sessionId && this.sessionContextIds.get(prev.sessionId) === contextId) {
      this.sessionContextIds.delete(prev.sessionId);
    }
    this.wsHub.broadcast({
      type: "browser.context.closed",
      contextId,
      engagementId,
      machineId,
    });
  }

  private handleNodeDisconnected(machineId: string): void {
    this.remoteStatuses.delete(machineId);
    for (const ctx of [...this.contexts.values()]) {
      if (ctx.machineId === machineId) {
        this.handleContextClosed(ctx.contextId, ctx.engagementId, ctx.machineId);
      }
    }
  }

  private requireMachine(machineId: string): Machine {
    const m = this.stores.getMachine(machineId);
    if (!m) throw new BrowserHttpError(404, `Machine not found: ${machineId}`);
    if (m.kind === "ssh") {
      throw new BrowserHttpError(
        400,
        `Machine "${m.name}" uses agentless SSH transport; the browser harness is supported on the local machine and connected remote node daemons.`,
      );
    }
    return m;
  }

  private async dispatchMachineRpc<T>(
    machineId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const machine = this.requireMachine(machineId);
    if (machine.kind === "local" || machineId === "mch_local") {
      try {
        return (await this.localManager.handleRpc(method, params)) as T;
      } catch (err) {
        throw this.mapBrowserError(err);
      }
    }
    if (!this.nodeHub || !this.nodeHub.isConnected(machineId)) {
      throw new BrowserHttpError(503, `Remote node "${machine.name}" is offline`);
    }
    try {
      return await this.nodeHub.sendBrowserRpc<T>(machineId, method, params, method === "install" ? 120_000 : 25_000);
    } catch (err) {
      throw this.mapBrowserError(err);
    }
  }

  private mapBrowserError(err: unknown): BrowserHttpError {
    if (err instanceof BrowserHttpError) return err;
    if (err instanceof BrowserScopeError) return new BrowserHttpError(403, err.message);
    if (err instanceof BrowserNotInstalledError) return new BrowserHttpError(409, err.message);
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("BROWSER_NOT_INSTALLED") || msg.includes("No Chromium runtime found")) {
      return new BrowserHttpError(409, msg);
    }
    if (msg.includes("Blocked") || msg.includes("OUT OF SCOPE") || msg.includes("Disallowed URL scheme")) {
      return new BrowserHttpError(403, msg);
    }
    if (msg.includes("not found")) {
      return new BrowserHttpError(404, msg);
    }
    return new BrowserHttpError(400, msg);
  }

  private requireContextForEngagement(engagementId: string, contextId: string): BrowserContextSummary {
    const ctx = this.contexts.get(contextId);
    if (!ctx) throw new BrowserHttpError(404, `Browser context not found: ${contextId}`);
    if (ctx.engagementId !== engagementId) {
      throw new BrowserHttpError(403, "Forbidden: browser context belongs to another engagement");
    }
    return ctx;
  }

  async getStatus(machineId: string, opts: { viewer?: boolean | undefined } = {}): Promise<BrowserRuntimeStatus> {
    const machine = this.stores.getMachine(machineId);
    if (!machine) throw new BrowserHttpError(404, `Machine not found: ${machineId}`);

    let raw: BrowserRuntimeStatus;
    if (machine.kind === "local" || machine.id === "mch_local") {
      raw = this.localManager.getStatus();
    } else if (machine.kind === "remote_daemon") {
      if (this.nodeHub?.isConnected(machine.id)) {
        try {
          const remote = await this.nodeHub.sendBrowserRpc<BrowserRuntimeStatus>(machine.id, "status", {}, 10_000);
          raw = { ...remote, machineId: machine.id };
          this.remoteStatuses.set(machine.id, raw);
        } catch (err) {
          raw = this.remoteStatuses.get(machine.id) ?? {
            machineId: machine.id,
            state: "error",
            source: "none",
            canInstall: false,
            error: err instanceof Error ? err.message : String(err),
            warmProcessRunning: false,
            activeContextCount: this.listContextsForMachine(machine.id).length,
          };
        }
      } else {
        raw = {
          machineId: machine.id,
          state: "error",
          source: "none",
          canInstall: false,
          error: "Remote node daemon is offline",
          warmProcessRunning: false,
          activeContextCount: 0,
        };
      }
    } else {
      raw = {
        machineId: machine.id,
        state: "error",
        source: "none",
        canInstall: false,
        error: "Browser harness is unsupported on agentless SSH targets",
        warmProcessRunning: false,
        activeContextCount: 0,
      };
    }

    return opts.viewer ? stripViewerStatusFields(raw) : raw;
  }

  async getStatuses(opts: Loose<{ machineId?: string; viewer?: boolean }> = {}): Promise<BrowserRuntimeStatus[]> {
    if (opts.machineId) {
      return [await this.getStatus(opts.machineId, { viewer: opts.viewer })];
    }
    const machines = this.stores
      .listMachines()
      .filter((m) => m.kind === "local" || m.kind === "remote_daemon");
    const results = await Promise.all(
      machines.map((m) => this.getStatus(m.id, { viewer: opts.viewer })),
    );
    return results;
  }

  async installRuntime(machineId: string): Promise<BrowserRuntimeStatus> {
    const res = await this.dispatchMachineRpc<BrowserRuntimeStatus>(machineId, "install", {});
    const full: BrowserRuntimeStatus = { ...res, machineId };
    if (machineId !== "mch_local") {
      this.remoteStatuses.set(machineId, full);
    }
    this.wsHub.broadcast({ type: "browser.runtime.updated", status: full });
    return full;
  }

  private listContextsForMachine(machineId: string): BrowserContextSummary[] {
    return [...this.contexts.values()].filter((c) => c.machineId === machineId);
  }

  listContexts(engagementId: string): BrowserContextSummary[] {
    return [...this.contexts.values()]
      .filter((c) => c.engagementId === engagementId)
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  async openInteractiveContext(input: Loose<{
    engagementId: string;
    machineId?: string;
    url?: string;
    profileName?: string;
    label?: string;
  }>): Promise<BrowserContextSummary> {
    const eng = this.stores.getEngagement(input.engagementId);
    if (!eng) throw new BrowserHttpError(404, "Engagement not found");

    const machineId = input.machineId?.trim() || "mch_local";
    this.requireMachine(machineId);

    let storageState: BrowserStorageState | null = null;
    let profileName: string | undefined;
    if (input.profileName?.trim()) {
      try {
        profileName = validateProfileName(input.profileName.trim());
      } catch (err) {
        throw new BrowserHttpError(400, err instanceof Error ? err.message : String(err));
      }
      storageState = this.profiles.load(eng.id, profileName);
      if (!storageState) {
        throw new BrowserHttpError(404, `Browser profile not found: ${profileName}`);
      }
    }

    const label = input.label?.trim() || (profileName ? `Interactive (${profileName})` : "Interactive Browser");
    const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(machineId, "openContext", {
      engagementId: eng.id,
      scope: eng.scope,
      kind: "interactive",
      label,
      profileName,
      storageState,
      initialUrl: input.url?.trim() || undefined,
    });

    const summary = this.normalizeReturnedContext(res.context, {
      engagementId: eng.id,
      machineId,
      kind: "interactive",
      label,
      profileName,
    });
    this.upsertContextSummary(summary);
    return summary;
  }

  async closeContext(engagementId: string, contextId: string): Promise<void> {
    const ctx = this.requireContextForEngagement(engagementId, contextId);
    try {
      await this.dispatchMachineRpc(ctx.machineId, "closeContext", { contextId: ctx.contextId });
    } finally {
      this.handleContextClosed(ctx.contextId, ctx.engagementId, ctx.machineId);
    }
  }

  async getLiveFrame(
    engagementId: string,
    contextId: string,
    opts: { touchStream?: boolean } = {},
  ): Promise<{ context: BrowserContextSummary; frame: BrowserFramePayload | null }> {
    const ctx = this.requireContextForEngagement(engagementId, contextId);
    if (opts.touchStream !== false) {
      await this.dispatchMachineRpc(ctx.machineId, "touchStream", { contextId: ctx.contextId }).catch(() => {});
    }
    const latestCtx = this.contexts.get(contextId) ?? ctx;
    const frame = this.frames.get(contextId) ?? null;
    return { context: latestCtx, frame };
  }

  async dispatchInput(
    engagementId: string,
    contextId: string,
    event: BrowserInputEvent,
  ): Promise<BrowserContextSummary> {
    if (!event || typeof event !== "object" || !VALID_INPUT_TYPES.has(event.type)) {
      throw new BrowserHttpError(400, "Invalid browser input event");
    }
    const ctx = this.requireContextForEngagement(engagementId, contextId);
    const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(ctx.machineId, "input", {
      contextId: ctx.contextId,
      event,
    });
    const updated = this.normalizeReturnedContext(res.context, {
      engagementId: ctx.engagementId,
      machineId: ctx.machineId,
      kind: ctx.kind,
      sessionId: ctx.sessionId,
      contextId: ctx.contextId,
      label: ctx.label,
      profileName: ctx.profileName,
    });
    this.upsertContextSummary(updated);
    return updated;
  }

  listProfiles(engagementId: string): BrowserProfileMeta[] {
    if (!this.stores.getEngagement(engagementId)) {
      throw new BrowserHttpError(404, "Engagement not found");
    }
    return this.profiles.list(engagementId);
  }

  async saveProfileFromContext(
    engagementId: string,
    contextId: string,
    name: string,
  ): Promise<BrowserProfileMeta> {
    const ctx = this.requireContextForEngagement(engagementId, contextId);
    let safeName: string;
    try {
      safeName = validateProfileName(name);
    } catch (err) {
      throw new BrowserHttpError(400, err instanceof Error ? err.message : String(err));
    }
    const res = await this.dispatchMachineRpc<{ state: BrowserStorageState }>(ctx.machineId, "exportStorageState", {
      contextId: ctx.contextId,
    });
    const meta = this.profiles.save(engagementId, safeName, res.state);
    const updated: BrowserContextSummary = { ...ctx, profileName: safeName, lastActivityAt: new Date().toISOString() };
    this.upsertContextSummary(updated);
    return meta;
  }

  async loadProfileIntoContext(
    engagementId: string,
    contextId: string,
    name: string,
  ): Promise<BrowserContextSummary> {
    const ctx = this.requireContextForEngagement(engagementId, contextId);
    let safeName: string;
    try {
      safeName = validateProfileName(name);
    } catch (err) {
      throw new BrowserHttpError(400, err instanceof Error ? err.message : String(err));
    }
    const state = this.profiles.load(engagementId, safeName);
    if (!state) {
      throw new BrowserHttpError(404, `Browser profile not found: ${safeName}`);
    }
    const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(ctx.machineId, "applyStorageState", {
      contextId: ctx.contextId,
      state,
      profileName: safeName,
    });
    const updated = this.normalizeReturnedContext(res.context, {
      engagementId: ctx.engagementId,
      machineId: ctx.machineId,
      kind: ctx.kind,
      sessionId: ctx.sessionId,
      contextId: ctx.contextId,
      label: ctx.label,
      profileName: safeName,
    });
    this.upsertContextSummary(updated);
    return updated;
  }

  deleteProfile(engagementId: string, name: string): boolean {
    if (!this.stores.getEngagement(engagementId)) {
      throw new BrowserHttpError(404, "Engagement not found");
    }
    try {
      const safeName = validateProfileName(name);
      return this.profiles.delete(engagementId, safeName);
    } catch (err) {
      throw new BrowserHttpError(400, err instanceof Error ? err.message : String(err));
    }
  }

  async captureScreenshotEvidence(input: Loose<{
    engagementId: string;
    contextId: string;
    title?: string;
    findingId?: string;
    format?: "jpeg" | "png";
    source: "manual" | "agent";
    createdBySessionId?: string;
  }>): Promise<EvidenceSummary> {
    const ctx = this.requireContextForEngagement(input.engagementId, input.contextId);
    const checkFinding = () => {
      if (!input.findingId) return;
      const finding = this.stores.getFinding(input.findingId, input.engagementId);
      if (!finding) {
        throw new BrowserHttpError(404, `Finding not found in engagement: ${input.findingId}`);
      }
      if (input.source === "agent" && input.createdBySessionId) {
        const error = sessionFindingWriteError(this.stores, input.engagementId, input.createdBySessionId, finding);
        if (error) throw new BrowserHttpError(403, error);
      }
    };
    checkFinding();

    const format = input.format === "png" ? "png" : "jpeg";
    const shot = await this.dispatchMachineRpc<{
      mimeType: "image/jpeg" | "image/png";
      base64: string;
      width: number;
      height: number;
      url: string;
      title: string;
    }>(ctx.machineId, "screenshot", {
      contextId: ctx.contextId,
      format,
      quality: format === "jpeg" ? 80 : undefined,
    });

    checkFinding();
    const bytes = Buffer.from(shot.base64, "base64");
    const ext = format === "png" ? "png" : "jpg";
    // Server-generated filename only: no node-supplied id reaches the path.
    const filename = `browser-${Date.now()}-${randomUUID()}.${ext}`;
    const evidenceDir = resolve(join(this.config.dataDir, "evidence", input.engagementId));
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(evidenceDir, 0o700);
    } catch {
      // ignore
    }
    const fullPath = resolve(join(evidenceDir, filename));
    if (!fullPath.startsWith(evidenceDir + sep)) {
      throw new BrowserHttpError(500, "Screenshot path escapes the evidence directory");
    }
    writeFileSync(fullPath, bytes, { mode: 0o600 });
    try {
      chmodSync(fullPath, 0o600);
    } catch {
      // ignore
    }

    const relPath = `evidence/${input.engagementId}/${filename}`;
    const evidenceTitle =
      input.title?.trim() ||
      `Browser screenshot: ${shot.title || shot.url || ctx.label}`.slice(0, 180);

    const evidence = this.stores.addEvidence(input.engagementId, {
      findingId: input.findingId,
      kind: "screenshot",
      title: evidenceTitle,
      filename,
      filePath: relPath,
      rawRequest: `BROWSER_URL ${shot.url || ctx.url}`,
      rawResponse: JSON.stringify({
        mimeType: shot.mimeType,
        width: shot.width,
        height: shot.height,
        url: shot.url || ctx.url,
        title: shot.title || ctx.title,
        bytes: bytes.byteLength,
        contextId: ctx.contextId,
      }),
      source: input.source,
      createdBySessionId: input.createdBySessionId,
      machineId: ctx.machineId,
    });

    this.wsHub.broadcast({ type: "evidence.created", evidence });
    if (input.findingId) {
      const updatedFinding = this.stores.getFinding(input.findingId, input.engagementId);
      if (updatedFinding) {
        this.wsHub.broadcast({ type: "finding.upserted", finding: updatedFinding });
      }
    }
    return evidence;
  }

  private getOrCreateInstallApproval(
    sessionCtx: SessionTokenContext,
    status: BrowserRuntimeStatus,
  ): ApprovalRequest {
    const existing = this.stores
      .listApprovals("pending")
      .find(
        (a) =>
          a.engagementId === sessionCtx.engagementId &&
          a.machineId === sessionCtx.machineId &&
          a.kind === "browser_install",
      );
    if (existing) return existing;

    const machineName = this.stores.getMachine(sessionCtx.machineId)?.name ?? sessionCtx.machineId;
    const approval = this.stores.createApproval({
      engagementId: sessionCtx.engagementId,
      sessionId: sessionCtx.sessionId,
      machineId: sessionCtx.machineId,
      kind: "browser_install",
      title: `Install headless browser runtime on ${machineName}`,
      message: [
        `Agent session ${sessionCtx.sessionId} requested browser automation on "${machineName}", where no local Chrome/Chromium runtime was found.`,
        "Approve to download and install official Chrome for Testing (chrome-headless-shell, ~90 MB) on demand, or deny to keep the runtime uninstalled.",
      ].join("\n\n"),
      details: {
        machineId: sessionCtx.machineId,
        machineName,
        canInstall: status.canInstall,
      },
    });

    const ses = this.stores.getSession(sessionCtx.sessionId);
    if (ses && ses.status !== "stopped" && ses.status !== "settled" && ses.status !== "archived") {
      const blocked = this.stores.updateSessionState(sessionCtx.sessionId, {
        status: "blocked",
        errorCategory: "approval_blocked",
        statusDetail: approval.title,
      });
      if (blocked) {
        this.wsHub.broadcast({ type: "session.updated", session: blocked });
      }
    }
    this.wsHub.broadcast({ type: "approval.created", approval });
    return approval;
  }

  private async ensureSessionContext(
    sessionCtx: SessionTokenContext,
    engScope: Scope,
    opts: { profileName?: string; initialUrl?: string } = {},
  ): Promise<
    | { ok: true; context: BrowserContextSummary }
    | { ok: false; runtimeRequired: true; approval: ApprovalRequest; status: BrowserRuntimeStatus; message: string }
  > {
    const existingId = this.sessionContextIds.get(sessionCtx.sessionId);
    if (existingId && this.contexts.has(existingId)) {
      const ctx = this.contexts.get(existingId)!;
      if (
        ctx.engagementId !== sessionCtx.engagementId ||
        ctx.machineId !== sessionCtx.machineId ||
        ctx.kind !== "session" ||
        ctx.sessionId !== sessionCtx.sessionId
      ) {
        this.sessionContextIds.delete(sessionCtx.sessionId);
        throw new BrowserHttpError(502, "Stored browser context identity does not match this session");
      }
      return { ok: true, context: ctx };
    }

    const status = await this.getStatus(sessionCtx.machineId);
    if (status.state === "not_installed") {
      const approval = this.getOrCreateInstallApproval(sessionCtx, status);
      return {
        ok: false,
        runtimeRequired: true,
        approval,
        status,
        message: `Chromium runtime is not installed on ${sessionCtx.machineId}. Created approval gate ${approval.id}; wait for operator approval to install.`,
      };
    }
    if (status.state !== "available") {
      throw new BrowserHttpError(
        409,
        status.error || `Browser runtime is currently ${status.state} on ${sessionCtx.machineId}`,
      );
    }

    let storageState: BrowserStorageState | null = null;
    let profileName: string | undefined;
    if (opts.profileName?.trim()) {
      try {
        profileName = validateProfileName(opts.profileName.trim());
      } catch (err) {
        throw new BrowserHttpError(400, err instanceof Error ? err.message : String(err));
      }
      storageState = this.profiles.load(sessionCtx.engagementId, profileName);
      if (!storageState) {
        throw new BrowserHttpError(404, `Browser profile not found: ${profileName}`);
      }
    }

    const ses = this.stores.getSession(sessionCtx.sessionId);
    const label = ses ? `${ses.title} (${ses.role})` : `Session ${sessionCtx.sessionId}`;

    try {
      const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(
        sessionCtx.machineId,
        "openContext",
        {
          engagementId: sessionCtx.engagementId,
          scope: engScope,
          kind: "session",
          sessionId: sessionCtx.sessionId,
          label,
          profileName,
          storageState,
          initialUrl: opts.initialUrl,
        },
      );
      const summary = this.normalizeReturnedContext(res.context, {
        engagementId: sessionCtx.engagementId,
        machineId: sessionCtx.machineId,
        kind: "session",
        sessionId: sessionCtx.sessionId,
        label,
        profileName,
      });
      this.upsertContextSummary(summary);
      return { ok: true, context: summary };
    } catch (err) {
      if (err instanceof BrowserHttpError && err.statusCode === 409) {
        const latestStatus = await this.getStatus(sessionCtx.machineId);
        if (latestStatus.state === "not_installed") {
          const approval = this.getOrCreateInstallApproval(sessionCtx, latestStatus);
          return {
            ok: false,
            runtimeRequired: true,
            approval,
            status: latestStatus,
            message: `Chromium runtime is not installed on ${sessionCtx.machineId}. Created approval gate ${approval.id}.`,
          };
        }
      }
      throw err;
    }
  }

  /**
   * Execute a session-scoped agent browser action (`POST /api/agent/browser/action`).
   * Enforces engagement scope (no loopback exemption), lazy `browser_install` approval,
   * and tamper-evident screenshot evidence capture.
   */
  async handleAgentAction(
    sessionCtx: SessionTokenContext,
    body: {
      action?: string;
      url?: string;
      selector?: string;
      x?: number;
      y?: number;
      text?: string;
      clear?: boolean;
      submit?: boolean;
      profileName?: string;
      title?: string;
      findingId?: string;
      format?: "jpeg" | "png";
    },
  ): Promise<Record<string, unknown>> {
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!action) throw new BrowserHttpError(400, "action is required");

    const eng = this.stores.getEngagement(sessionCtx.engagementId);
    if (!eng) throw new BrowserHttpError(404, "Engagement not found");

    if (action === "status") {
      const status = await this.getStatus(sessionCtx.machineId);
      const existingId = this.sessionContextIds.get(sessionCtx.sessionId);
      const context = existingId ? this.contexts.get(existingId) ?? null : null;
      return { ok: true, status, context };
    }

    if (action === "profiles") {
      return { ok: true, profiles: this.listProfiles(eng.id) };
    }

    if (action === "close") {
      const existingId = this.sessionContextIds.get(sessionCtx.sessionId);
      if (!existingId) return { ok: true, closed: false };
      await this.closeContext(eng.id, existingId);
      return { ok: true, closed: true };
    }

    if (action === "navigate") {
      if (!body.url?.trim()) throw new BrowserHttpError(400, "url is required for navigate");
      const targetUrl = body.url.trim();
      const scopeCheck = await evaluateBrowserRequestScopeAsync(eng.scope, targetUrl, "Document");
      if (!scopeCheck.allowed) {
        throw new BrowserHttpError(403, scopeCheck.reason || `Blocked navigation to "${targetUrl}"`);
      }

      const ensured = await this.ensureSessionContext(sessionCtx, eng.scope);
      if (!ensured.ok) return ensured;

      const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(
        sessionCtx.machineId,
        "navigate",
        { contextId: ensured.context.contextId, url: targetUrl },
      );
      const context = this.normalizeReturnedContext(res.context, {
        engagementId: ensured.context.engagementId,
        machineId: ensured.context.machineId,
        kind: ensured.context.kind,
        sessionId: ensured.context.sessionId,
        contextId: ensured.context.contextId,
        label: ensured.context.label,
        profileName: ensured.context.profileName,
      });
      this.upsertContextSummary(context);
      const snapshot = await this.dispatchMachineRpc<{ snapshot: BrowserSnapshotResult }>(
        sessionCtx.machineId,
        "snapshot",
        { contextId: context.contextId },
      );
      return { ok: true, context, snapshot: snapshot.snapshot };
    }

    if (action === "use_profile") {
      if (!body.profileName?.trim()) throw new BrowserHttpError(400, "profileName is required for use_profile");
      let safeName: string;
      try {
        safeName = validateProfileName(body.profileName.trim());
      } catch (err) {
        throw new BrowserHttpError(400, err instanceof Error ? err.message : String(err));
      }
      const state = this.profiles.load(eng.id, safeName);
      if (!state) throw new BrowserHttpError(404, `Browser profile not found: ${safeName}`);

      const existingId = this.sessionContextIds.get(sessionCtx.sessionId);
      if (!existingId || !this.contexts.has(existingId)) {
        const ensured = await this.ensureSessionContext(sessionCtx, eng.scope, { profileName: safeName });
        if (!ensured.ok) return ensured;
        return { ok: true, context: ensured.context, profileName: safeName };
      }
      const context = await this.loadProfileIntoContext(eng.id, existingId, safeName);
      return { ok: true, context, profileName: safeName };
    }

    const ensured = await this.ensureSessionContext(sessionCtx, eng.scope);
    if (!ensured.ok) return ensured;
    const contextId = ensured.context.contextId;

    if (action === "snapshot") {
      const res = await this.dispatchMachineRpc<{ snapshot: BrowserSnapshotResult }>(
        sessionCtx.machineId,
        "snapshot",
        { contextId },
      );
      return { ok: true, context: this.contexts.get(contextId) ?? ensured.context, snapshot: res.snapshot };
    }

    if (action === "click") {
      const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(
        sessionCtx.machineId,
        "click",
        { contextId, selector: body.selector, x: body.x, y: body.y },
      );
      const context = this.normalizeReturnedContext(res.context, {
        engagementId: ensured.context.engagementId,
        machineId: ensured.context.machineId,
        kind: ensured.context.kind,
        sessionId: ensured.context.sessionId,
        contextId: ensured.context.contextId,
        label: ensured.context.label,
        profileName: ensured.context.profileName,
      });
      this.upsertContextSummary(context);
      const snap = await this.dispatchMachineRpc<{ snapshot: BrowserSnapshotResult }>(
        sessionCtx.machineId,
        "snapshot",
        { contextId },
      );
      return { ok: true, context, snapshot: snap.snapshot };
    }

    if (action === "type") {
      if (typeof body.text !== "string") throw new BrowserHttpError(400, "text is required for type");
      const res = await this.dispatchMachineRpc<{ context: BrowserContextSummary }>(
        sessionCtx.machineId,
        "type",
        {
          contextId,
          text: body.text,
          selector: body.selector,
          clear: Boolean(body.clear),
          submit: Boolean(body.submit),
        },
      );
      const context = this.normalizeReturnedContext(res.context, {
        engagementId: ensured.context.engagementId,
        machineId: ensured.context.machineId,
        kind: ensured.context.kind,
        sessionId: ensured.context.sessionId,
        contextId: ensured.context.contextId,
        label: ensured.context.label,
        profileName: ensured.context.profileName,
      });
      this.upsertContextSummary(context);
      const snap = await this.dispatchMachineRpc<{ snapshot: BrowserSnapshotResult }>(
        sessionCtx.machineId,
        "snapshot",
        { contextId },
      );
      return { ok: true, context, snapshot: snap.snapshot };
    }

    if (action === "screenshot") {
      const evidence = await this.captureScreenshotEvidence({
        engagementId: eng.id,
        contextId,
        title: body.title,
        findingId: body.findingId,
        format: body.format,
        source: "agent",
        createdBySessionId: sessionCtx.sessionId,
      });
      return { ok: true, evidence, context: this.contexts.get(contextId) ?? ensured.context };
    }

    if (action === "save_profile") {
      if (!body.profileName?.trim()) throw new BrowserHttpError(400, "profileName is required for save_profile");
      const profile = await this.saveProfileFromContext(eng.id, contextId, body.profileName.trim());
      return { ok: true, profile, context: this.contexts.get(contextId) ?? ensured.context };
    }

    throw new BrowserHttpError(400, `Unsupported browser action: ${action}`);
  }

  async updateEngagementScope(engagementId: string, scope: Scope): Promise<void> {
    this.localManager.updateEngagementScope(engagementId, scope);
    if (!this.nodeHub) return;
    const remoteMachines = new Set(
      [...this.contexts.values()]
        .filter((c) => c.engagementId === engagementId && c.machineId !== "mch_local")
        .map((c) => c.machineId),
    );
    await Promise.all(
      [...remoteMachines].map((machineId) =>
        this.nodeHub!.sendBrowserRpc(machineId, "updateScope", { engagementId, scope }).catch(() => {}),
      ),
    );
  }

  async closeSessionContext(sessionId: string): Promise<void> {
    const contextId = this.sessionContextIds.get(sessionId);
    if (!contextId) return;
    const ctx = this.contexts.get(contextId);
    if (!ctx) {
      this.sessionContextIds.delete(sessionId);
      return;
    }
    await this.closeContext(ctx.engagementId, contextId).catch(() => {});
  }

  async cleanupEngagement(engagementId: string): Promise<void> {
    const matching = [...this.contexts.values()].filter((c) => c.engagementId === engagementId);
    for (const ctx of matching) {
      await this.closeContext(engagementId, ctx.contextId).catch(() => {});
    }
    this.profiles.deleteAllForEngagement(engagementId);
  }

  async shutdown(): Promise<void> {
    await this.localManager.shutdown();
    this.contexts.clear();
    this.frames.clear();
    this.sessionContextIds.clear();
  }
}
