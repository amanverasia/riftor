import { useEffect, useRef, useState } from "react";
import type {
  AgentSession,
  ApprovalRequest,
  AuthPrincipal,
  Engagement,
  EngagementSnapshot,
  Machine,
  NoiseProfile,
  ScopeMode,
  ServerWsEvent,
  SessionMessage,
} from "@riftor/contracts";
import {
  CheckSquare,
  Crosshair,
  Edit3,
  Globe,
  KeyRound,
  LayoutDashboard,
  Menu,
  Moon,
  MoreHorizontal,
  Plus,
  Server,
  Settings,
  Share2,
  ShieldAlert,
  Sun,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { apiFetch, bootstrapTokenFromUrl, buildWsUrl, clearAuthToken, saveAuthToken } from "./api.ts";
import { AccessTailscaleView } from "./components/AccessTailscaleView.tsx";
import { ApprovalDrawer } from "./components/ApprovalDrawer.tsx";
import { DashboardView } from "./components/DashboardView.tsx";
import { FindingsView } from "./components/FindingsView.tsx";
import { MachinesView } from "./components/MachinesView.tsx";
import { MethodologyView } from "./components/MethodologyView.tsx";
import { OpsConsole } from "./components/OpsConsole.tsx";
import { ScopeAssetsView } from "./components/ScopeAssetsView.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { applyTheme, getSavedTheme, resolveEffectiveAppearance, type ThemeMode } from "./theme.ts";

type NavTab =
  | "dashboard"
  | "ops"
  | "scope"
  | "findings"
  | "methodology"
  | "machines"
  | "tailscale"
  | "settings";

export function App() {
  const [tokenReady, setTokenReady] = useState<boolean>(() => Boolean(bootstrapTokenFromUrl()));
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [principal, setPrincipal] = useState<AuthPrincipal | null>(null);

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedTheme());
  const effectiveTheme = resolveEffectiveAppearance(themeMode);

  const [engagements, setEngagements] = useState<Engagement[]>([]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);

  const [activeEngagementId, setActiveEngagementId] = useState<string | null>(null);
  const activeEngagementIdRef = useRef<string | null>(null);
  activeEngagementIdRef.current = activeEngagementId;
  const [snapshot, setSnapshot] = useState<EngagementSnapshot | null>(null);
  const [chainValid, setChainValid] = useState(true);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const [sessionMessages, setSessionMessages] = useState<SessionMessage[]>([]);
  const [liveDeltas, setLiveDeltas] = useState<Record<string, { text: string; thinking: string }>>({});

  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [engMenuOpen, setEngMenuOpen] = useState(false);

  // Create engagement modal
  const [showCreateEng, setShowCreateEng] = useState(false);
  const [newEngName, setNewEngName] = useState("");
  const [newEngTarget, setNewEngTarget] = useState("");
  const [newEngOut, setNewEngOut] = useState("");

  // Edit engagement modal
  const [showEditEng, setShowEditEng] = useState(false);
  const [editEngName, setEditEngName] = useState("");
  const [editEngTarget, setEditEngTarget] = useState("");
  const [editEngMode, setEditEngMode] = useState<ScopeMode>("strict");
  const [editEngNoise, setEditEngNoise] = useState<NoiseProfile>("balanced");
  const [editEngStatus, setEditEngStatus] = useState<Engagement["status"]>("active");
  const [editEngInScope, setEditEngInScope] = useState("");
  const [editEngOutScope, setEditEngOutScope] = useState("");

  // Delete confirmation modal
  const [showDeleteEng, setShowDeleteEng] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  function toggleQuickTheme() {
    const next: ThemeMode = effectiveTheme === "dark" ? "light" : "dark";
    setThemeMode(next);
    applyTheme(next);
  }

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
      if (state.engagements[0] && !activeEngagementIdRef.current) {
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
        } else if (event.type === "engagement.deleted") {
          setEngagements((prev) => {
            const remaining = prev.filter((e) => e.id !== event.engagementId);
            if (activeEngagementIdRef.current === event.engagementId) {
              setSnapshot(null);
              setActiveEngagementId(remaining[0]?.id ?? null);
            }
            return remaining;
          });
          setSessions((prev) => prev.filter((s) => s.engagementId !== event.engagementId));
          setApprovals((prev) => prev.filter((a) => a.engagementId !== event.engagementId));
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
    if (!tokenReady || !activeEngagementId) {
      setSnapshot(null);
      return;
    }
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
    setEngagements((prev) => (prev.some((x) => x.id === res.engagement.id) ? prev : [res.engagement, ...prev]));
    setActiveEngagementId(res.engagement.id);
    setShowCreateEng(false);
    setNewEngName("");
    setNewEngTarget("");
    setNewEngOut("");
  }

  function openEditModal(eng: Engagement) {
    setEditEngName(eng.name);
    setEditEngTarget(eng.scope.target);
    setEditEngMode(eng.scope.mode);
    setEditEngNoise(eng.noiseProfile);
    setEditEngStatus(eng.status);
    setEditEngInScope(eng.scope.inScope.join("\n"));
    setEditEngOutScope(eng.scope.outOfScope.join("\n"));
    setEngMenuOpen(false);
    setShowEditEng(true);
  }

  async function saveEngagementEdits(e: React.FormEvent) {
    e.preventDefault();
    if (!activeEngagement) return;
    const nextScope = {
      ...activeEngagement.scope,
      target: editEngTarget.trim() || activeEngagement.scope.target,
      mode: editEngMode,
      inScope: editEngInScope.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      outOfScope: editEngOutScope.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    };
    const res = await apiFetch<{ engagement: Engagement }>(`/api/engagements/${activeEngagement.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: editEngName.trim() || activeEngagement.name,
        noiseProfile: editEngNoise,
        status: editEngStatus,
        scope: nextScope,
      }),
    });
    setEngagements((prev) => prev.map((x) => (x.id === res.engagement.id ? res.engagement : x)));
    setSnapshot((prev) => (prev && prev.engagement.id === res.engagement.id ? { ...prev, engagement: res.engagement } : prev));
    setShowEditEng(false);
  }

  async function confirmDeleteEngagement() {
    if (!activeEngagement) return;
    setDeleteBusy(true);
    try {
      const deletedId = activeEngagement.id;
      await apiFetch(`/api/engagements/${deletedId}`, { method: "DELETE" });
      const remaining = engagements.filter((e) => e.id !== deletedId);
      setEngagements(remaining);
      setSnapshot(null);
      setActiveEngagementId(remaining[0]?.id ?? null);
      setShowDeleteEng(false);
    } finally {
      setDeleteBusy(false);
    }
  }

  if (!tokenReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas p-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!tokenInput.trim()) return;
            saveAuthToken(tokenInput);
            setTokenReady(true);
          }}
          className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-surface p-6 shadow-xl"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent text-accent-fg font-mono text-sm font-bold">
              R/
            </div>
            <div>
              <h1 className="text-base font-bold text-ink">Riftor</h1>
              <p className="text-xs text-ink-muted">Red-Team Mission Control</p>
            </div>
          </div>
          {authError && (
            <div className="rounded-lg border border-danger/30 bg-danger-surface p-2.5 text-xs text-danger">
              {authError}
            </div>
          )}
          <label className="block text-xs font-medium text-ink-2">
            Operator or Pairing Token
            <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-border bg-canvas px-3 py-2">
              <KeyRound className="h-4 w-4 text-ink-muted" />
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Paste token from riftor start"
                className="w-full bg-transparent font-mono text-xs text-ink outline-none"
              />
            </div>
          </label>
          <button
            type="submit"
            className="w-full rounded-lg bg-accent py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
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

  const isReadOnly = principal?.role === "viewer";
  const isAdmin = principal?.role === "admin";
  const canDeleteEngagement = !principal?.engagementId && !isReadOnly;

  const workspaceNav: Array<{ id: NavTab; label: string; icon: typeof Terminal; badge?: number }> = [
    { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
    { id: "ops", label: "Ops Console", icon: Terminal, badge: sessions.filter((s) => s.status === "working").length || undefined },
    { id: "scope", label: "Attack Surface", icon: Globe, badge: snapshot?.assets.length || undefined },
    { id: "findings", label: "Findings", icon: ShieldAlert, badge: snapshot?.findings.length || undefined },
    { id: "methodology", label: "Methodology", icon: CheckSquare },
  ];

  const infraNav: Array<{ id: NavTab; label: string; icon: typeof Server; badge?: number }> = [
    { id: "machines", label: "Node Fleet", icon: Server, badge: machines.filter((m) => m.status === "online").length || undefined },
    { id: "tailscale", label: "Tailscale & Access", icon: Share2 },
    { id: "settings", label: "Settings", icon: Settings },
  ];

  const renderNavBtn = (item: { id: NavTab; label: string; icon: typeof Terminal; badge?: number }) => {
    const Icon = item.icon;
    const active = activeTab === item.id;
    return (
      <button
        key={item.id}
        onClick={() => {
          setActiveTab(item.id);
          setMobileMenuOpen(false);
        }}
        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium transition ${
          active
            ? "bg-accent-surface text-accent-ink font-semibold"
            : "text-ink-2 hover:bg-surface-hover hover:text-ink"
        }`}
      >
        <span className="flex items-center gap-2.5">
          <Icon className="h-4 w-4 shrink-0" />
          {item.label}
        </span>
        {item.badge !== undefined && (
          <span className="rounded-full border border-border-soft bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
            {item.badge}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="flex h-screen flex-col bg-canvas text-ink lg:flex-row">
      {/* Sidebar */}
      <aside
        className={`${
          mobileMenuOpen ? "fixed inset-0 z-40 flex" : "hidden"
        } w-64 shrink-0 flex-col border-r border-border bg-sidebar lg:static lg:flex`}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-accent text-accent-fg font-mono text-xs font-bold">
              R/
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight text-ink">Riftor</div>
              <div className="text-[10px] font-medium text-ink-muted">Control Plane</div>
            </div>
          </div>
          <button onClick={() => setMobileMenuOpen(false)} className="lg:hidden text-ink-muted hover:text-ink">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Engagement Card */}
        <div className="relative border-b border-border p-3">
          <div className="rounded-xl border border-border bg-surface p-2.5 shadow-xs space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold uppercase tracking-wider text-ink-muted">
                Engagement
              </span>
              {!isReadOnly && (
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setShowCreateEng(true)}
                    title="New Engagement"
                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold text-accent hover:bg-accent-surface"
                  >
                    <Plus className="h-3 w-3" /> New
                  </button>
                  {activeEngagement && (
                    <button
                      onClick={() => setEngMenuOpen((v) => !v)}
                      title="Edit or delete engagement"
                      className="rounded p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}
            </div>

            <select
              value={activeEngagementId ?? ""}
              onChange={(e) => {
                setActiveEngagementId(e.target.value);
                setEngMenuOpen(false);
              }}
              className="w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs font-semibold text-ink outline-none"
            >
              {engagements.length === 0 && <option value="">No engagements</option>}
              {engagements.map((eng) => (
                <option key={eng.id} value={eng.id}>
                  {eng.name} ({eng.scope.target})
                </option>
              ))}
            </select>

            {activeEngagement && (
              <div className="flex items-center justify-between pt-0.5 text-[10px] text-ink-muted">
                <span className="rounded-full bg-accent-surface px-2 py-0.5 font-semibold capitalize text-accent-ink">
                  {activeEngagement.scope.mode}
                </span>
                <span className="font-mono">
                  {sessions.filter((s) => s.engagementId === activeEngagement.id && s.status === "working").length} active
                </span>
              </div>
            )}
          </div>

          {engMenuOpen && activeEngagement && (
            <div className="absolute right-3 top-12 z-30 w-44 rounded-xl border border-border bg-surface-raised p-1 shadow-lg">
              <button
                onClick={() => openEditModal(activeEngagement)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-ink hover:bg-surface-hover"
              >
                <Edit3 className="h-3.5 w-3.5 text-ink-muted" />
                Edit Engagement
              </button>
              {canDeleteEngagement && (
                <>
                  <div className="my-1 border-t border-border-soft" />
                  <button
                    onClick={() => {
                      setEngMenuOpen(false);
                      setShowDeleteEng(true);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-danger hover:bg-danger-surface"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Engagement
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Navigation Groups */}
        <nav className="flex-1 space-y-4 overflow-y-auto p-2.5">
          <div className="space-y-0.5">
            <div className="px-2.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-ink-muted">
              Workspace
            </div>
            {workspaceNav.map(renderNavBtn)}
          </div>
          <div className="space-y-0.5">
            <div className="px-2.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-ink-muted">
              Infrastructure
            </div>
            {infraNav.map(renderNavBtn)}
          </div>
        </nav>

        {/* Footer: Approvals, User & Theme toggle */}
        <div className="border-t border-border p-3 space-y-2">
          <button
            onClick={() => setDrawerOpen(true)}
            className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-xs font-semibold transition ${
              pendingApprovals.length > 0
                ? "border-warn/40 bg-warn-surface text-warn"
                : "border-border bg-surface text-ink-2 hover:bg-surface-hover"
            }`}
          >
            <span>Approval Queue</span>
            <span className="font-mono">{pendingApprovals.length}</span>
          </button>

          <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
            {principal ? (
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-2">
                <span className="truncate font-medium">{principal.label}</span>
                <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-ink-muted border border-border-soft">
                  {principal.role}
                </span>
              </div>
            ) : (
              <span className="text-[11px] text-ink-muted">Connected</span>
            )}

            <button
              type="button"
              onClick={toggleQuickTheme}
              title={effectiveTheme === "dark" ? "Switch to Paper Light" : "Switch to Warm Ink Dark"}
              className="rounded-md border border-border bg-surface p-1.5 text-ink-2 hover:bg-surface-hover hover:text-ink"
            >
              {effectiveTheme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Mobile Top Bar */}
        <header className="flex items-center justify-between border-b border-border bg-sidebar px-4 py-2.5 lg:hidden">
          <button onClick={() => setMobileMenuOpen(true)} className="text-ink-2">
            <Menu className="h-5 w-5" />
          </button>
          <span className="text-xs font-bold tracking-wide text-ink">
            {activeEngagement ? activeEngagement.name : "Riftor"}
          </span>
          <button
            onClick={() => setDrawerOpen(true)}
            className={`rounded-md px-2.5 py-1 text-xs font-semibold ${
              pendingApprovals.length > 0 ? "bg-warn-surface text-warn" : "bg-surface text-ink-2 border border-border"
            }`}
          >
            Approvals ({pendingApprovals.length})
          </button>
        </header>

        {pendingApprovals.length > 0 && (
          <div className="flex items-center justify-between border-b border-warn/30 bg-warn-surface px-4 py-2 text-xs text-warn">
            <span>
              <strong>{pendingApprovals.length} approval gate(s)</strong> waiting: {pendingApprovals[0]?.title}
            </span>
            <button
              onClick={() => setDrawerOpen(true)}
              className="rounded-md bg-warn px-3 py-1 text-xs font-semibold text-white hover:opacity-90"
            >
              Review Now
            </button>
          </div>
        )}

        <main className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
          {!activeEngagement ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <Crosshair className="h-10 w-10 text-accent/70" />
              <h2 className="mt-3 text-base font-bold text-ink">Create Your First Engagement</h2>
              <p className="mt-1 max-w-md text-xs text-ink-muted">
                Define your authorized scope, enroll local or remote Tailscale/Kali nodes with{" "}
                <code>riftor node join</code>, and orchestrate <code>omp</code>/<code>pi</code> agents cleanly.
              </p>
              {!isReadOnly && (
                <button
                  onClick={() => setShowCreateEng(true)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
                >
                  <Plus className="h-4 w-4" />
                  New Engagement
                </button>
              )}
            </div>
          ) : (
            <>
              {activeTab === "dashboard" && (
                <DashboardView
                  engagement={activeEngagement}
                  snapshot={snapshot}
                  machines={machines}
                  sessions={sessions}
                  approvals={approvals}
                  chainValid={chainValid}
                  readOnly={isReadOnly}
                  onNavigateTab={setActiveTab}
                  onOpenSession={(sid) => {
                    setActiveSessionId(sid);
                    setActiveTab("ops");
                  }}
                  onManageEngagement={() => openEditModal(activeEngagement)}
                  onOpenApprovals={() => setDrawerOpen(true)}
                />
              )}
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
                    setEngagements((prev) => prev.map((x) => (x.id === eng.id ? eng : x)));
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
              {activeTab === "settings" && (
                <SettingsView
                  engagement={activeEngagement}
                  findings={snapshot?.findings ?? []}
                  isAdmin={isAdmin}
                />
              )}
            </>
          )}
        </main>
      </div>

      <ApprovalDrawer
        approvals={approvals}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onResolved={(apr) => setApprovals((prev) => prev.map((a) => (a.id === apr.id ? apr : a)))}
      />

      {/* Create Engagement Modal */}
      {showCreateEng && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            onSubmit={createEngagement}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 className="text-sm font-bold text-ink">Create Engagement</h3>
            <label className="block text-xs font-medium text-ink-2">
              Engagement Name
              <input
                required
                value={newEngName}
                onChange={(e) => setNewEngName(e.target.value)}
                placeholder="Acme Bug Bounty"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Primary In-Scope Target (domain / wildcard / CIDR)
              <input
                required
                value={newEngTarget}
                onChange={(e) => setNewEngTarget(e.target.value)}
                placeholder="*.example.com"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
              />
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Out-of-Scope Exclusions (comma-separated, optional)
              <input
                value={newEngOut}
                onChange={(e) => setNewEngOut(e.target.value)}
                placeholder="billing.example.com, 10.0.99.0/24"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCreateEng(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Engagement Modal */}
      {showEditEng && activeEngagement && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            onSubmit={saveEngagementEdits}
            className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 className="text-sm font-bold text-ink">Edit Engagement</h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Name
                <input
                  required
                  value={editEngName}
                  onChange={(e) => setEditEngName(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Primary Target
                <input
                  required
                  value={editEngTarget}
                  onChange={(e) => setEditEngTarget(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                />
              </label>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Scope Mode
                <select
                  value={editEngMode}
                  onChange={(e) => setEditEngMode(e.target.value as ScopeMode)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-2 text-xs text-ink"
                >
                  <option value="strict">strict</option>
                  <option value="flexible">flexible</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Noise Profile
                <select
                  value={editEngNoise}
                  onChange={(e) => setEditEngNoise(e.target.value as NoiseProfile)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-2 text-xs text-ink"
                >
                  <option value="quiet">quiet</option>
                  <option value="balanced">balanced</option>
                  <option value="aggressive">aggressive</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Status
                <select
                  value={editEngStatus}
                  onChange={(e) => setEditEngStatus(e.target.value as Engagement["status"])}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-2 text-xs text-ink"
                >
                  <option value="active">active</option>
                  <option value="paused">paused</option>
                  <option value="archived">archived</option>
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                In-Scope Rules
                <textarea
                  rows={4}
                  value={editEngInScope}
                  onChange={(e) => setEditEngInScope(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas p-2 font-mono text-xs text-ink"
                />
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Out-of-Scope Exclusions
                <textarea
                  rows={4}
                  value={editEngOutScope}
                  onChange={(e) => setEditEngOutScope(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas p-2 font-mono text-xs text-ink"
                />
              </label>
            </div>
            <div className="flex items-center justify-between pt-2">
              {canDeleteEngagement ? (
                <button
                  type="button"
                  onClick={() => {
                    setShowEditEng(false);
                    setShowDeleteEng(true);
                  }}
                  className="rounded-lg border border-danger/40 bg-danger-surface px-3 py-1.5 text-xs font-semibold text-danger hover:opacity-90"
                >
                  Delete Engagement
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setShowEditEng(false)}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
                >
                  Save Changes
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Delete Engagement Confirmation Modal */}
      {showDeleteEng && activeEngagement && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="w-full max-w-sm space-y-4 rounded-2xl border border-danger/30 bg-surface p-5 shadow-2xl">
            <div>
              <h3 className="text-sm font-bold text-ink">Delete "{activeEngagement.name}"?</h3>
              <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                This will stop running sessions in this engagement and remove all associated assets,
                exploration nodes, findings, evidence records, and approval history from SQLite.
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteEng(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => void confirmDeleteEngagement()}
                className="rounded-lg bg-danger px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {deleteBusy ? "Deleting..." : "Delete Permanently"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
