import type {
  AgentSession,
  ApprovalRequest,
  Engagement,
  EngagementSnapshot,
  Machine,
} from "@riftor/contracts";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Cpu,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";

interface Props {
  engagement: Engagement;
  snapshot: EngagementSnapshot | null;
  machines: Machine[];
  sessions: AgentSession[];
  approvals: ApprovalRequest[];
  chainValid: boolean;
  readOnly?: boolean;
  onNavigateTab: (tab: "dashboard" | "ops" | "scope" | "findings" | "methodology" | "machines" | "tailscale" | "settings") => void;
  onOpenSession: (sessionId: string) => void;
  onManageEngagement: () => void;
  onOpenApprovals: () => void;
}

export function DashboardView({
  engagement,
  snapshot,
  machines,
  sessions,
  approvals,
  chainValid,
  readOnly,
  onNavigateTab,
  onOpenSession,
  onManageEngagement,
  onOpenApprovals,
}: Props) {
  const assets = snapshot?.assets ?? [];
  const findings = snapshot?.findings ?? [];
  const methodology = snapshot?.methodology ?? [];
  const exploration = snapshot?.exploration ?? [];

  const engSessions = sessions.filter((s) => s.engagementId === engagement.id);
  const workingSessions = engSessions.filter((s) => s.status === "working" || s.status === "starting");
  const blockedSessions = engSessions.filter((s) => s.status === "blocked");
  const onlineMachines = machines.filter((m) => m.status === "online");
  const pendingApprovals = approvals.filter((a) => a.status === "pending" && a.engagementId === engagement.id);

  const liveApps = assets.filter((a) => a.kind === "app" || a.kind === "service").length;
  const testedAssets = assets.filter((a) => a.coverageStatus === "tested").length;
  const methodDone = methodology.filter((m) => m.checked).length;
  const methodPct = methodology.length > 0 ? Math.round((methodDone / methodology.length) * 100) : 0;

  const highCrit = findings.filter((f) => f.severity === "critical" || f.severity === "high").length;
  const medCount = findings.filter((f) => f.severity === "medium").length;
  const lowCount = findings.filter((f) => f.severity === "low" || f.severity === "info").length;

  const activeGoal = exploration.find((n) => n.kind === "goal");
  const intents = exploration.filter((n) => n.kind === "intent");

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div>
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
          </div>
          <p className="mt-1 font-mono text-xs text-ink-muted">
            Target: {engagement.scope.target} · {onlineMachines.length} of {machines.length} nodes online
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!readOnly && (
            <button
              onClick={onManageEngagement}
              className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink shadow-xs hover:bg-surface-hover"
            >
              Edit / Manage
            </button>
          )}
          <button
            onClick={() => onNavigateTab("ops")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg shadow-xs hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            {readOnly ? "Open Ops Console" : "Launch Agent / Scan"}
          </button>
        </div>
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          onClick={() => onNavigateTab("scope")}
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Attack Surface</span>
            <ArrowUpRight className="h-3.5 w-3.5" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-ink">{assets.length}</div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {liveApps} live apps · {testedAssets} tested
          </div>
        </button>

        <button
          onClick={() => onNavigateTab("ops")}
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Agent Sessions</span>
            <Terminal className="h-3.5 w-3.5" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-ink">{engSessions.length}</div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {workingSessions.length} working · {blockedSessions.length} blocked
          </div>
        </button>

        <button
          onClick={() => onNavigateTab("findings")}
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Findings</span>
            <ShieldAlert className="h-3.5 w-3.5" />
          </div>
          <div className={`mt-2 font-mono text-2xl font-bold ${findings.length > 0 ? "text-danger" : "text-ink"}`}>
            {findings.length}
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {highCrit} High/Crit · {medCount} Med · {lowCount} Low
          </div>
        </button>

        <button
          onClick={onOpenApprovals}
          className="rounded-xl border border-border bg-surface p-4 text-left shadow-xs transition hover:bg-surface-raised"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            <span>Approvals & Integrity</span>
            <ShieldCheck className="h-3.5 w-3.5" />
          </div>
          <div
            className={`mt-2 font-mono text-2xl font-bold ${
              pendingApprovals.length > 0 ? "text-warn" : "text-accent"
            }`}
          >
            {pendingApprovals.length}
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            pending · SHA-256 chain {chainValid ? "intact" : "alert"}
          </div>
        </button>
      </div>

      {/* Node Fleet + Progress */}
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-7">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-ink">Execution Fleet</h2>
              <p className="text-[11px] text-ink-muted">
                Execution-verified tools visible to all agents via <code>riftor_machines</code>
              </p>
            </div>
            <button
              onClick={() => onNavigateTab("machines")}
              className="text-xs font-semibold text-accent hover:underline"
            >
              Manage Fleet →
            </button>
          </div>
          <div className="space-y-2">
            {machines.map((m) => {
              const activeOnNode = engSessions.filter(
                (s) => s.machineId === m.id && (s.status === "working" || s.status === "idle"),
              ).length;
              const broken = m.capabilities.brokenTools ?? [];
              return (
                <div
                  key={m.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-soft bg-canvas px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          m.status === "online" ? "bg-accent" : "bg-ink-muted/40"
                        }`}
                      />
                      <span className="truncate text-xs font-semibold text-ink">{m.name}</span>
                      <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-2 border border-border-soft">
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
                  <div className="flex items-center gap-2 text-xs">
                    <span className="rounded-full bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-accent-ink">
                      {activeOnNode} active
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-ink">Assessment Progress</h2>
              <p className="text-[11px] text-ink-muted">Methodology & Exploration Graph</p>
            </div>
            <button
              onClick={() => onNavigateTab("methodology")}
              className="text-xs font-semibold text-accent hover:underline"
            >
              Checklist →
            </button>
          </div>

          <div className="space-y-3">
            <div>
              <div className="flex justify-between text-xs">
                <span className="font-medium text-ink-2">OWASP Methodology</span>
                <span className="font-mono font-semibold text-ink">
                  {methodDone}/{methodology.length} ({methodPct}%)
                </span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-hover">
                <div className="h-full rounded-full bg-accent" style={{ width: `${methodPct}%` }} />
              </div>
            </div>

            {activeGoal ? (
              <div className="rounded-lg border border-border-soft bg-canvas p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                    Primary Goal
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      activeGoal.status === "proven"
                        ? "bg-accent-surface text-accent-ink"
                        : activeGoal.status === "blocked"
                          ? "bg-danger-surface text-danger"
                          : "bg-info-surface text-info"
                    }`}
                  >
                    {activeGoal.status}
                  </span>
                </div>
                <div className="mt-1 text-xs font-semibold text-ink">{activeGoal.title}</div>
                {intents.length > 0 && (
                  <div className="mt-2 space-y-1.5 border-t border-border-soft pt-2">
                    {intents.slice(0, 4).map((it) => (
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
        </div>
      </div>

      {/* Recent Sessions */}
      <div className="rounded-xl border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-accent" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-ink">Recent Sessions</h2>
          </div>
          <button onClick={() => onNavigateTab("ops")} className="text-xs font-semibold text-accent hover:underline">
            Open Ops Console →
          </button>
        </div>
        {engSessions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border py-6 text-center text-xs text-ink-muted">
            No sessions yet for {engagement.name}. Start an interactive operator or automated scan pipeline.
          </div>
        ) : (
          <div className="grid gap-2 md:grid-cols-2">
            {engSessions.slice(0, 6).map((s) => (
              <button
                key={s.id}
                onClick={() => onOpenSession(s.id)}
                className="flex items-center justify-between gap-3 rounded-lg border border-border-soft bg-canvas px-3 py-2.5 text-left transition hover:bg-surface-hover"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                    <span className="truncate text-xs font-semibold text-ink">{s.title}</span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-ink-muted">
                    {s.role} · {s.provider} · {s.model || "default"}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                    s.status === "working"
                      ? "bg-accent-surface text-accent-ink"
                      : s.status === "blocked"
                        ? "bg-warn-surface text-warn"
                        : s.status === "error"
                          ? "bg-danger-surface text-danger"
                          : "bg-surface-hover text-ink-2"
                  }`}
                >
                  {s.status}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
