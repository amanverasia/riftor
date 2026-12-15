import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type {
  ActivityEvent,
  AgentSession,
  ApprovalRequest,
  AssetCoverageStatus,
  AuthPrincipal,
  BrowserContextSummary,
  BrowserRuntimeStatus,
  Engagement,
  EngagementSnapshot,
  Evidence,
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
  FlaskConical,
  Globe,
  History,
  KeyRound,
  LayoutDashboard,
  Menu,
  Monitor,
  Moon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Share2,
  ShieldAlert,
  Sun,
  Terminal,
  Trash2,
  WandSparkles,
  WifiOff,
  X,
} from "lucide-react";
import { apiFetch, bootstrapTokenFromUrl, buildWsUrl, clearAuthToken, saveAuthToken } from "./api.ts";
import { ApprovalDrawer } from "./components/ApprovalDrawer.tsx";
import { DashboardView } from "./components/DashboardView.tsx";
import type { FindingsFilter, NavIntent, NavTab } from "./lib/attentionQueue.ts";
import { applyNavParams, parseNavParams, type NavUrlState } from "./lib/urlState.ts";
import { useModalFocus } from "./lib/useModalFocus.ts";
import { applyTheme, getSavedTheme, resolveEffectiveAppearance, type ThemeMode } from "./theme.ts";
import { TelemetryNoticeBanner } from "./components/TelemetrySettings.tsx";

const AccessTailscaleView = lazy(() =>
  import("./components/AccessTailscaleView.tsx").then((m) => ({ default: m.AccessTailscaleView })),
);
const ActivityView = lazy(() =>
  import("./components/ActivityView.tsx").then((m) => ({ default: m.ActivityView })),
);
const BrowserView = lazy(() =>
  import("./components/BrowserView.tsx").then((m) => ({ default: m.BrowserView })),
);
const FindingsView = lazy(() =>
  import("./components/FindingsView.tsx").then((m) => ({ default: m.FindingsView })),
);
const MachinesView = lazy(() =>
  import("./components/MachinesView.tsx").then((m) => ({ default: m.MachinesView })),
);
const MethodologyView = lazy(() =>
  import("./components/MethodologyView.tsx").then((m) => ({ default: m.MethodologyView })),
);
const OpsConsole = lazy(() =>
  import("./components/OpsConsole.tsx").then((m) => ({ default: m.OpsConsole })),
);
const ScopeAssetsView = lazy(() =>
  import("./components/ScopeAssetsView.tsx").then((m) => ({ default: m.ScopeAssetsView })),
);
const SettingsView = lazy(() =>
  import("./components/SettingsView.tsx").then((m) => ({ default: m.SettingsView })),
);
const SetupWizard = lazy(() =>
  import("./components/SetupWizard.tsx").then((m) => ({ default: m.SetupWizard })),
);

function TabFallback() {
  return (
    <div className="flex h-40 items-center justify-center rounded-xl border border-border bg-surface text-xs text-ink-muted">
      Loading view…
    </div>
  );
}

type WsConnectionState = "connecting" | "live" | "reconnecting" | "disconnected";

export function App() {
  const [tokenReady, setTokenReady] = useState<boolean>(() => Boolean(bootstrapTokenFromUrl()));
  // Read after the token bootstrap, which strips only `token` and keeps navigation params.
  const [initialUrl] = useState<NavUrlState>(() =>
    typeof window === "undefined" ? {} : parseNavParams(window.location.search),
  );
  const pendingUrlSessionRef = useRef<string | null>(initialUrl.sessionId ?? null);
  const [initialStateLoaded, setInitialStateLoaded] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [principal, setPrincipal] = useState<AuthPrincipal | null>(null);

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedTheme());
  const effectiveTheme = resolveEffectiveAppearance(themeMode);

  const [engagements, setEngagements] = useState<Engagement[]>([]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);

  const [activeEngagementId, setActiveEngagementId] = useState<string | null>(initialUrl.engagementId ?? null);
  const activeEngagementIdRef = useRef<string | null>(null);
  activeEngagementIdRef.current = activeEngagementId;
  const [snapshot, setSnapshot] = useState<EngagementSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [chainValid, setChainValid] = useState<boolean | null>(null);
  const [evidenceBrokenAtId, setEvidenceBrokenAtId] = useState<string | null>(null);
  const snapshotEngagementRef = useRef<string | null>(null);
  const [initialLoadError, setInitialLoadError] = useState<string | null>(null);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const [sessionMessages, setSessionMessages] = useState<SessionMessage[]>([]);
  const [sessionMessagesLoading, setSessionMessagesLoading] = useState(false);
  const [sessionMessagesError, setSessionMessagesError] = useState<string | null>(null);
  const [sessionMessagesReload, setSessionMessagesReload] = useState(0);
  const [liveDeltas, setLiveDeltas] = useState<Record<string, { text: string; thinking: string }>>({});

  const [wsState, setWsState] = useState<WsConnectionState>("connecting");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [staleNowTick, setStaleNowTick] = useState(() => Date.now());
  const wsReconnectRef = useRef<(() => void) | null>(null);

  const [activeTab, setActiveTab] = useState<NavTab>(initialUrl.tab ?? "dashboard");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [highlightApprovalId, setHighlightApprovalId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [engMenuOpen, setEngMenuOpen] = useState(false);

  // Deep-link navigation filters
  const [scopeAssetFilter, setScopeAssetFilter] = useState<"all" | AssetCoverageStatus>(initialUrl.assetFilter ?? "all");
  const [methodologyOnlyRemaining, setMethodologyOnlyRemaining] = useState(Boolean(initialUrl.onlyRemaining));
  const [opsSessionFilter, setOpsSessionFilter] = useState<"all" | "attention" | "working">(initialUrl.opsFilter ?? "all");
  const [findingsInitialId, setFindingsInitialId] = useState<string | null>(initialUrl.findingId ?? null);
  const [findingsInitialFilter, setFindingsInitialFilter] = useState<FindingsFilter | undefined>(() =>
    initialUrl.findingReview || initialUrl.findingSeverity || initialUrl.findingStatus || initialUrl.findingQuery
      ? {
          reviewState: initialUrl.findingReview,
          severity: initialUrl.findingSeverity,
          status: initialUrl.findingStatus,
          q: initialUrl.findingQuery,
          exactSeverity: true,
        }
      : undefined,
  );
  // Latest Findings selection/filters as reported by FindingsView; survives tab switches and feeds the URL.
  const [findingsView, setFindingsView] = useState<{ findingId: string | null } & Omit<FindingsFilter, "exactSeverity">>(() => ({
    findingId: initialUrl.findingId ?? null,
    reviewState: initialUrl.findingReview,
    severity: initialUrl.findingSeverity,
    status: initialUrl.findingStatus,
    q: initialUrl.findingQuery,
  }));
  const [activityFilters, setActivityFilters] = useState({
    query: initialUrl.activityQuery ?? "",
    group: initialUrl.activityType ?? "",
  });
  const [activityLive, setActivityLive] = useState<ActivityEvent | null>(null);
  const [machinesHighlightId, setMachinesHighlightId] = useState<string | null>(null);
  const [browserContexts, setBrowserContexts] = useState<BrowserContextSummary[]>([]);
  const [browserStatuses, setBrowserStatuses] = useState<BrowserRuntimeStatus[]>([]);
  const [browserInitialContextId, setBrowserInitialContextId] = useState<string | null>(null);

  // Guided setup wizard + quick-create modal
  const [showSetupWizard, setShowSetupWizard] = useState(false);
  const [sampleBusy, setSampleBusy] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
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
  const createEngRef = useRef<HTMLFormElement>(null);
  const editEngRef = useRef<HTMLFormElement>(null);
  const deleteEngRef = useRef<HTMLDivElement>(null);
  const mobileNavRef = useRef<HTMLElement>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Single source of truth for appearance: the sidebar toggle and Settings both go through here.
  function changeTheme(next: ThemeMode) {
    setThemeMode(next);
    applyTheme(next);
  }

  function toggleQuickTheme() {
    changeTheme(effectiveTheme === "dark" ? "light" : "dark");
  }

  const refreshEngagementSnapshot = useCallback(async (engId: string) => {
    setSnapshotLoading(true);
    setSnapshotError(null);
    try {
      const [snapRes, evRes, brRes] = await Promise.all([
        apiFetch<EngagementSnapshot>(`/api/engagements/${engId}/snapshot`),
        apiFetch<{ chainValid: boolean; brokenAtId?: string | null }>(
          `/api/engagements/${engId}/evidence`,
        ),
        apiFetch<{ contexts: BrowserContextSummary[] }>(`/api/engagements/${engId}/browser/contexts`).catch(
          () => ({ contexts: [] as BrowserContextSummary[] }),
        ),
      ]);
      if (activeEngagementIdRef.current === engId) {
        setSnapshot(snapRes);
        setChainValid(evRes.chainValid);
        setEvidenceBrokenAtId(evRes.brokenAtId ?? null);
        setBrowserContexts(brRes.contexts);
        setLastSyncedAt(new Date().toISOString());
      }
    } catch (err) {
      if (activeEngagementIdRef.current === engId) {
        // Never claim a verified chain when the check itself failed to load.
        setChainValid(null);
        setEvidenceBrokenAtId(null);
        setSnapshotError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeEngagementIdRef.current === engId) {
        setSnapshotLoading(false);
      }
    }
  }, []);

  const handleBrowserContextUpserted = useCallback((ctx: BrowserContextSummary) => {
    setBrowserContexts((prev) => {
      const exists = prev.some((c) => c.contextId === ctx.contextId);
      return exists ? prev.map((c) => (c.contextId === ctx.contextId ? ctx : c)) : [ctx, ...prev];
    });
  }, []);

  const handleBrowserContextsReplaced = useCallback(
    (engId: string, nextContexts: BrowserContextSummary[]) => {
      setBrowserContexts((prev) => [...prev.filter((c) => c.engagementId !== engId), ...nextContexts]);
    },
    [],
  );

  const handleBrowserContextClosed = useCallback((cid: string) => {
    setBrowserContexts((prev) => prev.filter((c) => c.contextId !== cid));
  }, []);

  const handleBrowserEvidenceCreated = useCallback((ev: Evidence) => {
    setSnapshot((prev) =>
      prev && prev.engagement.id === ev.engagementId
        ? {
            ...prev,
            evidence: prev.evidence.some((x) => x.id === ev.id) ? prev.evidence : [...prev.evidence, ev],
          }
        : prev,
    );
  }, []);

  const loadInitialState = useCallback(async () => {
    setInitialLoadError(null);
    try {
      const [meRes, state, brStatusRes] = await Promise.all([
        apiFetch<{ principal: AuthPrincipal }>("/api/auth/me").catch(() => null),
        apiFetch<{
          engagements: Engagement[];
          machines: Machine[];
          sessions: AgentSession[];
          approvals: ApprovalRequest[];
        }>("/api/state"),
        apiFetch<{ statuses: BrowserRuntimeStatus[] }>("/api/browser/status").catch(() => ({
          statuses: [] as BrowserRuntimeStatus[],
        })),
      ]);
      if (meRes) setPrincipal(meRes.principal);
      setBrowserStatuses(brStatusRes.statuses);
      setEngagements(state.engagements);
      setMachines(state.machines);
      setSessions(state.sessions);
      setApprovals(state.approvals);
      const current = activeEngagementIdRef.current;
      if (!current || !state.engagements.some((e) => e.id === current)) {
        // No selection yet, or the URL named an engagement this token can't see / that was deleted.
        setActiveEngagementId(state.engagements[0]?.id ?? null);
      }
      setInitialStateLoaded(true);
      setLastSyncedAt(new Date().toISOString());
      setAuthError(null);
    } catch (err) {
      if (err instanceof Error && err.message === "UNAUTHORIZED") {
        clearAuthToken();
        setTokenReady(false);
        setAuthError("Invalid or expired operator token.");
      } else {
        setInitialLoadError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  useEffect(() => {
    if (!tokenReady) return;
    void loadInitialState();

    const wsUrl = buildWsUrl();
    if (!wsUrl) {
      setWsState("disconnected");
      return;
    }
    let ws: WebSocket | null = null;
    let closed = false;
    let hasConnectedOnce = false;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      setWsState(hasConnectedOnce ? "reconnecting" : "connecting");
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        if (closed) return;
        const wasReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        attempt = 0;
        setReconnectAttempt(0);
        setWsState("live");
        setLastSyncedAt(new Date().toISOString());
        if (wasReconnect) {
          void loadInitialState();
          if (activeEngagementIdRef.current) {
            void refreshEngagementSnapshot(activeEngagementIdRef.current);
          }
        }
      };
      ws.onmessage = (ev) => {
        setLastSyncedAt(new Date().toISOString());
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
          setBrowserContexts((prev) => prev.filter((c) => c.engagementId !== event.engagementId));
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
        } else if (event.type === "activity.created") {
          setActivityLive(event.event);
        } else if (event.type === "orchestration.event") {
          setSnapshot((prev) => {
            if (!prev || prev.engagement.id !== event.event.engagementId) return prev;
            if (prev.orchestrationEvents.some((x) => x.id === event.event.id)) return prev;
            return {
              ...prev,
              orchestrationEvents: [...prev.orchestrationEvents, event.event].slice(-80),
            };
          });
        } else if (event.type === "browser.context.updated") {
          setBrowserContexts((prev) => {
            const exists = prev.some((c) => c.contextId === event.context.contextId);
            return exists
              ? prev.map((c) => (c.contextId === event.context.contextId ? event.context : c))
              : [event.context, ...prev];
          });
        } else if (event.type === "browser.context.closed") {
          setBrowserContexts((prev) => prev.filter((c) => c.contextId !== event.contextId));
        } else if (event.type === "browser.runtime.updated") {
          setBrowserStatuses((prev) => {
            const exists = prev.some((s) => s.machineId === event.status.machineId);
            return exists
              ? prev.map((s) => (s.machineId === event.status.machineId ? event.status : s))
              : [...prev, event.status];
          });
        }
      };
      ws.onclose = () => {
        if (closed) return;
        attempt += 1;
        setReconnectAttempt(attempt);
        setWsState("reconnecting");
        const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4));
        reconnectTimer = setTimeout(connect, delayMs);
      };
    };

    wsReconnectRef.current = () => {
      if (closed) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        ws?.close();
      } catch {
        // ignore close error on reconnect
      }
      connect();
    };

    connect();
    return () => {
      closed = true;
      wsReconnectRef.current = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [tokenReady, loadInitialState, refreshEngagementSnapshot]);

  useEffect(() => {
    if (wsState === "live") return;
    const id = setInterval(() => setStaleNowTick(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [wsState]);

  useEffect(() => {
    if (!showCreateEng && !showEditEng && !showDeleteEng && !engMenuOpen && !mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowCreateEng(false);
        setShowEditEng(false);
        setShowDeleteEng(false);
        setEngMenuOpen(false);
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showCreateEng, showEditEng, showDeleteEng, engMenuOpen, mobileMenuOpen]);

  useEffect(() => {
    if (!tokenReady || !activeEngagementId) {
      setSnapshot(null);
      setSnapshotLoading(false);
      setSnapshotError(null);
      setChainValid(null);
      setEvidenceBrokenAtId(null);
      snapshotEngagementRef.current = null;
      return;
    }
    if (snapshotEngagementRef.current !== activeEngagementId) {
      // Switching engagements: never show the previous engagement's snapshot or chain verdict.
      snapshotEngagementRef.current = activeEngagementId;
      setSnapshot(null);
      setSnapshotError(null);
      setChainValid(null);
      setEvidenceBrokenAtId(null);
    }
    void refreshEngagementSnapshot(activeEngagementId);
    if (pendingUrlSessionRef.current) return; // resolved once sessions load (below)
    const firstSes = sessions.find((s) => s.engagementId === activeEngagementId);
    if (firstSes) setActiveSessionId(firstSes.id);
    else setActiveSessionId(null);
  }, [tokenReady, activeEngagementId, refreshEngagementSnapshot]);

  // Restore the session named in the URL once sessions arrive; otherwise default to the engagement's first session.
  useEffect(() => {
    if (!activeEngagementId || !initialStateLoaded) return;
    const pending = pendingUrlSessionRef.current;
    if (pending) {
      pendingUrlSessionRef.current = null;
      const match = sessions.find((s) => s.id === pending && s.engagementId === activeEngagementId);
      if (match) {
        setActiveSessionId(match.id);
        return;
      }
    }
    if (!activeSessionIdRef.current) {
      const first = sessions.find((s) => s.engagementId === activeEngagementId);
      if (first) setActiveSessionId(first.id);
    }
  }, [sessions, activeEngagementId, initialStateLoaded]);

  // Mirror navigation state into the URL (replaceState: no history spam), preserving unrelated params.
  useEffect(() => {
    if (!tokenReady || !initialStateLoaded || typeof window === "undefined") return;
    const onFindings = activeTab === "findings";
    const nextSearch = applyNavParams(window.location.search, {
      engagementId: activeEngagementId ?? undefined,
      tab: activeTab,
      sessionId: activeSessionId ?? undefined,
      findingId: onFindings ? (findingsView.findingId ?? undefined) : undefined,
      findingReview: onFindings ? findingsView.reviewState : undefined,
      findingSeverity: onFindings ? findingsView.severity : undefined,
      findingStatus: onFindings ? findingsView.status : undefined,
      findingQuery: onFindings ? findingsView.q : undefined,
      assetFilter: activeTab === "scope" ? scopeAssetFilter : undefined,
      opsFilter: activeTab === "ops" ? opsSessionFilter : undefined,
      onlyRemaining: activeTab === "methodology" ? methodologyOnlyRemaining : undefined,
      activityQuery: activeTab === "activity" ? activityFilters.query : undefined,
      activityType: activeTab === "activity" ? activityFilters.group : undefined,
    });
    if (nextSearch !== window.location.search) {
      window.history.replaceState(
        window.history.state,
        document.title,
        `${window.location.pathname}${nextSearch}${window.location.hash}`,
      );
    }
  }, [
    tokenReady,
    initialStateLoaded,
    activeEngagementId,
    activeTab,
    activeSessionId,
    findingsView,
    scopeAssetFilter,
    opsSessionFilter,
    methodologyOnlyRemaining,
    activityFilters,
  ]);

  useEffect(() => {
    if (!tokenReady || !activeSessionId) {
      setSessionMessages([]);
      setSessionMessagesError(null);
      setSessionMessagesLoading(false);
      return;
    }
    let active = true;
    // Clear immediately so the previous session's transcript never flashes in the pane.
    setSessionMessages([]);
    setSessionMessagesError(null);
    setSessionMessagesLoading(true);
    apiFetch<{ messages: SessionMessage[] }>(`/api/sessions/${activeSessionId}/messages`)
      .then((r) => {
        if (active) setSessionMessages(r.messages);
      })
      .catch((err) => {
        if (active) setSessionMessagesError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setSessionMessagesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tokenReady, activeSessionId, sessionMessagesReload]);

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
    adoptEngagement(res.engagement);
    setShowCreateEng(false);
    setNewEngName("");
    setNewEngTarget("");
    setNewEngOut("");
  }

  function adoptEngagement(eng: Engagement) {
    setEngagements((prev) => (prev.some((x) => x.id === eng.id) ? prev : [eng, ...prev]));
    setActiveEngagementId(eng.id);
  }

  async function loadSampleEngagement() {
    setSampleBusy(true);
    setSampleError(null);
    try {
      const res = await apiFetch<{ engagement: Engagement }>("/api/engagements/sample", { method: "POST" });
      adoptEngagement(res.engagement);
      setActiveTab("dashboard");
    } catch (err) {
      setSampleError(err instanceof Error ? err.message : String(err));
    } finally {
      setSampleBusy(false);
    }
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

  // Declared before the token gate so the modal/drawer hooks below always run in the same order.
  const activeEngagement =
    snapshot?.engagement ?? engagements.find((e) => e.id === activeEngagementId) ?? null;

  useModalFocus(showCreateEng, createEngRef);
  useModalFocus(showEditEng && Boolean(activeEngagement), editEngRef);
  useModalFocus(showDeleteEng && Boolean(activeEngagement), deleteEngRef);
  useModalFocus(mobileMenuOpen, mobileNavRef, () => setMobileMenuOpen(false));

  if (!tokenReady) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas p-4">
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

  const activePendingApprovals = approvals.filter(
    (a) => a.status === "pending" && (!activeEngagementId || a.engagementId === activeEngagementId),
  );
  const otherPendingCount = approvals.filter(
    (a) => a.status === "pending" && Boolean(activeEngagementId) && a.engagementId !== activeEngagementId,
  ).length;

  const isReadOnly = principal?.role === "viewer";
  const isAdmin = principal?.role === "admin";
  const canDeleteEngagement = !principal?.engagementId && !isReadOnly;
  // Install-wide actions (machine probe, browser runtime install, sample seeding)
  // need an unscoped token (#133, #195).
  const canManageInstall = !principal?.engagementId;
  const isStale =
    wsState !== "live" &&
    lastSyncedAt !== null &&
    staleNowTick - Date.parse(lastSyncedAt) > 30_000;

  const wsBadge =
    wsState === "live"
      ? { dot: "bg-accent", label: "Live", textClass: "text-accent-ink" }
      : wsState === "connecting"
        ? { dot: "bg-info animate-pulse", label: "Connecting...", textClass: "text-info" }
        : wsState === "reconnecting"
          ? { dot: "bg-warn animate-pulse", label: "Reconnecting...", textClass: "text-warn" }
          : { dot: "bg-danger", label: "Disconnected", textClass: "text-danger" };

  function openApprovals(approvalId?: string) {
    setHighlightApprovalId(approvalId ?? null);
    setDrawerOpen(true);
  }

  function handleNavigate(intent: NavIntent) {
    setActiveTab(intent.tab);
    setMobileMenuOpen(false);
    if (intent.tab === "ops") {
      if (intent.sessionId) setActiveSessionId(intent.sessionId);
      setOpsSessionFilter(intent.filter ?? "all");
    } else if (intent.tab === "scope") {
      setScopeAssetFilter(intent.assetFilter ?? "all");
    } else if (intent.tab === "findings") {
      if (intent.findingId !== undefined || intent.filter !== undefined) {
        setFindingsInitialId(intent.findingId ?? null);
        setFindingsInitialFilter(intent.filter);
      } else {
        // Plain tab switch: come back to the selection and filters the operator left.
        setFindingsInitialId(findingsView.findingId);
        setFindingsInitialFilter({
          reviewState: findingsView.reviewState,
          severity: findingsView.severity,
          status: findingsView.status,
          q: findingsView.q,
          exactSeverity: true,
        });
      }
    } else if (intent.tab === "activity") {
      if (intent.query !== undefined || intent.type !== undefined) {
        setActivityFilters({ query: intent.query ?? "", group: intent.type ?? "" });
      }
    } else if (intent.tab === "methodology") {
      setMethodologyOnlyRemaining(Boolean(intent.onlyRemaining));
    } else if (intent.tab === "machines") {
      setMachinesHighlightId(intent.highlightMachineId ?? null);
    } else if (intent.tab === "browser") {
      setBrowserInitialContextId(intent.contextId ?? null);
    }
  }

  const workspaceNav: Array<{ id: NavTab; label: string; icon: typeof Terminal; badge?: number }> = [
    { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
    { id: "ops", label: "Ops Console", icon: Terminal, badge: sessions.filter((s) => s.status === "working").length || undefined },
    {
      id: "browser",
      label: "Browser",
      icon: Monitor,
      badge: activeEngagement
        ? browserContexts.filter((c) => c.engagementId === activeEngagement.id).length || undefined
        : undefined,
    },
    { id: "activity", label: "Activity", icon: History },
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
        type="button"
        onClick={() => handleNavigate({ tab: item.id })}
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

  const machinesView = (
    <MachinesView
      machines={machines}
      isAdmin={isAdmin && canManageInstall}
      readOnly={isReadOnly}
      canManageInstall={canManageInstall}
      highlightMachineId={machinesHighlightId}
      onMachineUpdated={(m) =>
        setMachines((prev) =>
          prev.some((x) => x.id === m.id) ? prev.map((x) => (x.id === m.id ? m : x)) : [...prev, m],
        )
      }
      onMachineDeleted={(id) => setMachines((prev) => prev.filter((m) => m.id !== id))}
    />
  );
  const tailscaleView = <AccessTailscaleView engagements={engagements} principal={principal} />;

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink lg:flex-row">
      {/* Mobile nav scrim: click-away closes the drawer; Escape is handled by useModalFocus. */}
      {mobileMenuOpen && (
        <div
          aria-hidden="true"
          onClick={() => setMobileMenuOpen(false)}
          className="fixed inset-0 z-40 bg-black/45 backdrop-blur-xs lg:hidden"
        />
      )}
      {/* Sidebar */}
      <aside
        ref={mobileNavRef}
        aria-label="Primary navigation"
        className={`${
          mobileMenuOpen ? "fixed inset-y-0 left-0 z-50 flex shadow-2xl" : "hidden"
        } w-64 max-w-[85vw] shrink-0 flex-col border-r border-border bg-sidebar lg:static lg:flex lg:max-w-none lg:shadow-none`}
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
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden text-ink-muted hover:text-ink"
          >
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
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setShowSetupWizard(true);
                    }}
                    title="New Engagement"
                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold text-accent hover:bg-accent-surface"
                  >
                    <Plus className="h-3 w-3" /> New
                  </button>
                  {activeEngagement && (
                    <button
                      type="button"
                      aria-label="Edit or delete engagement"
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
                setActiveSessionId(null);
                setFindingsInitialId(null);
                setFindingsView({ findingId: null });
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

        {/* Footer: Approvals, User, Connection & Theme toggle */}
        <div className="border-t border-border p-3 space-y-2">
          <button
            type="button"
            onClick={() => openApprovals()}
            className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-xs font-semibold transition ${
              activePendingApprovals.length > 0
                ? "border-warn/40 bg-warn-surface text-warn"
                : "border-border bg-surface text-ink-2 hover:bg-surface-hover"
            }`}
          >
            <span>Approval Queue</span>
            <span className="font-mono">
              {activePendingApprovals.length}
              {otherPendingCount > 0 ? ` (+${otherPendingCount})` : ""}
            </span>
          </button>

          <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
            {principal ? (
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-2">
                <span className="truncate font-medium">{principal.label}</span>
                <span className="rounded border border-border-soft bg-surface px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-ink-muted">
                  {principal.role}
                </span>
              </div>
            ) : (
              <span className="text-[11px] text-ink-muted">Connected</span>
            )}

            <div className="flex shrink-0 items-center gap-1.5">
              <span
                title={lastSyncedAt ? `Last synced ${new Date(lastSyncedAt).toLocaleTimeString()}` : wsBadge.label}
                className={`inline-flex items-center gap-1 rounded-md border border-border-soft bg-surface px-1.5 py-1 font-mono text-[10px] font-semibold ${wsBadge.textClass}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${wsBadge.dot}`} />
                {wsBadge.label}
              </span>
              <button
                type="button"
                aria-label="Toggle theme"
                onClick={toggleQuickTheme}
                title={effectiveTheme === "dark" ? "Switch to Paper Light" : "Switch to Warm Ink Dark"}
                className="rounded-md border border-border bg-surface p-1.5 text-ink-2 hover:bg-surface-hover hover:text-ink"
              >
                {effectiveTheme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Mobile Top Bar */}
        <header className="flex items-center justify-between gap-2 border-b border-border bg-sidebar px-4 py-2.5 lg:hidden">
          <button
            type="button"
            aria-label="Open navigation menu"
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen(true)}
            className="text-ink-2"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-bold tracking-wide text-ink">
              {activeEngagement ? activeEngagement.name : "Riftor"}
            </span>
            {isReadOnly && (
              <span className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 text-[9.5px] font-semibold text-ink-2">
                Read-only
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => openApprovals()}
            className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-semibold ${
              activePendingApprovals.length > 0
                ? "bg-warn-surface text-warn"
                : "border border-border bg-surface text-ink-2"
            }`}
          >
            Approvals ({activePendingApprovals.length})
          </button>
        </header>

        {(wsState === "reconnecting" || wsState === "disconnected") && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-warn/30 bg-warn-surface px-4 py-2 text-xs text-warn"
          >
            <div className="flex min-w-0 items-center gap-2">
              <WifiOff className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {wsState === "reconnecting"
                  ? `Live connection lost — reconnecting (attempt ${reconnectAttempt}).`
                  : "Live connection disconnected."}
                {isStale ? " Displayed state may be stale." : ""}
              </span>
            </div>
            <button
              type="button"
              onClick={() => wsReconnectRef.current?.()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-warn/40 bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-surface-hover"
            >
              <RefreshCw className="h-3 w-3" />
              Reconnect now
            </button>
          </div>
        )}

        <TelemetryNoticeBanner isAdmin={isAdmin && !principal?.engagementId} onOpenSettings={() => setActiveTab("settings")} />

        {activePendingApprovals.length > 0 && (
          <div className="flex items-center justify-between gap-3 border-b border-warn/30 bg-warn-surface px-4 py-2 text-xs text-warn">
            <span className="min-w-0 truncate">
              <strong>{activePendingApprovals.length} approval gate(s)</strong> waiting:{" "}
              {activePendingApprovals[0]?.title}
              {otherPendingCount > 0 ? ` (+${otherPendingCount} in other engagements)` : ""}
            </span>
            <button
              type="button"
              onClick={() => openApprovals(activePendingApprovals[0]?.id)}
              className="shrink-0 rounded-md bg-warn px-3 py-1 text-xs font-semibold text-white hover:opacity-90"
            >
              {isReadOnly ? "View Gate" : "Review Now"}
            </button>
          </div>
        )}

        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-4 lg:p-6">
          {initialLoadError && (initialStateLoaded || activeEngagement) && (
            <div
              role="alert"
              className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger-surface px-4 py-2.5 text-xs text-danger"
            >
              <span className="min-w-0 break-words">Could not load workspace state: {initialLoadError}</span>
              <button
                type="button"
                onClick={() => void loadInitialState()}
                className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
              >
                Retry
              </button>
            </div>
          )}
          <Suspense fallback={<TabFallback />}>
            {!activeEngagement && activeTab === "machines" ? (
            machinesView
          ) : !activeEngagement && activeTab === "tailscale" ? (
            tailscaleView
          ) : !activeEngagement && activeTab === "settings" ? (
            <SettingsView
              engagement={null}
              findings={[]}
              isAdmin={isAdmin}
              canImport={canDeleteEngagement}
              canAccessCaido={canManageInstall}
              readOnly={isReadOnly}
              themeMode={themeMode}
              onThemeChange={changeTheme}
              onEngagementImported={(eng) => {
                adoptEngagement(eng);
                setActiveTab("dashboard");
              }}
            />
          ) : !activeEngagement && !initialStateLoaded ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-ink-muted">
              {initialLoadError ? (
                <>
                  <p className="max-w-md break-words text-danger">
                    Could not load workspace state: {initialLoadError}
                  </p>
                  <button
                    type="button"
                    onClick={() => void loadInitialState()}
                    className="rounded-lg border border-border bg-surface px-3 py-1.5 font-semibold text-ink hover:bg-surface-hover"
                  >
                    Retry
                  </button>
                </>
              ) : (
                <>
                  <RefreshCw className="h-5 w-5 animate-spin text-ink-muted" />
                  Loading workspace…
                </>
              )}
            </div>
          ) : !activeEngagement ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <Crosshair className="h-10 w-10 text-accent/70" />
              <h2 className="mt-3 text-base font-bold text-ink">Create Your First Engagement</h2>
              <p className="mt-1 max-w-md text-xs text-ink-muted">
                Define your authorized scope, enroll local or remote Tailscale/Kali nodes with{" "}
                <code>riftor node join</code>, and orchestrate <code>omp</code>/<code>pi</code> agents cleanly.
              </p>
              {!isReadOnly && (
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowSetupWizard(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
                  >
                    <WandSparkles className="h-4 w-4" />
                    Guided setup
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCreateEng(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-4 py-2 text-xs font-semibold text-ink hover:bg-surface-hover"
                  >
                    <Plus className="h-4 w-4" />
                    Quick create
                  </button>
                  {canManageInstall && (
                    <button
                      type="button"
                      onClick={() => void loadSampleEngagement()}
                      disabled={sampleBusy}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-4 py-2 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
                    >
                      <FlaskConical className="h-4 w-4" />
                      {sampleBusy ? "Loading sample..." : "Load sample engagement"}
                    </button>
                  )}
                </div>
              )}
              {!isReadOnly && canManageInstall && (
                <p className="mt-2 max-w-md text-[11px] text-ink-muted">
                  The sample uses synthetic data only, so you can explore findings review and redacted reports without
                  touching a real target.
                </p>
              )}
              {sampleError && (
                <p role="alert" className="mt-2 max-w-md break-words text-xs text-danger">
                  Could not load the sample engagement: {sampleError}
                </p>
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
                  orchestrationEvents={snapshot?.orchestrationEvents ?? []}
                  liveDeltas={liveDeltas}
                  approvals={approvals}
                  chainValid={chainValid}
                  brokenAtId={evidenceBrokenAtId}
                  snapshotLoading={snapshotLoading}
                  snapshotError={snapshotError}
                  onRetrySnapshot={() => void refreshEngagementSnapshot(activeEngagement.id)}
                  readOnly={isReadOnly}
                  onNavigateTab={handleNavigate}
                  onOpenSession={(sid) => {
                    setActiveSessionId(sid);
                    setActiveTab("ops");
                  }}
                  onSessionCreated={(s) =>
                    setSessions((prev) => (prev.some((x) => x.id === s.id) ? prev : [s, ...prev]))
                  }
                  onSessionUpdated={(s) =>
                    setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)))
                  }
                  onManageEngagement={() => openEditModal(activeEngagement)}
                  onOpenApprovals={openApprovals}
                />
              )}
              {activeTab === "ops" && (
                <OpsConsole
                  engagement={activeEngagement}
                  machines={machines}
                  sessions={sessions}
                  activeSessionId={activeSessionId}
                  messages={sessionMessages}
                  messagesLoading={sessionMessagesLoading}
                  messagesError={sessionMessagesError}
                  onRetryMessages={() => setSessionMessagesReload((n) => n + 1)}
                  liveDeltas={liveDeltas}
                  readOnly={isReadOnly}
                  initialSessionFilter={opsSessionFilter}
                  onSelectSession={setActiveSessionId}
                  onSessionCreated={(s) =>
                    setSessions((prev) => (prev.some((x) => x.id === s.id) ? prev : [s, ...prev]))
                  }
                  onSessionUpdated={(s) =>
                    setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)))
                  }
                  onOpenMachine={(machineId) =>
                    handleNavigate({ tab: "machines", highlightMachineId: machineId })
                  }
                />
              )}
              {activeTab === "browser" && (
                <BrowserView
                  key={activeEngagement.id}
                  engagement={activeEngagement}
                  machines={machines}
                  statuses={browserStatuses}
                  contexts={browserContexts}
                  readOnly={isReadOnly}
                  canManageInstall={canManageInstall}
                  initialContextId={browserInitialContextId}
                  onStatusesChange={setBrowserStatuses}
                  onContextUpserted={handleBrowserContextUpserted}
                  onContextsReplaced={handleBrowserContextsReplaced}
                  onContextClosed={handleBrowserContextClosed}
                  onEvidenceCreated={handleBrowserEvidenceCreated}
                />
              )}
              {activeTab === "activity" && (
                <ActivityView
                  key={activeEngagement.id}
                  engagement={activeEngagement}
                  sessions={sessions}
                  machines={machines}
                  liveEvent={activityLive}
                  initialQuery={activityFilters.query}
                  initialGroup={activityFilters.group}
                  onFiltersChange={(f) =>
                    setActivityFilters((prev) => (prev.query === f.query && prev.group === f.group ? prev : f))
                  }
                  onNavigate={handleNavigate}
                  onOpenApproval={openApprovals}
                />
              )}
              {(activeTab === "scope" || activeTab === "findings" || activeTab === "methodology") &&
                !snapshot &&
                (snapshotLoading ? (
                  <div className="flex h-full items-center justify-center text-xs text-ink-muted">
                    Loading engagement state...
                  </div>
                ) : snapshotError ? (
                  <div
                    role="alert"
                    className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-danger"
                  >
                    <p className="max-w-md break-words">Could not load engagement state: {snapshotError}</p>
                    <button
                      type="button"
                      onClick={() => void refreshEngagementSnapshot(activeEngagement.id)}
                      className="rounded-lg border border-border bg-surface px-3 py-1.5 font-semibold text-ink hover:bg-surface-hover"
                    >
                      Retry
                    </button>
                  </div>
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-ink-muted">
                    No engagement state available yet.
                  </div>
                ))}
              {(activeTab === "scope" || activeTab === "findings" || activeTab === "methodology") &&
                snapshot &&
                snapshotError && (
                  <div
                    role="alert"
                    className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger-surface px-4 py-2.5 text-xs text-danger"
                  >
                    <span className="min-w-0 break-words">
                      Could not refresh engagement data: {snapshotError}. Showing the last loaded state.
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshEngagementSnapshot(activeEngagement.id)}
                      className="shrink-0 rounded-lg border border-danger/40 bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                    >
                      Retry
                    </button>
                  </div>
                )}
              {activeTab === "scope" && snapshot && (
                <ScopeAssetsView
                  key={activeEngagement.id}
                  engagement={activeEngagement}
                  assets={snapshot.assets}
                  exploration={snapshot.exploration}
                  readOnly={isReadOnly}
                  initialAssetFilter={scopeAssetFilter}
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
                  readOnly={isReadOnly}
                  initialFindingId={findingsInitialId}
                  initialFilter={findingsInitialFilter}
                  onViewStateChange={setFindingsView}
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
                  readOnly={isReadOnly}
                  initialOnlyRemaining={methodologyOnlyRemaining}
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
              {activeTab === "machines" && machinesView}
              {activeTab === "tailscale" && tailscaleView}
              {activeTab === "settings" && (
                <SettingsView
                  engagement={activeEngagement}
                  findings={snapshot?.findings ?? []}
                  isAdmin={isAdmin}
                  canImport={canDeleteEngagement}
                  canAccessCaido={canManageInstall}
                  readOnly={isReadOnly}
                  themeMode={themeMode}
                  onThemeChange={changeTheme}
                  onEngagementImported={(eng) => {
                    adoptEngagement(eng);
                    setActiveTab("dashboard");
                  }}
                />
              )}
            </>
          )}
          </Suspense>
        </main>
      </div>

      <ApprovalDrawer
        approvals={approvals}
        open={drawerOpen}
        readOnly={isReadOnly}
        canManageInstall={canManageInstall}
        highlightApprovalId={highlightApprovalId}
        activeEngagementId={activeEngagementId}
        onClose={() => setDrawerOpen(false)}
        onResolved={(apr) => setApprovals((prev) => prev.map((a) => (a.id === apr.id ? apr : a)))}
      />

      {showSetupWizard && !isReadOnly && (
        <Suspense fallback={null}>
          <SetupWizard
            machines={machines}
            onClose={() => setShowSetupWizard(false)}
            onQuickCreate={() => {
              setShowSetupWizard(false);
              setShowCreateEng(true);
            }}
            onOpenMachines={() => {
              setShowSetupWizard(false);
              handleNavigate({ tab: "machines" });
            }}
            onEngagementCreated={(eng) => {
              adoptEngagement(eng);
              setActiveTab("dashboard");
            }}
            onSessionCreated={(ses) => {
              setSessions((prev) => (prev.some((x) => x.id === ses.id) ? prev : [ses, ...prev]));
              setActiveSessionId(ses.id);
              setActiveTab("ops");
            }}
          />
        </Suspense>
      )}

      {/* Create Engagement Modal */}
      {showCreateEng && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={createEngRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-eng-title"
            onSubmit={createEngagement}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 id="create-eng-title" className="text-sm font-bold text-ink">Create Engagement</h3>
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
            ref={editEngRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-eng-title"
            onSubmit={saveEngagementEdits}
            className="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 id="edit-eng-title" className="text-sm font-bold text-ink">Edit Engagement</h3>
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
          <div
            ref={deleteEngRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-eng-title"
            className="w-full max-w-sm space-y-4 rounded-2xl border border-danger/30 bg-surface p-5 shadow-2xl"
          >
            <div>
              <h3 id="delete-eng-title" className="text-sm font-bold text-ink">Delete "{activeEngagement.name}"?</h3>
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
