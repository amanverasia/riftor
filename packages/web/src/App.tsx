import { useEffect, useRef, useState } from "react";
import type {
  AgentSession,
  ApprovalRequest,
  AuthPrincipal,
  Engagement,
  EngagementSnapshot,
  Machine,
  ServerWsEvent,
  SessionMessage,
} from "@riftor/contracts";
import {
  Activity,
  CheckSquare,
  Crosshair,
  Globe,
  KeyRound,
  Menu,
  Plus,
  Server,
  Share2,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import { apiFetch, bootstrapTokenFromUrl, buildWsUrl, clearAuthToken, saveAuthToken } from "./api.ts";
import { AccessTailscaleView } from "./components/AccessTailscaleView.tsx";
import { ApprovalDrawer } from "./components/ApprovalDrawer.tsx";
import { CaidoView } from "./components/CaidoView.tsx";
import { FindingsView } from "./components/FindingsView.tsx";
import { MachinesView } from "./components/MachinesView.tsx";
import { MethodologyView } from "./components/MethodologyView.tsx";
import { OpsConsole } from "./components/OpsConsole.tsx";
import { ScopeAssetsView } from "./components/ScopeAssetsView.tsx";

type NavTab = "ops" | "scope" | "findings" | "methodology" | "machines" | "tailscale" | "caido";

export function App() {
  const [tokenReady, setTokenReady] = useState<boolean>(() => Boolean(bootstrapTokenFromUrl()));
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [principal, setPrincipal] = useState<AuthPrincipal | null>(null);

  const [engagements, setEngagements] = useState<Engagement[]>([]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);

  const [activeEngagementId, setActiveEngagementId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<EngagementSnapshot | null>(null);
  const [chainValid, setChainValid] = useState(true);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const [sessionMessages, setSessionMessages] = useState<SessionMessage[]>([]);
  const [liveDeltas, setLiveDeltas] = useState<Record<string, { text: string; thinking: string }>>({});

  const [activeTab, setActiveTab] = useState<NavTab>("ops");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [showCreateEng, setShowCreateEng] = useState(false);
  const [newEngName, setNewEngName] = useState("");
  const [newEngTarget, setNewEngTarget] = useState("");
  const [newEngOut, setNewEngOut] = useState("");

  async function loadInitialState() {
    try {
      const [meRes, state] = await Promise.all([
        apiFetch<{ principal: AuthPrincipal }>("/api/auth/me").catch(() => null),
        apiFetch<{
          engagements: Engagement[];
          machines: Machine[];
          sessions: AgentSession[];
          approvals: ApprovalRequest[];
        }>("/api/state"),
      ]);
      if (meRes) setPrincipal(meRes.principal);
      setEngagements(state.engagements);
      setMachines(state.machines);
      setSessions(state.sessions);
      setApprovals(state.approvals);
      if (state.engagements[0] && !activeEngagementId) {
        setActiveEngagementId(state.engagements[0].id);
      }
      setAuthError(null);
    } catch (err) {
      if (err instanceof Error && err.message === "UNAUTHORIZED") {
        clearAuthToken();
        setTokenReady(false);
        setAuthError("Invalid or expired operator token.");
      }
    }
  }

  useEffect(() => {
    if (!tokenReady) return;
    void loadInitialState();

    const wsUrl = buildWsUrl();
    if (!wsUrl) return;
    let ws: WebSocket | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      ws = new WebSocket(wsUrl);
      ws.onmessage = (ev) => {
        const event = JSON.parse(String(ev.data)) as ServerWsEvent;
        if (event.type === "snapshot") {
          setEngagements(event.engagements);
          setMachines(event.machines);
          setSessions(event.sessions);
          setApprovals(event.approvals);
          return;
        }
        if (event.type === "engagement.updated") {
          setEngagements((prev) => {
            const exists = prev.some((e) => e.id === event.engagement.id);
            return exists
              ? prev.map((e) => (e.id === event.engagement.id ? event.engagement : e))
              : [event.engagement, ...prev];
          });
          setSnapshot((prev) =>
            prev && prev.engagement.id === event.engagement.id
              ? { ...prev, engagement: event.engagement }
              : prev,
          );
        } else if (event.type === "machine.updated") {
          setMachines((prev) => {
            const exists = prev.some((m) => m.id === event.machine.id);
            return exists
              ? prev.map((m) => (m.id === event.machine.id ? event.machine : m))
              : [...prev, event.machine];
          });
        } else if (event.type === "session.updated") {
          setSessions((prev) => {
            const exists = prev.some((s) => s.id === event.session.id);
            return exists
              ? prev.map((s) => (s.id === event.session.id ? event.session : s))
              : [event.session, ...prev];
          });
        } else if (event.type === "session.delta") {
          setLiveDeltas((prev) => {
            const cur = prev[event.sessionId] ?? { text: "", thinking: "" };
            return {
              ...prev,
              [event.sessionId]: {
                text: event.kind === "text" ? cur.text + event.delta : cur.text,
                thinking: event.kind === "thinking" ? cur.thinking + event.delta : cur.thinking,
              },
            };
          });
        } else if (event.type === "session.message") {
          if (event.message.role === "assistant") {
            setLiveDeltas((prev) => {
              const copy = { ...prev };
              delete copy[event.message.sessionId];
              return copy;
            });
          }
          setSessionMessages((prev) => {
            if (prev.some((m) => m.id === event.message.id)) return prev;
            if (activeSessionIdRef.current && event.message.sessionId !== activeSessionIdRef.current) return prev;
            return [...prev, event.message];
          });
        } else if (event.type === "approval.created" || event.type === "approval.resolved") {
          setApprovals((prev) => {
            const exists = prev.some((a) => a.id === event.approval.id);
            return exists
              ? prev.map((a) => (a.id === event.approval.id ? event.approval : a))
              : [event.approval, ...prev];
          });
        } else if (event.type === "finding.upserted") {
          setSnapshot((prev) => {
            if (!prev || prev.engagement.id !== event.finding.engagementId) return prev;
            const exists = prev.findings.some((f) => f.id === event.finding.id);
            return {
              ...prev,
              findings: exists
                ? prev.findings.map((f) => (f.id === event.finding.id ? event.finding : f))
                : [...prev.findings, event.finding],
            };
          });
        } else if (event.type === "finding.deleted") {
          setSnapshot((prev) =>
            prev && prev.engagement.id === event.engagementId
              ? { ...prev, findings: prev.findings.filter((f) => f.id !== event.findingId) }
              : prev,
          );
        } else if (event.type === "asset.upserted") {
          setSnapshot((prev) => {
            if (!prev || prev.engagement.id !== event.asset.engagementId) return prev;
            const exists = prev.assets.some((a) => a.id === event.asset.id);
            return {
              ...prev,
              assets: exists
                ? prev.assets.map((a) => (a.id === event.asset.id ? event.asset : a))
                : [...prev.assets, event.asset],
            };
          });
        } else if (event.type === "exploration.upserted") {
          setSnapshot((prev) => {
            if (!prev || prev.engagement.id !== event.node.engagementId) return prev;
            const exists = prev.exploration.some((n) => n.id === event.node.id);
            return {
              ...prev,
              exploration: exists
                ? prev.exploration.map((n) => (n.id === event.node.id ? event.node : n))
                : [...prev.exploration, event.node],
            };
          });
        } else if (event.type === "methodology.updated") {
          setSnapshot((prev) =>
            prev && prev.engagement.id === event.item.engagementId
              ? {
                  ...prev,
                  methodology: prev.methodology.map((m) => (m.id === event.item.id ? event.item : m)),
                }
              : prev,
          );
        } else if (event.type === "evidence.created") {
          setSnapshot((prev) =>
            prev && prev.engagement.id === event.evidence.engagementId
              ? { ...prev, evidence: [...prev.evidence, event.evidence] }
              : prev,
          );
        }
      };
      ws.onclose = () => {
        if (!closed) setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      closed = true;
      ws?.close();
    };
  }, [tokenReady]);

  useEffect(() => {
    if (!tokenReady || !activeEngagementId) return;
    void apiFetch<EngagementSnapshot>(`/api/engagements/${activeEngagementId}/snapshot`).then(setSnapshot);
    void apiFetch<{ chainValid: boolean }>(`/api/engagements/${activeEngagementId}/evidence`).then((r) =>
      setChainValid(r.chainValid),
    );
    const firstSes = sessions.find((s) => s.engagementId === activeEngagementId);
    if (firstSes) setActiveSessionId(firstSes.id);
    else setActiveSessionId(null);
  }, [tokenReady, activeEngagementId]);

  useEffect(() => {
    if (!tokenReady || !activeSessionId) {
      setSessionMessages([]);
      return;
    }
    void apiFetch<{ messages: SessionMessage[] }>(`/api/sessions/${activeSessionId}/messages`).then((r) =>
      setSessionMessages(r.messages),
    );
  }, [tokenReady, activeSessionId]);

  async function createEngagement(e: React.FormEvent) {
    e.preventDefault();
    const target = newEngTarget.trim();
    const res = await apiFetch<{ engagement: Engagement }>("/api/engagements", {
      method: "POST",
      body: JSON.stringify({
        name: newEngName.trim(),
        scope: {
          target,
          inScope: [target],
          outOfScope: newEngOut.split(",").map((s) => s.trim()).filter(Boolean),
          mode: "strict",
        },
      }),
    });
    setEngagements((prev) => [res.engagement, ...prev]);
    setActiveEngagementId(res.engagement.id);
    setShowCreateEng(false);
    setNewEngName("");
    setNewEngTarget("");
    setNewEngOut("");
  }

  if (!tokenReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090c12] p-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!tokenInput.trim()) return;
            saveAuthToken(tokenInput);
            setTokenReady(true);
          }}
          className="w-full max-w-sm space-y-4 rounded-2xl border border-slate-800 bg-[#0d121b] p-6 shadow-2xl"
        >
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-rose-600/20 text-rose-400">
              <Crosshair className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold text-slate-100">RIFTOR</h1>
              <p className="text-xs text-slate-400">Red-Team Mission Control</p>
            </div>
          </div>
          {authError && (
            <div className="rounded-lg border border-rose-800/60 bg-rose-950/40 p-2.5 text-xs text-rose-200">
              {authError}
            </div>
          )}
          <label className="block text-xs text-slate-400">
            Operator Token
            <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2">
              <KeyRound className="h-4 w-4 text-slate-500" />
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Paste token from riftor start"
                className="w-full bg-transparent font-mono text-xs text-slate-100 outline-none"
              />
            </div>
          </label>
          <button
            type="submit"
            className="w-full rounded-lg bg-rose-600 py-2 text-xs font-semibold text-white hover:bg-rose-500"
          >
            Connect to Control Plane
          </button>
        </form>
      </div>
    );
  }

  const pendingApprovals = approvals.filter((a) => a.status === "pending");
  const activeEngagement =
    snapshot?.engagement ?? engagements.find((e) => e.id === activeEngagementId) ?? null;

  const navItems: Array<{ id: NavTab; label: string; icon: typeof Terminal; badge?: number }> = [
    { id: "ops", label: "Ops Console", icon: Terminal, badge: sessions.filter((s) => s.status === "working").length || undefined },
    { id: "scope", label: "Scope & Assets", icon: Globe, badge: snapshot?.assets.length || undefined },
    { id: "findings", label: "Findings", icon: ShieldAlert, badge: snapshot?.findings.length || undefined },
    { id: "methodology", label: "Methodology", icon: CheckSquare },
    { id: "machines", label: "Machines", icon: Server, badge: machines.filter((m) => m.status === "online").length || undefined },
    { id: "tailscale", label: "Tailscale & Access", icon: Share2 },
    { id: "caido", label: "Caido Proxy", icon: Activity },
  ];
  const isReadOnly = principal?.role === "viewer";
  const isAdmin = principal?.role === "admin";

  return (
    <div className="flex h-screen flex-col bg-[#090c12] text-slate-100 lg:flex-row">
      {/* Sidebar (desktop) + Drawer (mobile) */}
      <aside
        className={`${
          mobileMenuOpen ? "fixed inset-0 z-40 flex" : "hidden"
        } w-64 shrink-0 flex-col border-r border-slate-800/80 bg-[#0b0f17] lg:static lg:flex`}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-rose-600/20 text-rose-400">
              <Crosshair className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-bold tracking-wide text-slate-100">RIFTOR</div>
              <div className="text-[10px] uppercase tracking-wider text-slate-500">Mission Control</div>
            </div>
          </div>
          <button onClick={() => setMobileMenuOpen(false)} className="lg:hidden text-slate-400">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-slate-800 p-3 space-y-2">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <span>Engagement</span>
            <button
              onClick={() => setShowCreateEng(true)}
              className="inline-flex items-center gap-0.5 text-rose-400 hover:text-rose-300"
            >
              <Plus className="h-3 w-3" /> New
            </button>
          </div>
          <select
            value={activeEngagementId ?? ""}
            onChange={(e) => setActiveEngagementId(e.target.value)}
            className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-100"
          >
            {engagements.length === 0 && <option value="">No engagements</option>}
            {engagements.map((eng) => (
              <option key={eng.id} value={eng.id}>
                {eng.name} ({eng.scope.target})
              </option>
            ))}
          </select>
        </div>

        <nav className="flex-1 space-y-1 p-2.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium transition ${
                  active
                    ? "bg-rose-600/15 text-rose-300 border border-rose-500/30"
                    : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4" />
                  {item.label}
                </span>
                {item.badge !== undefined && (
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-800 p-3 space-y-2">
          {principal && (
            <div className="flex items-center justify-between rounded-lg bg-slate-900/70 px-2.5 py-1.5 text-[11px] text-slate-300">
              <span className="truncate">{principal.label}</span>
              <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-sky-300">
                {principal.role}
              </span>
            </div>
          )}
          <button
            onClick={() => setDrawerOpen(true)}
            className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-semibold ${
              pendingApprovals.length > 0
                ? "bg-amber-500/20 text-amber-300 border border-amber-500/40 animate-pulse"
                : "bg-slate-900 text-slate-400 border border-slate-800"
            }`}
          >
            <span>Approval Queue</span>
            <span className="font-mono">{pendingApprovals.length}</span>
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Top Mobile Bar + Pending Approval Strip */}
        <header className="flex items-center justify-between border-b border-slate-800 bg-[#0b0f17] px-4 py-2.5 lg:hidden">
          <button onClick={() => setMobileMenuOpen(true)} className="text-slate-300">
            <Menu className="h-5 w-5" />
          </button>
          <span className="text-xs font-bold tracking-wider">
            {activeEngagement ? activeEngagement.name : "RIFTOR"}
          </span>
          <button
            onClick={() => setDrawerOpen(true)}
            className={`rounded px-2 py-1 text-xs font-semibold ${
              pendingApprovals.length > 0 ? "bg-amber-500/20 text-amber-300" : "bg-slate-800 text-slate-400"
            }`}
          >
            Approvals ({pendingApprovals.length})
          </button>
        </header>

        {pendingApprovals.length > 0 && (
          <div className="flex items-center justify-between border-b border-amber-500/30 bg-amber-950/30 px-4 py-2 text-xs text-amber-200">
            <span>
              <strong>{pendingApprovals.length} agent approval gate(s)</strong> waiting:{" "}
              {pendingApprovals[0]?.title}
            </span>
            <button
              onClick={() => setDrawerOpen(true)}
              className="rounded-md bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              Review Now
            </button>
          </div>
        )}

        <main className="min-h-0 flex-1 overflow-y-auto p-4">
          {!activeEngagement ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <Crosshair className="h-10 w-10 text-rose-500/60" />
              <h2 className="mt-3 text-base font-semibold text-slate-100">Create Your First Engagement</h2>
              <p className="mt-1 max-w-md text-xs text-slate-400">
                Define your authorized target scope, connect local or SSH Kali boxes, and orchestrate{" "}
                <code>omp</code>/<code>pi</code> red-team agents from one control plane.
              </p>
              <button
                onClick={() => setShowCreateEng(true)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
              >
                <Plus className="h-4 w-4" />
                New Engagement
              </button>
            </div>
          ) : (
            <>
              {activeTab === "ops" && (
                <OpsConsole
                  engagement={activeEngagement}
                  machines={machines}
                  sessions={sessions}
                  activeSessionId={activeSessionId}
                  messages={sessionMessages}
                  liveDeltas={liveDeltas}
                  readOnly={isReadOnly}
                  onSelectSession={setActiveSessionId}
                  onSessionCreated={(s) =>
                    setSessions((prev) => (prev.some((x) => x.id === s.id) ? prev : [s, ...prev]))
                  }
                />
              )}
              {activeTab === "scope" && snapshot && (
                <ScopeAssetsView
                  key={activeEngagement.id}
                  engagement={activeEngagement}
                  assets={snapshot.assets}
                  exploration={snapshot.exploration}
                  onUpdated={(eng) => {
                    setSnapshot((prev) => (prev ? { ...prev, engagement: eng } : prev));
                  }}
                  onAssetUpdated={(asset) => {
                    setSnapshot((prev) =>
                      prev
                        ? { ...prev, assets: prev.assets.map((a) => (a.id === asset.id ? asset : a)) }
                        : prev,
                    );
                  }}
                />
              )}
              {activeTab === "findings" && snapshot && (
                <FindingsView
                  key={activeEngagement.id}
                  engagement={activeEngagement}
                  findings={snapshot.findings}
                  evidence={snapshot.evidence}
                  chainValid={chainValid}
                  onFindingUpserted={(f) =>
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            findings: prev.findings.some((x) => x.id === f.id)
                              ? prev.findings.map((x) => (x.id === f.id ? f : x))
                              : [...prev.findings, f],
                          }
                        : prev,
                    )
                  }
                  onFindingDeleted={(id) =>
                    setSnapshot((prev) =>
                      prev ? { ...prev, findings: prev.findings.filter((f) => f.id !== id) } : prev,
                    )
                  }
                />
              )}
              {activeTab === "methodology" && snapshot && (
                <MethodologyView
                  engagement={activeEngagement}
                  items={snapshot.methodology}
                  onUpdated={(item) =>
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            methodology: prev.methodology.map((m) => (m.id === item.id ? item : m)),
                          }
                        : prev,
                    )
                  }
                />
              )}
              {activeTab === "machines" && (
                <MachinesView
                  machines={machines}
                  isAdmin={isAdmin}
                  onMachineUpdated={(m) =>
                    setMachines((prev) =>
                      prev.some((x) => x.id === m.id) ? prev.map((x) => (x.id === m.id ? m : x)) : [...prev, m],
                    )
                  }
                  onMachineDeleted={(id) => setMachines((prev) => prev.filter((m) => m.id !== id))}
                />
              )}
              {activeTab === "tailscale" && (
                <AccessTailscaleView engagements={engagements} principal={principal} />
              )}
              {activeTab === "caido" && snapshot && (
                <CaidoView key={activeEngagement.id} engagement={activeEngagement} findings={snapshot.findings} />
              )}
            </>
          )}
        </main>
      </div>

      <ApprovalDrawer
        approvals={approvals}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onResolved={(apr) =>
          setApprovals((prev) => prev.map((a) => (a.id === apr.id ? apr : a)))
        }
      />

      {showCreateEng && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={createEngagement}
            className="w-full max-w-md space-y-3 rounded-xl border border-slate-800 bg-[#0f1520] p-5"
          >
            <h3 className="text-sm font-semibold text-slate-100">Create Engagement</h3>
            <label className="block text-xs text-slate-400">
              Engagement Name
              <input
                required
                value={newEngName}
                onChange={(e) => setNewEngName(e.target.value)}
                placeholder="Acme Bug Bounty"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <label className="block text-xs text-slate-400">
              Primary In-Scope Target (domain / wildcard / CIDR)
              <input
                required
                value={newEngTarget}
                onChange={(e) => setNewEngTarget(e.target.value)}
                placeholder="*.example.com"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <label className="block text-xs text-slate-400">
              Out-of-Scope Exclusions (comma-separated, optional)
              <input
                value={newEngOut}
                onChange={(e) => setNewEngOut(e.target.value)}
                placeholder="billing.example.com, 10.0.99.0/24"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCreateEng(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white"
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
