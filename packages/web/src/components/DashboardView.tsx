import { lazy, memo, Suspense, useMemo } from "react";
import type {
  AgentSession,
  ApprovalRequest,
  Engagement,
  EngagementSnapshot,
  Machine,
} from "@riftor/contracts";
import { isOrchestratorRole } from "@riftor/contracts";
import {
  AlertOctagon,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  buildAttentionQueue,
  formatMachineStatusLabel,
  formatSessionStatusLabel,
  getFindingReviewState,
  getMachineAffectedSessions,
  type AttentionItem,
  type NavIntent,
} from "../lib/attentionQueue.ts";
import { currentPlan } from "../lib/goals.ts";
import type { LiveDeltaStore } from "../lib/liveDeltas.ts";
import { Elapsed } from "./Elapsed.tsx";

const OrchestrationMap = lazy(() =>
  import("./OrchestrationMap.tsx").then((m) => ({ default: m.OrchestrationMap })),
);

interface Props {
  engagement: Engagement;
  snapshot: EngagementSnapshot | null;
  machines: Machine[];
  sessions: AgentSession[];
  liveDeltas: LiveDeltaStore;
  approvals: ApprovalRequest[];
  /** null while the evidence-chain check is pending or could not be loaded. */
  chainValid: boolean | null;
  brokenAtId?: string | null;
  snapshotLoading?: boolean;
  snapshotError?: string | null;
  onRetrySnapshot?: () => void;
  readOnly?: boolean;
  onNavigateTab: (intent: NavIntent) => void;
  onOpenSession: (sessionId: string) => void;
  onSessionCreated: (s: AgentSession) => void;
  onSessionUpdated: (s: AgentSession) => void;
  onManageEngagement: () => void;
  onOpenApprovals: (approvalId?: string) => void;
}

function attentionBadgeStyle(severity: AttentionItem["severity"]): string {
  if (severity === "critical") return "border-danger/35 bg-danger-surface text-danger";
  if (severity === "warning") return "border-warn/35 bg-warn-surface text-warn";
  return "border-info/35 bg-info-surface text-info";
}

function attentionRowBorder(severity: AttentionItem["severity"]): string {
  if (severity === "critical") return "border-danger/30 bg-danger-surface/35";
  if (severity === "warning") return "border-warn/30 bg-warn-surface/35";
  return "border-border-soft bg-canvas";
}

/** Stand-in while the snapshot loads. A fresh array each render would defeat memoization. */
const NONE: never[] = [];

export const DashboardView = memo(function DashboardView({
  engagement,
  snapshot,
  machines,
  sessions,
  liveDeltas,
  approvals,
  chainValid,
  brokenAtId,
  snapshotLoading = false,
  snapshotError = null,
  onRetrySnapshot,
  readOnly,
  onNavigateTab,
  onOpenSession,
  onSessionCreated,
  onSessionUpdated,
  onManageEngagement,
  onOpenApprovals,
}: Props) {
  const assets = snapshot?.assets ?? NONE;
  const findings = snapshot?.findings ?? NONE;
  const methodology = snapshot?.methodology ?? NONE;
  const exploration = snapshot?.exploration ?? NONE;

  const snapshotPending = !snapshot && snapshotLoading;
  const snapshotFailed = !snapshot && !snapshotLoading && Boolean(snapshotError);
  const chainLabel =
    chainValid === null ? "Checking" : chainValid ? "Verified" : "Integrity alert";

  const engSessions = sessions.filter((s) => s.engagementId === engagement.id);
  const workingSessions = engSessions.filter((s) => s.status === "working" || s.status === "starting");
  const attentionSessions = engSessions.filter((s) => s.status === "blocked" || s.status === "error");
  const settledSessions = engSessions.filter((s) => s.status === "settled");
  const orchestratorCount = engSessions.filter((s) => isOrchestratorRole(s.role)).length;
  const onlineMachines = machines.filter((m) => m.status === "online");
  const pendingApprovals = approvals.filter((a) => a.status === "pending" && a.engagementId === engagement.id);

  const liveApps = assets.filter((a) => a.kind === "app" || a.kind === "service").length;
  const testedAssets = assets.filter((a) => a.coverageStatus === "tested").length;
  const untestedAssets = assets.filter((a) => a.coverageStatus === "untested").length;
  const assetPct = assets.length > 0 ? Math.round((testedAssets / assets.length) * 100) : 0;

  const methodDone = methodology.filter((m) => m.checked).length;
  const remainingMethod = Math.max(0, methodology.length - methodDone);
  const methodPct = methodology.length > 0 ? Math.round((methodDone / methodology.length) * 100) : 0;

  const needsReviewCount = findings.filter((f) => getFindingReviewState(f) === "needs_review").length;
  const highCrit = findings.filter((f) => f.severity === "critical" || f.severity === "high").length;
  const medCount = findings.filter((f) => f.severity === "medium").length;
  const lowCount = findings.filter((f) => f.severity === "low" || f.severity === "info").length;

  const { goal, active: goalIsActive, intents } = currentPlan(exploration);

  const attentionItems = useMemo(
    () =>
      buildAttentionQueue({
        engagementId: engagement.id,
        approvals,
        sessions,
        machines,
        findings,
        chainValid,
        brokenAtId,
        readOnly,
        budgetUsd: engagement.budgetUsd,
      }),
    [engagement.id, engagement.budgetUsd, approvals, sessions, machines, findings, chainValid, brokenAtId, readOnly],
  );

  function handleAttentionAction(item: AttentionItem) {
    if (item.target.kind === "approval") {
      onOpenApprovals(item.target.approvalId);
      return;
    }
    onNavigateTab(item.target.intent);
  }

  return (
    <div className="mx-auto w-full max-w-6xl min-w-0 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-bold tracking-tight text-ink">{engagement.name}</h1>
            <span className="rounded-full bg-accent-surface px-2.5 py-0.5 text-[11px] font-semibold uppercase text-accent-ink">
              {engagement.scope.mode} scope
            </span>
            <span className="rounded-full bg-surface-hover px-2.5 py-0.5 text-[11px] font-medium text-ink-2">
              {engagement.noiseProfile} noise
            </span>
            {engagement.status !== "active" && (
              <span className="rounded-full bg-warn-surface px-2.5 py-0.5 text-[11px] font-semibold uppercase text-warn">
                {engagement.status}
              </span>
            )}
            {readOnly && (
              <span className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-[11px] font-semibold text-ink-2">
                Viewer · read-only
              </span>
            )}
          </div>
          <p className="mt-1 font-mono text-xs text-ink-muted">
            Target: {engagement.scope.target} · {onlineMachines.length} of {machines.length} nodes online
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!readOnly && (
            <button
              type="button"
              onClick={onManageEngagement}
              className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink shadow-xs hover:bg-surface-hover"
            >
              Edit / Manage
            </button>
          )}
          <button
            type="button"
            onClick={() => onNavigateTab({ tab: "ops" })}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg shadow-xs hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            {readOnly ? "Open Ops Console" : "Launch Agent / Scan"}
          </button>
        </div>
      </div>

      {snapshotError && snapshot && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger-surface px-4 py-2.5 text-xs text-danger"
        >
          <span className="min-w-0 break-words">Could not refresh engagement data: {snapshotError}</span>
          {onRetrySnapshot && (
            <button
              type="button"
              onClick={onRetrySnapshot}
              className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {/* Attention Queue (first on both desktop and mobile) */}
      {snapshotPending ? (
        <section
          aria-label="Attention Queue"
          aria-busy="true"
          className="flex items-center gap-2 rounded-xl border border-border bg-surface px-4 py-2.5 text-xs text-ink-muted shadow-xs"
        >
          <Clock className="h-4 w-4 shrink-0 animate-pulse" />
          Loading engagement state…
        </section>
      ) : snapshotFailed ? (
        <section
          aria-label="Attention Queue"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger-surface px-4 py-2.5 text-xs text-danger shadow-xs"
        >
          <span className="min-w-0 break-words">Could not load engagement data: {snapshotError}</span>
          {onRetrySnapshot && (
            <button
              type="button"
              onClick={onRetrySnapshot}
              className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
            >
              Retry
            </button>
          )}
        </section>
      ) : attentionItems.length === 0 ? (
        <section
          aria-label="Attention Queue"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-4 py-2.5 text-xs shadow-xs"
        >
          <div className="flex items-center gap-2 text-ink-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-accent" />
            <span>
              <strong className="font-semibold text-ink">
                {chainValid === null ? "No pending actions detected yet" : "All clear"}
              </strong>{" "}
              {chainValid === null
                ? "— still checking the stored evidence chain for integrity alerts."
                : "— no pending approvals, blocked sessions, offline-node impacts, or integrity alerts."}
            </span>
          </div>
          <span
            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
              chainValid === null
                ? "border-border bg-canvas text-ink-muted"
                : "border-accent/25 bg-accent-surface text-accent-ink"
            }`}
          >
            {chainValid === null ? "Stored SHA-256 chain: checking…" : "Stored SHA-256 chain verified"}
          </span>
        </section>
      ) : (
        <section
          aria-label="Attention Queue"
          className="min-w-0 rounded-xl border border-warn/35 bg-surface p-4 shadow-xs space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-warn" />
              <h2 className="text-xs font-bold uppercase tracking-wider text-ink">
                Attention Queue ({attentionItems.length})
              </h2>
            </div>
            <span className="text-[11px] text-ink-muted">
              Prioritized operator actions across sessions, approvals, fleet, and findings
            </span>
          </div>

          <div className="space-y-2">
            {attentionItems.map((item) => (
              <div
                key={item.id}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5 ${attentionRowBorder(
                  item.severity,
                )}`}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${attentionBadgeStyle(
                        item.severity,
                      )}`}
                    >
                      {item.severity === "critical" ? (
                        <AlertOctagon className="h-3 w-3" />
                      ) : (
                        <AlertTriangle className="h-3 w-3" />
                      )}
                      {item.badgeLabel}
                    </span>
                    <span className="truncate text-xs font-semibold text-ink">{item.title}</span>
                    <Elapsed
                      since={item.timestamp}
                      className="inline-flex items-center gap-1 font-mono text-[10.5px] text-ink-muted"
                    />
                  </div>
                  <p className="break-words text-[11.5px] text-ink-2">{item.reason}</p>
                </div>

                <button
                  type="button"
                  onClick={() => handleAttentionAction(item)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink shadow-xs hover:bg-surface-hover"
                >
                  {item.actionLabel}
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Actionable Overview Cards */}
      {snapshotFailed ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger-surface px-4 py-3 text-xs text-danger"
        >
          <span className="min-w-0 break-words">
            Summary counts are unavailable because engagement data failed to load: {snapshotError}
          </span>
          {onRetrySnapshot && (
            <button
              type="button"
              onClick={onRetrySnapshot}
              className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
            >
              Retry
            </button>
          )}
        </div>
      ) : (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-busy={snapshotPending}>
        <button
          type="button"
          onClick={() =>
            onNavigateTab({
              tab: "scope",
              assetFilter: untestedAssets > 0 ? "untested" : "all",
            })
          }
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Attack Surface</span>
            <ArrowUpRight className="h-3.5 w-3.5" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-ink">{snapshotPending ? "…" : assets.length}</div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {snapshotPending
              ? "Loading engagement state…"
              : `${testedAssets}/${assets.length} tested · ${untestedAssets} untested · ${liveApps} apps`}
          </div>
        </button>

        <button
          type="button"
          onClick={() =>
            onNavigateTab({
              tab: "ops",
              filter:
                attentionSessions.length > 0
                  ? "attention"
                  : workingSessions.length > 0
                    ? "working"
                    : "all",
            })
          }
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Agent Sessions</span>
            <Terminal className="h-3.5 w-3.5" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-ink">{engSessions.length}</div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {workingSessions.length} working · {attentionSessions.length} blocked/err · {settledSessions.length} settled ·{" "}
            {orchestratorCount} orch
          </div>
        </button>

        <button
          type="button"
          onClick={() =>
            onNavigateTab({
              tab: "findings",
              filter:
                needsReviewCount > 0
                  ? { reviewState: "needs_review" }
                  : highCrit > 0
                    ? { severity: "high" }
                    : undefined,
            })
          }
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Findings</span>
            <ShieldAlert className="h-3.5 w-3.5" />
          </div>
          <div className={`mt-2 font-mono text-2xl font-bold ${findings.length > 0 ? "text-danger" : "text-ink"}`}>
            {snapshotPending ? "…" : findings.length}
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {snapshotPending
              ? "Loading engagement state…"
              : `${needsReviewCount > 0 ? `${needsReviewCount} needs review · ` : ""}${highCrit} High/Crit · ${medCount} Med · ${lowCount} Low`}
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            if (pendingApprovals.length === 0 && chainValid === false) {
              onNavigateTab({ tab: "findings" });
            } else {
              onOpenApprovals();
            }
          }}
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Approvals & Integrity</span>
            <ShieldCheck className="h-3.5 w-3.5" />
          </div>
          <div
            className={`mt-2 font-mono text-2xl font-bold ${
              chainValid === false
                ? "text-danger"
                : pendingApprovals.length > 0
                  ? "text-warn"
                  : chainValid === null
                    ? "text-ink-muted"
                    : "text-accent"
            }`}
          >
            {snapshotPending ? "…" : pendingApprovals.length}
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            pending · Stored chain: {snapshotPending ? "Loading…" : chainLabel}
          </div>
        </button>
      </div>
      )}

      {/* Animated Agent Command Structure Showcase */}
      <Suspense
        fallback={
          <div className="flex h-36 items-center justify-center rounded-xl border border-border bg-surface text-xs text-ink-muted">
            Loading orchestration map…
          </div>
        }
      >
        <OrchestrationMap
          engagement={engagement}
          machines={machines}
          sessions={sessions}
          orchestrationEvents={snapshot?.orchestrationEvents ?? NONE}
          liveDeltas={liveDeltas}
          readOnly={readOnly}
          onOpenSession={onOpenSession}
          onSessionCreated={onSessionCreated}
          onSessionUpdated={onSessionUpdated}
        />
      </Suspense>

      {/* Node Fleet + Progress */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-12">
        <div className="min-w-0 rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-7">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-ink">Execution Fleet</h2>
              <p className="text-[11px] text-ink-muted">
                Execution-verified tools visible to all agents via <code>riftor_machines</code>
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab({ tab: "machines" })}
              className="text-xs font-semibold text-accent hover:underline"
            >
              Manage Fleet →
            </button>
          </div>

          {machines.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-ink-muted">
              No execution nodes registered yet. Add a local or remote Kali node in Node Fleet.
            </div>
          ) : (
            <div className="space-y-2">
              {machines.map((m) => {
                const affected = getMachineAffectedSessions(m.id, engSessions);
                const broken = m.capabilities.brokenTools ?? [];
                const showAffectedList =
                  affected.attention.length > 0 || (m.status !== "online" && affected.live.length > 0);
                const statusBadgeStyle =
                  m.status === "online"
                    ? "bg-accent-surface text-accent-ink border-accent/25"
                    : m.status === "offline"
                      ? "bg-danger-surface text-danger border-danger/30"
                      : m.status === "degraded"
                        ? "bg-warn-surface text-warn border-warn/30"
                        : "bg-surface text-ink-muted border-border-soft";

                return (
                  <div
                    key={m.id}
                    className="space-y-2 rounded-lg border border-border-soft bg-canvas px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeStyle}`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                m.status === "online"
                                  ? "bg-accent"
                                  : m.status === "offline"
                                    ? "bg-danger"
                                    : m.status === "degraded"
                                      ? "bg-warn"
                                      : "bg-ink-muted/50"
                              }`}
                            />
                            {formatMachineStatusLabel(m.status)}
                          </span>
                          <span className="truncate text-xs font-semibold text-ink">{m.name}</span>
                          <span className="rounded border border-border-soft bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                            {m.kind === "remote_daemon" ? "Node Relay" : m.kind === "ssh" ? "SSH" : "Local"}
                          </span>
                          {m.capabilities.isKali && (
                            <span className="rounded bg-info-surface px-1.5 py-0.5 text-[10px] font-semibold text-info">
                              Kali
                            </span>
                          )}
                        </div>
                        <div className="mt-1 truncate font-mono text-[10.5px] text-ink-muted">
                          {m.capabilities.os} · {m.capabilities.tools.slice(0, 8).join(", ") || "standard bash/curl"}
                        </div>
                        {broken.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {broken.map((b) => (
                              <span
                                key={b.name}
                                title={b.reason}
                                className="inline-flex items-center gap-1 rounded bg-danger-surface px-1.5 py-0.5 font-mono text-[10px] text-danger"
                              >
                                <AlertTriangle className="h-2.5 w-2.5" />
                                {b.name} unavailable
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="rounded-full bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-accent-ink">
                          {affected.active.length} active
                        </span>
                        {(affected.attention.length > 0 ||
                          (m.status !== "online" && affected.live.length > 0)) && (
                          <span className="rounded-full bg-warn-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-warn">
                            {m.status !== "online"
                              ? `${affected.live.length} affected`
                              : `${affected.attention.length} blocked/err`}
                          </span>
                        )}
                      </div>
                    </div>

                    {showAffectedList && (
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-border-soft pt-2">
                        <span className="text-[10.5px] font-medium text-ink-muted">Affected sessions:</span>
                        {affected.live.map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => onOpenSession(s.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-medium text-ink hover:bg-surface-hover"
                          >
                            <span className="truncate max-w-36">{s.title}</span>
                            <span className="font-mono text-[10px] text-warn">
                              ({formatSessionStatusLabel(s.status)})
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="min-w-0 rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-ink">Assessment Progress</h2>
              <p className="text-[11px] text-ink-muted">Asset Coverage, Methodology & Exploration Graph</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab({ tab: "methodology" })}
              className="text-xs font-semibold text-accent hover:underline"
            >
              Checklist →
            </button>
          </div>

          {snapshotPending ? (
            <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-ink-muted">
              Loading assessment progress…
            </p>
          ) : snapshotFailed ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/35 bg-danger-surface p-3 text-xs text-danger"
            >
              <span className="min-w-0 break-words">Could not load assessment progress: {snapshotError}</span>
              {onRetrySnapshot && (
                <button
                  type="button"
                  onClick={onRetrySnapshot}
                  className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                >
                  Retry
                </button>
              )}
            </div>
          ) : (
          <div className="space-y-3">
            <div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-ink-2">Asset Coverage</span>
                <span className="font-mono font-semibold text-ink">
                  {testedAssets}/{assets.length} ({assetPct}%)
                </span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-hover">
                <div className="h-full rounded-full bg-info" style={{ width: `${assetPct}%` }} />
              </div>
              {untestedAssets > 0 && (
                <div className="mt-1 flex justify-end">
                  <button
                    type="button"
                    onClick={() => onNavigateTab({ tab: "scope", assetFilter: "untested" })}
                    className="text-[11px] font-semibold text-accent hover:underline"
                  >
                    View {untestedAssets} untested →
                  </button>
                </div>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-ink-2">OWASP Methodology</span>
                <span className="font-mono font-semibold text-ink">
                  {methodDone}/{methodology.length} ({methodPct}%)
                </span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-hover">
                <div className="h-full rounded-full bg-accent" style={{ width: `${methodPct}%` }} />
              </div>
              {remainingMethod > 0 && (
                <div className="mt-1 flex justify-end">
                  <button
                    type="button"
                    onClick={() => onNavigateTab({ tab: "methodology", onlyRemaining: true })}
                    className="text-[11px] font-semibold text-accent hover:underline"
                  >
                    View {remainingMethod} remaining →
                  </button>
                </div>
              )}
            </div>

            {goal ? (
              <div className="rounded-lg border border-border-soft bg-canvas p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                    {goalIsActive ? "Current Goal" : "Latest Goal"}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      goal.status === "proven" || goal.status === "completed"
                        ? "bg-accent-surface text-accent-ink"
                        : goal.status === "blocked"
                          ? "bg-danger-surface text-danger"
                          : "bg-info-surface text-info"
                    }`}
                  >
                    {goal.status.replaceAll("_", " ")}
                  </span>
                </div>
                <div className="mt-1 break-words text-xs font-semibold text-ink">{goal.title}</div>
                {goal.status === "blocked" && goal.detail && (
                  <p className="mt-1 break-words text-[11px] text-danger">{goal.detail}</p>
                )}
                {intents.length > 0 && (
                  <div className="mt-2 space-y-1.5 border-t border-border-soft pt-2">
                    {intents.map((it) => (
                      <div key={it.id} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate text-ink-2">{it.title}</span>
                        <span className="shrink-0 font-mono text-[10px] text-ink-muted">{it.status}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-ink-muted">
                No exploration goal running yet. Launch an autonomous goal or scan from Ops Console.
              </div>
            )}
          </div>
          )}
        </div>
      </div>
    </div>
  );
});
