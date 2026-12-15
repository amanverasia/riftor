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
  Finding,
  Machine,
  ServerWsEvent,
  SessionMessage,
} from "@riftor/contracts";
import {
  CheckSquare,
  Crosshair,
  FlaskConical,
  Globe,
  History,
  LayoutDashboard,
  Menu,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Share2,
  ShieldAlert,
  Sun,
  Terminal,
  WandSparkles,
  X,
} from "lucide-react";
import { apiFetch } from "./api.ts";
import { AuthBoundary } from "./components/AuthBoundary.tsx";
import { ApprovalDrawer } from "./components/ApprovalDrawer.tsx";
import { ConnectionBadge, ConnectionBanner } from "./components/ConnectionStatus.tsx";
import { DashboardView } from "./components/DashboardView.tsx";
import { EngagementMenu } from "./components/EngagementMenu.tsx";
import { CreateEngagementModal, DeleteEngagementModal, EditEngagementModal } from "./components/EngagementModals.tsx";
import { Modal } from "./components/Modal.tsx";
import type { FindingsFilter, NavIntent, NavTab } from "./lib/attentionQueue.ts";
import { LiveDeltaStore } from "./lib/liveDeltas.ts";
import { applyNavParams, parseNavParams, type NavUrlState } from "./lib/urlState.ts";
import { useLiveConnection } from "./lib/useLiveConnection.ts";
import { useTheme } from "./theme.ts";
import { TelemetryNoticeBanner, useTelemetrySettings } from "./components/TelemetrySettings.tsx";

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

/** Replace the item with the same id, or add it at the end. */
function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some((x) => x.id === item.id) ? items.map((x) => (x.id === item.id ? item : x)) : [...items, item];
}

/** Replace the item with the same id, or add it at the front. */
function upsertFirst<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some((x) => x.id === item.id) ? items.map((x) => (x.id === item.id ? item : x)) : [item, ...items];
}

export function App() {
  const theme = useTheme();
  return (
    <AuthBoundary>
      <Workspace {...theme} />
    </AuthBoundary>
  );
}

function Workspace({ themeMode, effectiveTheme, changeTheme }: ReturnType<typeof useTheme>) {
  // Read after the token bootstrap, which strips only `token` and keeps navigation params.
  const [initialUrl] = useState<NavUrlState>(() =>
    typeof window === "undefined" ? {} : parseNavParams(window.location.search),
  );
  const pendingUrlSessionRef = useRef<string | null>(initialUrl.sessionId ?? null);
  const [initialStateLoaded, setInitialStateLoaded] = useState(false);
  const [principal, setPrincipal] = useState<AuthPrincipal | null>(null);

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
  // Streaming output must not be state here: every token would render the whole workspace.
  const [liveDeltas] = useState(() => new LiveDeltaStore());
  const connection = useLiveConnection({ onEvent: applyServerEvent, onReconnect: resync });
  const { markSynced } = connection;

  const [activeTab, setActiveTab] = useState<NavTab>(initialUrl.tab ?? "dashboard");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [highlightApprovalId, setHighlightApprovalId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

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
  const findingsViewRef = useRef(findingsView);
  findingsViewRef.current = findingsView;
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
  // Keeps the engagement it was opened for. The active one can change while a request runs.
  const [engagementDialog, setEngagementDialog] = useState<
    { kind: "create" } | { kind: "edit" | "delete"; engagement: Engagement } | null
  >(null);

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
        markSynced();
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
  }, [markSynced]);

  /** Change the loaded engagement's data. Ignored once another engagement is open. */
  const updateSnapshot = useCallback(
    (engagementId: string, update: (snapshot: EngagementSnapshot) => EngagementSnapshot) =>
      setSnapshot((prev) => (prev?.engagement.id === engagementId ? update(prev) : prev)),
    [],
  );

  const retrySnapshot = useCallback(() => {
    if (activeEngagementIdRef.current) void refreshEngagementSnapshot(activeEngagementIdRef.current);
  }, [refreshEngagementSnapshot]);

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

  const handleBrowserEvidenceCreated = useCallback(
    (ev: Evidence) =>
      updateSnapshot(ev.engagementId, (prev) => ({ ...prev, evidence: upsert(prev.evidence, ev) })),
    [updateSnapshot],
  );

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
      markSynced();
    } catch (err) {
      setInitialLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [markSynced]);

  useEffect(() => {
    void loadInitialState();
  }, [loadInitialState]);

  function resync() {
    void loadInitialState();
    retrySnapshot();
  }

  function applyServerEvent(event: ServerWsEvent) {
    switch (event.type) {
      case "snapshot":
        setEngagements(event.engagements);
        setMachines(event.machines);
        setSessions(event.sessions);
        setApprovals(event.approvals);
        liveDeltas.reconcile(event.sessions);
        break;
      case "engagement.updated":
        setEngagements((prev) => upsertFirst(prev, event.engagement));
        updateSnapshot(event.engagement.id, (prev) => ({ ...prev, engagement: event.engagement }));
        break;
      case "engagement.deleted":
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
        break;
      case "machine.updated":
        setMachines((prev) => upsert(prev, event.machine));
        break;
      case "session.updated":
        setSessions((prev) => upsertFirst(prev, event.session));
        liveDeltas.settle(event.session);
        break;
      case "session.delta":
        liveDeltas.append(event.sessionId, event.kind, event.delta);
        break;
      case "session.message":
        setSessionMessages((prev) => {
          if (prev.some((m) => m.id === event.message.id)) return prev;
          if (activeSessionIdRef.current && event.message.sessionId !== activeSessionIdRef.current) return prev;
          return [...prev, event.message];
        });
        // The finished message replaces its own stream.
        if (event.message.role === "assistant") liveDeltas.clear(event.message.sessionId);
        break;
      case "approval.created":
      case "approval.resolved":
        setApprovals((prev) => upsertFirst(prev, event.approval));
        break;
      case "finding.upserted":
        updateSnapshot(event.finding.engagementId, (prev) => ({ ...prev, findings: upsert(prev.findings, event.finding) }));
        break;
      case "finding.deleted":
        updateSnapshot(event.engagementId, (prev) => ({
          ...prev,
          findings: prev.findings.filter((f) => f.id !== event.findingId),
        }));
        break;
      case "asset.upserted":
        updateSnapshot(event.asset.engagementId, (prev) => ({ ...prev, assets: upsert(prev.assets, event.asset) }));
        break;
      case "exploration.upserted":
        updateSnapshot(event.node.engagementId, (prev) => ({ ...prev, exploration: upsert(prev.exploration, event.node) }));
        break;
      case "methodology.updated":
        updateSnapshot(event.item.engagementId, (prev) => ({
          ...prev,
          methodology: prev.methodology.map((m) => (m.id === event.item.id ? event.item : m)),
        }));
        break;
      case "evidence.created":
        // The view that captured it may have added it already.
        updateSnapshot(event.evidence.engagementId, (prev) => ({ ...prev, evidence: upsert(prev.evidence, event.evidence) }));
        break;
      case "activity.created":
        setActivityLive(event.event);
        break;
      case "orchestration.event":
        updateSnapshot(event.event.engagementId, (prev) =>
          prev.orchestrationEvents.some((x) => x.id === event.event.id)
            ? prev
            : { ...prev, orchestrationEvents: [...prev.orchestrationEvents, event.event].slice(-80) },
        );
        break;
      case "browser.context.updated":
        handleBrowserContextUpserted(event.context);
        break;
      case "browser.context.closed":
        handleBrowserContextClosed(event.contextId);
        break;
      case "browser.runtime.updated":
        setBrowserStatuses((prev) =>
          prev.some((s) => s.machineId === event.status.machineId)
            ? prev.map((s) => (s.machineId === event.status.machineId ? event.status : s))
            : [...prev, event.status],
        );
        break;
    }
  }

  useEffect(() => {
    if (!mobileMenuOpen) return;
    // At the lg breakpoint navigation becomes a permanent, non-modal sidebar.
    const desktop = window.matchMedia("(min-width: 64rem)");
    const closeOnDesktop = () => {
      if (desktop.matches) setMobileMenuOpen(false);
    };
    closeOnDesktop();
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [mobileMenuOpen]);

  useEffect(() => {
    if (!activeEngagementId) {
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
  }, [activeEngagementId, refreshEngagementSnapshot]);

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
    if (!initialStateLoaded || typeof window === "undefined") return;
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
    if (!activeSessionId) {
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
  }, [activeSessionId, sessionMessagesReload]);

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

  function saveEngagement(eng: Engagement) {
    setEngagements((prev) => prev.map((x) => (x.id === eng.id ? eng : x)));
    updateSnapshot(eng.id, (prev) => ({ ...prev, engagement: eng }));
  }

  const activeEngagement =
    snapshot?.engagement ?? engagements.find((e) => e.id === activeEngagementId) ?? null;

  const activePendingApprovals = approvals.filter(
    (a) => a.status === "pending" && (!activeEngagementId || a.engagementId === activeEngagementId),
  );
  const otherPendingCount = approvals.filter(
    (a) => a.status === "pending" && Boolean(activeEngagementId) && a.engagementId !== activeEngagementId,
  ).length;

  // Never show write controls before this sign-in's role has been confirmed.
  const isReadOnly = !principal || principal.role === "viewer";
  const isAdmin = principal?.role === "admin";
  const canDeleteEngagement = !principal?.engagementId && !isReadOnly;
  // Install-wide actions (machine probe, browser runtime install, sample seeding)
  // need an unscoped token (#133, #195).
  const canManageInstall = Boolean(principal && !principal.engagementId);
  const telemetry = useTelemetrySettings(isAdmin && canManageInstall, activeTab === "settings");
  const openApprovals = useCallback((approvalId?: string) => {
    setHighlightApprovalId(approvalId ?? null);
    setDrawerOpen(true);
  }, []);

  const handleNavigate = useCallback((intent: NavIntent) => {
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
        const { findingId, ...filter } = findingsViewRef.current;
        setFindingsInitialId(findingId);
        setFindingsInitialFilter({ ...filter, exactSeverity: true });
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
  }, []);

  const openSession = useCallback((sessionId: string) => {
    setActiveSessionId(sessionId);
    setActiveTab("ops");
  }, []);
  const openMachine = useCallback(
    (machineId: string) => handleNavigate({ tab: "machines", highlightMachineId: machineId }),
    [handleNavigate],
  );
  // A live event may have added the session already, and it would be the newer copy.
  const addSession = useCallback(
    (session: AgentSession) => setSessions((prev) => (prev.some((x) => x.id === session.id) ? prev : [session, ...prev])),
    [],
  );
  const replaceSession = useCallback(
    (session: AgentSession) => setSessions((prev) => prev.map((x) => (x.id === session.id ? session : x))),
    [],
  );
  const retryMessages = useCallback(() => setSessionMessagesReload((n) => n + 1), []);
  const openEditEngagement = useCallback(() => {
    if (activeEngagement) setEngagementDialog({ kind: "edit", engagement: activeEngagement });
  }, [activeEngagement]);
  const upsertFinding = useCallback(
    (finding: Finding) =>
      updateSnapshot(finding.engagementId, (prev) => ({ ...prev, findings: upsert(prev.findings, finding) })),
    [updateSnapshot],
  );
  const removeFinding = useCallback(
    (findingId: string) =>
      setSnapshot((prev) => (prev ? { ...prev, findings: prev.findings.filter((f) => f.id !== findingId) } : prev)),
    [],
  );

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
        aria-current={active ? "page" : undefined}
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
      onMachineUpdated={(m) => setMachines((prev) => upsert(prev, m))}
      onMachineDeleted={(id) => setMachines((prev) => prev.filter((m) => m.id !== id))}
    />
  );
  const tailscaleView = <AccessTailscaleView engagements={engagements} principal={principal} />;

  function renderSidebar() {
    return (
      <aside
        aria-label="Primary navigation"
        className={`${
          mobileMenuOpen ? "flex shadow-2xl" : "hidden lg:flex"
        } w-64 max-w-[85vw] shrink-0 flex-col border-r border-border bg-sidebar lg:max-w-none`}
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
              <label htmlFor="engagement-switcher" className="text-[10px] font-bold uppercase tracking-wider text-ink-muted">
                Engagement
              </label>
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
                    <EngagementMenu
                      key={activeEngagement.id}
                      onEdit={openEditEngagement}
                      onDelete={
                        canDeleteEngagement
                          ? () => setEngagementDialog({ kind: "delete", engagement: activeEngagement })
                          : undefined
                      }
                    />
                  )}
                </div>
              )}
            </div>

            <select
              id="engagement-switcher"
              value={activeEngagementId ?? ""}
              onChange={(e) => {
                setActiveEngagementId(e.target.value);
                setActiveSessionId(null);
                setFindingsInitialId(null);
                setFindingsView({ findingId: null });
              }}
              className="w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs font-semibold text-ink"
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
              <ConnectionBadge connection={connection} />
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
    );
  }

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink lg:flex-row">
      {mobileMenuOpen ? (
        <Modal aria-label="Navigation" placement="left" dismissOnBackdrop onDismiss={() => setMobileMenuOpen(false)}>
          {renderSidebar()}
        </Modal>
      ) : renderSidebar()}

      {/* Main Content */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Mobile Top Bar */}
        <header className="flex items-center justify-between gap-2 border-b border-border bg-sidebar px-4 py-2.5 lg:hidden">
          <button
            type="button"
            aria-label="Open navigation menu"
            aria-haspopup="dialog"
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

        <ConnectionBanner connection={connection} />

        <TelemetryNoticeBanner telemetry={telemetry} onOpenSettings={() => setActiveTab("settings")} />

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
              telemetry={telemetry}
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
                    onClick={() => setEngagementDialog({ kind: "create" })}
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
                  liveDeltas={liveDeltas}
                  approvals={approvals}
                  chainValid={chainValid}
                  brokenAtId={evidenceBrokenAtId}
                  snapshotLoading={snapshotLoading}
                  snapshotError={snapshotError}
                  onRetrySnapshot={retrySnapshot}
                  readOnly={isReadOnly}
                  onNavigateTab={handleNavigate}
                  onOpenSession={openSession}
                  onSessionCreated={addSession}
                  onSessionUpdated={replaceSession}
                  onManageEngagement={openEditEngagement}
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
                  onRetryMessages={retryMessages}
                  liveDeltas={liveDeltas}
                  readOnly={isReadOnly}
                  initialSessionFilter={opsSessionFilter}
                  onSelectSession={setActiveSessionId}
                  onSessionCreated={addSession}
                  onSessionUpdated={replaceSession}
                  onOpenMachine={openMachine}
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
                      onClick={retrySnapshot}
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
                      onClick={retrySnapshot}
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
                  onUpdated={saveEngagement}
                  onAssetUpdated={(asset) =>
                    updateSnapshot(asset.engagementId, (prev) => ({ ...prev, assets: upsert(prev.assets, asset) }))
                  }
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
                  onFindingUpserted={upsertFinding}
                  onFindingDeleted={removeFinding}
                />
              )}
              {activeTab === "methodology" && snapshot && (
                <MethodologyView
                  engagement={activeEngagement}
                  items={snapshot.methodology}
                  readOnly={isReadOnly}
                  initialOnlyRemaining={methodologyOnlyRemaining}
                  onUpdated={(item) =>
                    updateSnapshot(item.engagementId, (prev) => ({ ...prev, methodology: upsert(prev.methodology, item) }))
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
                  telemetry={telemetry}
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
              setEngagementDialog({ kind: "create" });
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
              addSession(ses);
              openSession(ses.id);
            }}
          />
        </Suspense>
      )}

      {engagementDialog?.kind === "create" && (
        <CreateEngagementModal onCreated={adoptEngagement} onClose={() => setEngagementDialog(null)} />
      )}
      {engagementDialog?.kind === "edit" && (
        <EditEngagementModal
          engagement={engagementDialog.engagement}
          onSaved={saveEngagement}
          onDelete={
            canDeleteEngagement
              ? () => setEngagementDialog({ kind: "delete", engagement: engagementDialog.engagement })
              : undefined
          }
          onClose={() => setEngagementDialog(null)}
        />
      )}
      {engagementDialog?.kind === "delete" && (
        <DeleteEngagementModal
          engagement={engagementDialog.engagement}
          onDeleted={(engagementId) => applyServerEvent({ type: "engagement.deleted", engagementId })}
          onClose={() => setEngagementDialog(null)}
        />
      )}
    </div>
  );
}
