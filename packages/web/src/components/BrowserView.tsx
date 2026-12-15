import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BrowserContextSummary,
  BrowserFramePayload,
  BrowserInputEvent,
  BrowserProfileMeta,
  BrowserRuntimeStatus,
  Engagement,
  EvidenceSummary,
  Machine,
} from "@riftor/contracts";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Download,
  Globe,
  KeyRound,
  Monitor,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { apiFetch } from "../api.ts";
import { formatElapsed } from "../lib/attentionQueue.ts";
import { InputQueue, repeatWhileVisible, sameBrowserContext } from "../lib/browserMirror.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

interface Props {
  engagement: Engagement;
  machines: Machine[];
  statuses: BrowserRuntimeStatus[];
  contexts: BrowserContextSummary[];
  readOnly: boolean;
  /** False for engagement-scoped tokens: installing the browser runtime is install-wide (#195). */
  canManageInstall?: boolean;
  initialContextId?: string | null;
  onStatusesChange: (statuses: BrowserRuntimeStatus[]) => void;
  onContextUpserted: (ctx: BrowserContextSummary) => void;
  onContextsReplaced: (engagementId: string, contexts: BrowserContextSummary[]) => void;
  onContextClosed: (contextId: string) => void;
  onEvidenceCreated?: (ev: EvidenceSummary) => void;
}

const FRAME_INTERVAL_MS = 1000;

const RUNTIME_BADGE: Record<
  BrowserRuntimeStatus["state"],
  { dot: string; label: string; pillClass: string }
> = {
  available: {
    dot: "bg-accent",
    label: "Available",
    pillClass: "border-accent/30 bg-accent-surface text-accent-ink",
  },
  not_installed: {
    dot: "bg-warn",
    label: "Not installed",
    pillClass: "border-warn/30 bg-warn-surface text-warn",
  },
  installing: {
    dot: "bg-info animate-pulse",
    label: "Installing...",
    pillClass: "border-info/30 bg-info-surface text-info",
  },
  error: {
    dot: "bg-danger",
    label: "Error",
    pillClass: "border-danger/30 bg-danger-surface text-danger",
  },
};

export function BrowserView({
  engagement,
  machines,
  statuses,
  contexts,
  readOnly,
  canManageInstall = true,
  initialContextId,
  onStatusesChange,
  onContextUpserted,
  onContextsReplaced,
  onContextClosed,
  onEvidenceCreated,
}: Props) {
  const callbacksRef = useRef({
    onStatusesChange,
    onContextUpserted,
    onContextsReplaced,
    onContextClosed,
    onEvidenceCreated,
  });
  callbacksRef.current = {
    onStatusesChange,
    onContextUpserted,
    onContextsReplaced,
    onContextClosed,
    onEvidenceCreated,
  };

  const eligibleMachines = useMemo(
    () => machines.filter((m) => m.kind === "local" || m.kind === "remote_daemon"),
    [machines],
  );

  const [selectedMachineId, setSelectedMachineId] = useState<string>(
    () => eligibleMachines[0]?.id ?? "mch_local",
  );
  const [selectedContextId, setSelectedContextId] = useState<string | null>(initialContextId ?? null);
  const [profiles, setProfiles] = useState<BrowserProfileMeta[]>([]);
  const [frame, setFrame] = useState<BrowserFramePayload | null>(null);
  const [mirrorPaused, setMirrorPaused] = useState(false);

  const [installBusy, setInstallBusy] = useState(false);
  const [launchBusy, setLaunchBusy] = useState(false);
  const [inputBusy, setInputBusy] = useState(false);
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);

  const [launchUrl, setLaunchUrl] = useState("");
  const [launchProfile, setLaunchProfile] = useState("");
  const [launchLabel, setLaunchLabel] = useState("");
  const [urlBar, setUrlBar] = useState("");
  const [textInput, setTextInput] = useState("");
  const [newProfileName, setNewProfileName] = useState("");

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [confirmCloseContext, setConfirmCloseContext] = useState(false);
  const [confirmDeleteProfile, setConfirmDeleteProfile] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const viewportCanvasRef = useRef<HTMLDivElement>(null);
  const mirrorToggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (eligibleMachines.length === 0) return;
    if (!eligibleMachines.some((m) => m.id === selectedMachineId)) {
      setSelectedMachineId(eligibleMachines[0]!.id);
    }
  }, [eligibleMachines, selectedMachineId]);

  const engagementContexts = useMemo(
    () => contexts.filter((c) => c.engagementId === engagement.id),
    [contexts, engagement.id],
  );
  const sessionContexts = useMemo(
    () => engagementContexts.filter((c) => c.kind === "session"),
    [engagementContexts],
  );
  const interactiveContexts = useMemo(
    () => engagementContexts.filter((c) => c.kind === "interactive"),
    [engagementContexts],
  );

  // A deep link picks its context once, as soon as that context is listed. After
  // that the choice is the operator's, however often the list changes.
  const linkedContextId = useRef(initialContextId ?? null);
  useEffect(() => {
    linkedContextId.current = initialContextId ?? null;
  }, [initialContextId]);
  useEffect(() => {
    const listed = (contextId: string | null) => engagementContexts.some((c) => c.contextId === contextId);
    if (listed(linkedContextId.current)) {
      setSelectedContextId(linkedContextId.current);
      linkedContextId.current = null;
    } else if (!listed(selectedContextId)) {
      setSelectedContextId(engagementContexts[0]?.contextId ?? null);
    }
  }, [initialContextId, engagementContexts, selectedContextId]);

  function selectContext(contextId: string) {
    linkedContextId.current = null;
    setSelectedContextId(contextId);
  }

  const activeContext = useMemo(
    () => engagementContexts.find((c) => c.contextId === selectedContextId) ?? null,
    [engagementContexts, selectedContextId],
  );

  useEffect(() => {
    setUrlBar(activeContext?.url || "");
  }, [activeContext?.contextId, activeContext?.url]);

  const refreshStatusAndLists = useCallback(async () => {
    try {
      const [statusRes, ctxRes, profRes] = await Promise.all([
        apiFetch<{ statuses: BrowserRuntimeStatus[] }>("/api/browser/status"),
        apiFetch<{ contexts: BrowserContextSummary[] }>(`/api/engagements/${engagement.id}/browser/contexts`),
        apiFetch<{ profiles: BrowserProfileMeta[] }>(`/api/engagements/${engagement.id}/browser/profiles`),
      ]);
      callbacksRef.current.onStatusesChange(statusRes.statuses);
      callbacksRef.current.onContextsReplaced(engagement.id, ctxRes.contexts);
      setProfiles(profRes.profiles);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [engagement.id]);

  useEffect(() => {
    void refreshStatusAndLists();
  }, [refreshStatusAndLists]);

  const contextsRef = useRef(contexts);
  contextsRef.current = contexts;
  /** Tell the app about a context only when something it shows has changed. */
  const reportContext = useCallback((next: BrowserContextSummary) => {
    if (!sameBrowserContext(contextsRef.current.find((c) => c.contextId === next.contextId), next)) {
      callbacksRef.current.onContextUpserted(next);
    }
  }, []);

  const activeContextId = activeContext?.contextId ?? null;
  const mirrorRef = useRef<ReturnType<typeof repeatWhileVisible> | null>(null);

  useEffect(() => {
    setFrame(null);
  }, [activeContextId]);

  useEffect(() => {
    if (!activeContextId || mirrorPaused) return;
    const path = `/api/engagements/${engagement.id}/browser/contexts/${encodeURIComponent(activeContextId)}/frame?format=json`;
    const mirror = repeatWhileVisible(async (signal) => {
      const res = await apiFetch<{ context: BrowserContextSummary; frame: BrowserFramePayload | null }>(path, { signal });
      if (signal.aborted) return;
      reportContext(res.context);
      const next = res.frame;
      if (next) setFrame((prev) => (prev?.seq === next.seq ? prev : next));
    }, FRAME_INTERVAL_MS);
    mirrorRef.current = mirror;
    return () => {
      mirrorRef.current = null;
      mirror.stop();
    };
  }, [engagement.id, activeContextId, mirrorPaused, reportContext]);

  const inputRef = useRef<InputQueue | null>(null);
  useEffect(() => {
    if (!activeContextId || readOnly) return;
    const path = `/api/engagements/${engagement.id}/browser/contexts/${encodeURIComponent(activeContextId)}/input`;
    const queue = new InputQueue({
      send: async (event) => {
        setErrorMsg(null);
        const res = await apiFetch<{ context: BrowserContextSummary }>(path, {
          method: "POST",
          body: JSON.stringify(
            event.type === "scroll"
              ? { ...event, deltaX: Math.round(event.deltaX), deltaY: Math.round(event.deltaY) }
              : event,
          ),
        });
        reportContext(res.context);
        mirrorRef.current?.now();
      },
      onError: (err) => setErrorMsg(err instanceof Error ? err.message : String(err)),
      onBusy: setInputBusy,
    });
    inputRef.current = queue;
    return () => {
      inputRef.current = null;
      queue.close();
      setInputBusy(false);
    };
  }, [engagement.id, activeContextId, readOnly, reportContext]);

  function sendInput(event: BrowserInputEvent) {
    inputRef.current?.push(event);
  }

  const selectedStatus = useMemo(
    () =>
      statuses.find((s) => s.machineId === selectedMachineId) ?? {
        machineId: selectedMachineId,
        state: "not_installed" as const,
        source: "none" as const,
        canInstall: false,
        warmProcessRunning: false,
        activeContextCount: 0,
      },
    [statuses, selectedMachineId],
  );
  const statusBadge = RUNTIME_BADGE[selectedStatus.state];

  async function installBrowserRuntime() {
    if (readOnly || !canManageInstall) return;
    setInstallBusy(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await apiFetch<{ status: BrowserRuntimeStatus }>("/api/browser/install", {
        method: "POST",
        body: JSON.stringify({ machineId: selectedMachineId }),
      });
      onStatusesChange(
        statuses.some((s) => s.machineId === res.status.machineId)
          ? statuses.map((s) => (s.machineId === res.status.machineId ? res.status : s))
          : [...statuses, res.status],
      );
      setNoticeMsg(`Browser runtime ready on ${selectedMachineId}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallBusy(false);
    }
  }

  async function launchInteractive(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    setLaunchBusy(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await apiFetch<{ context: BrowserContextSummary }>(
        `/api/engagements/${engagement.id}/browser/contexts`,
        {
          method: "POST",
          body: JSON.stringify({
            machineId: selectedMachineId,
            ...(launchUrl.trim() ? { url: launchUrl.trim() } : {}),
            ...(launchProfile ? { profileName: launchProfile } : {}),
            ...(launchLabel.trim() ? { label: launchLabel.trim() } : {}),
          }),
        },
      );
      onContextUpserted(res.context);
      selectContext(res.context.contextId);
      setMirrorPaused(false);
      setLaunchUrl("");
      setLaunchLabel("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunchBusy(false);
    }
  }

  function handleCanvasClick(e: React.MouseEvent<HTMLDivElement>) {
    if (readOnly || !activeContext) return;
    viewportCanvasRef.current?.focus();
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const targetW = frame?.width || activeContext.viewport.width || 1280;
    const targetH = frame?.height || activeContext.viewport.height || 800;
    const x = Math.max(0, Math.min(targetW, Math.round(((e.clientX - rect.left) / rect.width) * targetW)));
    const y = Math.max(0, Math.min(targetH, Math.round(((e.clientY - rect.top) / rect.height) * targetH)));
    sendInput({ type: "click", x, y, button: "left", clickCount: 1 });
  }

  function handleCanvasKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (readOnly || !activeContext) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Keep navigation keys local, including Shift+Tab.
    if (e.key === "Tab") return;
    if (e.key === "Escape") {
      mirrorToggleRef.current?.focus();
      return;
    }
    if (e.key === "Enter" || e.key === "Backspace" || e.key.startsWith("Arrow")) {
      e.preventDefault();
      sendInput({ type: "key", key: e.key });
      return;
    }
    if (e.key.length === 1) {
      e.preventDefault();
      sendInput({ type: "type", text: e.key });
    }
  }

  function handleCanvasWheel(e: React.WheelEvent<HTMLDivElement>) {
    if (readOnly || !activeContext) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const targetW = frame?.width || activeContext.viewport.width || 1280;
    const targetH = frame?.height || activeContext.viewport.height || 800;
    const x = rect.width > 0 ? Math.round(((e.clientX - rect.left) / rect.width) * targetW) : 640;
    const y = rect.height > 0 ? Math.round(((e.clientY - rect.top) / rect.height) * targetH) : 400;
    sendInput({ type: "scroll", x, y, deltaX: e.deltaX, deltaY: e.deltaY });
  }

  async function captureScreenshot() {
    if (readOnly || !activeContext) return;
    setScreenshotBusy(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await apiFetch<{ evidence: EvidenceSummary }>(
        `/api/engagements/${engagement.id}/browser/contexts/${encodeURIComponent(activeContext.contextId)}/screenshot`,
        {
          method: "POST",
          body: JSON.stringify({ format: "jpeg" }),
        },
      );
      onEvidenceCreated?.(res.evidence);
      setNoticeMsg(
        `Saved SHA-256 chained screenshot evidence ${res.evidence.id} (${res.evidence.sha256.slice(0, 12)}).`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setScreenshotBusy(false);
    }
  }

  async function closeActiveContext(): Promise<string | null> {
    if (readOnly || !activeContext) return null;
    setErrorMsg(null);
    try {
      await apiFetch(
        `/api/engagements/${engagement.id}/browser/contexts/${encodeURIComponent(activeContext.contextId)}`,
        { method: "DELETE" },
      );
      onContextClosed(activeContext.contextId);
      setFrame(null);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      return msg;
    }
  }

  async function saveCurrentAsProfile(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly || !activeContext || !newProfileName.trim()) return;
    setProfileBusy(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await apiFetch<{ profile: BrowserProfileMeta }>(
        `/api/engagements/${engagement.id}/browser/contexts/${encodeURIComponent(activeContext.contextId)}/save-profile`,
        {
          method: "POST",
          body: JSON.stringify({ name: newProfileName.trim().toLowerCase() }),
        },
      );
      setProfiles((prev) => [res.profile, ...prev.filter((p) => p.name !== res.profile.name)]);
      setNewProfileName("");
      setNoticeMsg(`Saved auth profile "${res.profile.name}" (${res.profile.cookieCount} cookies).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setProfileBusy(false);
    }
  }

  async function loadProfile(name: string) {
    if (readOnly || !activeContext) return;
    setProfileBusy(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await apiFetch<{ context: BrowserContextSummary }>(
        `/api/engagements/${engagement.id}/browser/contexts/${encodeURIComponent(activeContext.contextId)}/load-profile`,
        {
          method: "POST",
          body: JSON.stringify({ name }),
        },
      );
      onContextUpserted(res.context);
      setNoticeMsg(`Applied auth profile "${name}" to ${activeContext.label}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setProfileBusy(false);
    }
  }

  async function deleteProfile(name: string): Promise<string | null> {
    if (readOnly) return null;
    setProfileBusy(true);
    setErrorMsg(null);
    try {
      await apiFetch(
        `/api/engagements/${engagement.id}/browser/profiles/${encodeURIComponent(name)}`,
        { method: "DELETE" },
      );
      setProfiles((prev) => prev.filter((p) => p.name !== name));
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      return msg;
    } finally {
      setProfileBusy(false);
    }
  }

  async function handleConfirmCloseContext() {
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const error = await closeActiveContext();
      if (error) setConfirmError(error);
      else setConfirmCloseContext(false);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function handleConfirmDeleteProfile() {
    if (!confirmDeleteProfile) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const error = await deleteProfile(confirmDeleteProfile);
      if (error) setConfirmError(error);
      else setConfirmDeleteProfile(null);
    } finally {
      setConfirmBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4 overflow-hidden">
      {/* Header & Machine Runtime Strip */}
      <div className="rounded-xl border border-border bg-surface p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Monitor className="h-4 w-4 shrink-0 text-accent" />
              <h2 className="text-sm font-bold text-ink">Browser Harness</h2>
              {readOnly && (
                <span className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                  Viewer · read-only
                </span>
              )}
            </div>
            <p className="mt-1 break-words text-xs text-ink-muted">
              Live agent browser mirror, interactive login sessions, and per-engagement auth profiles ({engagement.scope.mode} scope enforced).
            </p>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <select
              aria-label="Browser host machine"
              value={selectedMachineId}
              onChange={(e) => setSelectedMachineId(e.target.value)}
              className="max-w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink"
            >
              {eligibleMachines.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} ({m.status})
                </option>
              ))}
            </select>

            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${statusBadge.pillClass}`}
            >
              <span className={`h-2 w-2 rounded-full ${statusBadge.dot}`} />
              <span>{statusBadge.label}</span>
              {selectedStatus.state === "available" && selectedStatus.source !== "none" && (
                <span className="font-mono text-[10px] opacity-80">· {selectedStatus.source}</span>
              )}
            </span>

            <button
              type="button"
              onClick={() => void refreshStatusAndLists()}
              title="Refresh browser status"
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover hover:text-ink"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>
        </div>

        {/* Lazy On-Demand Install Banner */}
        {selectedStatus.state !== "available" && (
          <div className="mt-3 rounded-lg border border-warn/30 bg-warn-surface p-3 text-xs text-warn">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-semibold text-ink">
                  {selectedStatus.state === "installing"
                    ? `Installing headless Chromium (${selectedStatus.installProgress?.stage ?? "working"}...)`
                    : selectedStatus.state === "error"
                      ? "Chromium runtime error"
                      : "No Chromium runtime detected on this host"}
                </div>
                <p className="break-words text-ink-2">
                  {selectedStatus.error
                    ? selectedStatus.error
                    : "Riftor never downloads browsers during startup. Installing official Chrome for Testing (chrome-headless-shell, ~90 MB) happens strictly on demand."}
                </p>
              </div>
              {!readOnly && canManageInstall && selectedStatus.canInstall && selectedStatus.state !== "installing" && (
                <button
                  type="button"
                  disabled={installBusy}
                  onClick={() => void installBrowserRuntime()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {installBusy ? "Installing..." : "Install Browser Runtime"}
                </button>
              )}
            </div>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="mt-3 flex items-start justify-between gap-2 rounded-lg border border-danger/30 bg-danger-surface px-3 py-2 text-xs text-danger"
          >
            <span className="min-w-0 break-words">{errorMsg}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setErrorMsg(null)}
              className="shrink-0 text-danger hover:opacity-80"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {noticeMsg && (
          <div className="mt-3 flex items-start justify-between gap-2 rounded-lg border border-accent/30 bg-accent-surface px-3 py-2 text-xs text-accent-ink">
            <span className="min-w-0 break-words">{noticeMsg}</span>
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={() => setNoticeMsg(null)}
              className="shrink-0 hover:opacity-80"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Main Split Grid */}
      <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
        {/* Left Sidebar: Launch, Contexts, Auth Profiles */}
        <div className="min-w-0 space-y-4 overflow-hidden">
          {!readOnly && (
            <form
              onSubmit={launchInteractive}
              className="space-y-2.5 rounded-xl border border-border bg-surface p-3.5 shadow-xs"
            >
              <div className="text-xs font-bold text-ink">Launch Interactive Browser</div>
              <label className="block text-[11px] font-medium text-ink-2">
                Start URL (in-scope, optional)
                <input
                  type="url"
                  value={launchUrl}
                  onChange={(e) => setLaunchUrl(e.target.value)}
                  placeholder={`https://${engagement.scope.target.replace(/^\*\./, "")}/login`}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block min-w-0 text-[11px] font-medium text-ink-2">
                  Auth Profile
                  <select
                    value={launchProfile}
                    onChange={(e) => setLaunchProfile(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink"
                  >
                    <option value="">Fresh context</option>
                    {profiles.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.name} ({p.cookieCount})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block min-w-0 text-[11px] font-medium text-ink-2">
                  Label
                  <input
                    type="text"
                    value={launchLabel}
                    onChange={(e) => setLaunchLabel(e.target.value)}
                    placeholder="Admin login"
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink"
                  />
                </label>
              </div>
              <button
                type="submit"
                disabled={launchBusy || selectedStatus.state !== "available"}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                <Globe className="h-3.5 w-3.5" />
                {launchBusy ? "Launching..." : "Launch Interactive Browser"}
              </button>
            </form>
          )}

          {/* Context Lists */}
          <div className="space-y-3 rounded-xl border border-border bg-surface p-3.5 shadow-xs">
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-ink-muted">
                <span>Agent Sessions (Live Mirror)</span>
                <span className="font-mono">{sessionContexts.length}</span>
              </div>
              {sessionContexts.length === 0 ? (
                <div className="rounded-lg border border-border-soft bg-canvas px-2.5 py-2 text-xs text-ink-muted">
                  No active agent browser sessions.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {sessionContexts.map((c) => {
                    const selected = c.contextId === activeContext?.contextId;
                    return (
                      <button
                        key={c.contextId}
                        type="button"
                        onClick={() => selectContext(c.contextId)}
                        className={`w-full rounded-lg border px-2.5 py-2 text-left transition ${
                          selected
                            ? "border-accent bg-accent-surface text-accent-ink"
                            : "border-border-soft bg-canvas text-ink hover:bg-surface-hover"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-xs font-semibold">{c.label}</span>
                          {c.blockedCount > 0 && (
                            <span className="shrink-0 rounded bg-warn-surface px-1.5 py-0.5 font-mono text-[10px] text-warn">
                              {c.blockedCount} blocked
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-ink-muted">{c.url}</div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-ink-muted">
                <span>Interactive Login Sessions</span>
                <span className="font-mono">{interactiveContexts.length}</span>
              </div>
              {interactiveContexts.length === 0 ? (
                <div className="rounded-lg border border-border-soft bg-canvas px-2.5 py-2 text-xs text-ink-muted">
                  No open interactive contexts.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {interactiveContexts.map((c) => {
                    const selected = c.contextId === activeContext?.contextId;
                    return (
                      <button
                        key={c.contextId}
                        type="button"
                        onClick={() => selectContext(c.contextId)}
                        className={`w-full rounded-lg border px-2.5 py-2 text-left transition ${
                          selected
                            ? "border-accent bg-accent-surface text-accent-ink"
                            : "border-border-soft bg-canvas text-ink hover:bg-surface-hover"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-xs font-semibold">{c.label}</span>
                          {c.profileName && (
                            <span className="shrink-0 rounded border border-border-soft bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                              {c.profileName}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-ink-muted">{c.url}</div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Auth Profiles (storageState) */}
          <div className="space-y-2.5 rounded-xl border border-border bg-surface p-3.5 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-ink">
                <KeyRound className="h-3.5 w-3.5 text-accent" />
                <span>Auth Profiles (storageState)</span>
              </div>
              <span className="font-mono text-[11px] text-ink-muted">{profiles.length}</span>
            </div>

            {!readOnly && activeContext && (
              <form onSubmit={saveCurrentAsProfile} className="flex gap-1.5">
                <input
                  type="text"
                  aria-label="New auth profile name"
                  value={newProfileName}
                  onChange={(e) => setNewProfileName(e.target.value)}
                  placeholder="profile-name (e.g. admin)"
                  className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
                />
                <button
                  type="submit"
                  disabled={profileBusy || !newProfileName.trim()}
                  className="shrink-0 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                >
                  Save
                </button>
              </form>
            )}

            {profiles.length === 0 ? (
              <div className="rounded-lg border border-border-soft bg-canvas px-2.5 py-2 text-xs text-ink-muted">
                No saved auth profiles for this engagement yet.
              </div>
            ) : (
              <div className="space-y-2">
                {profiles.map((p) => (
                  <div
                    key={p.name}
                    className="rounded-lg border border-border-soft bg-canvas p-2.5 text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-mono font-semibold text-ink">{p.name}</span>
                      <span className="shrink-0 text-[10px] text-ink-muted">
                        {formatElapsed(p.updatedAt) ?? p.updatedAt}
                      </span>
                    </div>
                    <div className="break-words text-[11px] text-ink-2">
                      {p.cookieCount} cookie(s) · {p.originCount} origin(s)
                      {p.domains.length > 0 ? ` · ${p.domains.slice(0, 3).join(", ")}` : ""}
                    </div>
                    {!readOnly && (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {activeContext && (
                          <button
                            type="button"
                            disabled={profileBusy}
                            onClick={() => void loadProfile(p.name)}
                            className="rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:bg-surface-hover disabled:opacity-50"
                          >
                            Load into active
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={profileBusy}
                          onClick={() => {
                            setConfirmError(null);
                            setConfirmDeleteProfile(p.name);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-danger/30 bg-danger-surface px-2 py-1 text-[11px] font-medium text-danger hover:opacity-90 disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" />
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right Panel: Live Viewport Mirror + Interactive Controls */}
        <div className="min-w-0 space-y-3 overflow-hidden rounded-xl border border-border bg-surface p-4 shadow-xs">
          {!activeContext ? (
            <div className="flex min-h-80 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-canvas p-6 text-center">
              <Monitor className="h-8 w-8 text-ink-muted" />
              <div className="mt-2 text-xs font-semibold text-ink">No Browser Context Selected</div>
              <p className="mt-1 max-w-md break-words text-xs text-ink-muted">
                {readOnly
                  ? "Select an active agent or interactive browser context when one is open to watch the live viewport mirror."
                  : "Launch an interactive browser on the left to log into an in-scope target and save an auth profile, or select a running agent session to mirror it live."}
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-xs font-bold text-ink">{activeContext.label}</span>
                    <span className="rounded-full border border-border-soft bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                      {activeContext.kind === "session" ? "Agent Mirror" : "Interactive"}
                    </span>
                    <span className="rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                      {activeContext.machineId}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-ink-muted">
                    {activeContext.title || activeContext.url}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    ref={mirrorToggleRef}
                    type="button"
                    onClick={() => setMirrorPaused((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover hover:text-ink"
                  >
                    {mirrorPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                    {mirrorPaused ? "Resume Mirror" : "Pause Mirror"}
                  </button>

                  {!readOnly && (
                    <>
                      <button
                        type="button"
                        disabled={screenshotBusy}
                        onClick={() => void captureScreenshot()}
                        className="inline-flex items-center gap-1 rounded-lg border border-accent/30 bg-accent-surface px-2.5 py-1.5 text-xs font-semibold text-accent-ink hover:opacity-90 disabled:opacity-50"
                      >
                        <Camera className="h-3.5 w-3.5" />
                        {screenshotBusy ? "Saving..." : "Capture Evidence Screenshot"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmError(null);
                          setConfirmCloseContext(true);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-danger/30 bg-danger-surface px-2.5 py-1.5 text-xs font-semibold text-danger hover:opacity-90"
                      >
                        <X className="h-3.5 w-3.5" />
                        Close Context
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Navigation Bar (Operators / Admins Only) */}
              {!readOnly && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (urlBar.trim()) {
                      sendInput({ type: "navigate", url: urlBar.trim() });
                    }
                  }}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <button
                    type="button"
                    aria-label="Back"
                    disabled={inputBusy}
                    onClick={() => sendInput({ type: "back" })}
                    className="rounded-lg border border-border bg-canvas p-1.5 text-ink-2 hover:bg-surface-hover hover:text-ink disabled:opacity-50"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Forward"
                    disabled={inputBusy}
                    onClick={() => sendInput({ type: "forward" })}
                    className="rounded-lg border border-border bg-canvas p-1.5 text-ink-2 hover:bg-surface-hover hover:text-ink disabled:opacity-50"
                  >
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Reload"
                    disabled={inputBusy}
                    onClick={() => sendInput({ type: "reload" })}
                    className="rounded-lg border border-border bg-canvas p-1.5 text-ink-2 hover:bg-surface-hover hover:text-ink disabled:opacity-50"
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                  </button>
                  <input
                    type="text"
                    aria-label="Browser URL"
                    value={urlBar}
                    onChange={(e) => setUrlBar(e.target.value)}
                    placeholder="https://in-scope.example.com/"
                    className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
                  />
                  <button
                    type="submit"
                    disabled={inputBusy || !urlBar.trim()}
                    className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                  >
                    Go
                  </button>
                </form>
              )}

              {activeContext.blockedCount > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-surface px-3 py-2 text-xs text-warn">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 break-words">
                    Scope guard blocked <strong>{activeContext.blockedCount}</strong> out-of-scope or restricted request(s)
                    {activeContext.lastBlockedUrl ? ` (latest: ${activeContext.lastBlockedUrl})` : ""}.
                  </span>
                </div>
              )}

              {/* Live Viewport Canvas */}
              <div
                ref={viewportCanvasRef}
                role="group"
                tabIndex={readOnly ? -1 : 0}
                aria-label={readOnly ? "Live browser viewport mirror" : "Interactive browser viewport"}
                aria-describedby={readOnly ? undefined : "viewport-keyboard-help"}
                onClick={readOnly ? undefined : handleCanvasClick}
                onKeyDown={readOnly ? undefined : handleCanvasKeyDown}
                onWheel={readOnly ? undefined : handleCanvasWheel}
                className={`relative aspect-[16/10] w-full max-w-full overflow-hidden rounded-xl border border-border bg-canvas ${
                  !readOnly ? "cursor-crosshair focus-visible:ring-2 focus-visible:ring-accent" : ""
                }`}
              >
                {frame ? (
                  <img
                    src={`data:${frame.mimeType};base64,${frame.frameBase64}`}
                    alt={`Live viewport of ${activeContext.url}`}
                    className="h-full w-full select-none object-contain"
                    draggable={false}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center p-4 text-center text-xs text-ink-muted">
                    {mirrorPaused ? "Live mirror paused." : "Waiting for first JPEG frame..."}
                  </div>
                )}
              </div>
              {!readOnly && (
                <p id="viewport-keyboard-help" className="text-[11px] text-ink-muted">
                  Tab or Shift+Tab leaves the viewport. Escape returns to the mirror controls.
                </p>
              )}

              {/* Accessible Keyboard Input Bar (Operators / Admins Only) */}
              {!readOnly && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!textInput) return;
                    const value = textInput;
                    setTextInput("");
                    sendInput({ type: "type", text: value });
                  }}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <input
                    type="text"
                    aria-label="Send text to browser"
                    value={textInput}
                    onChange={(e) => setTextInput(e.target.value)}
                    placeholder="Type text into focused element..."
                    className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink"
                  />
                  <button
                    type="submit"
                    disabled={inputBusy || !textInput}
                    className="rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
                  >
                    Type Text
                  </button>
                  <button
                    type="button"
                    disabled={inputBusy}
                    onClick={() => sendInput({ type: "key", key: "Enter" })}
                    className="rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-[11px] text-ink-2 hover:bg-surface-hover"
                  >
                    Enter
                  </button>
                  <button
                    type="button"
                    disabled={inputBusy}
                    onClick={() => sendInput({ type: "key", key: "Tab" })}
                    className="rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-[11px] text-ink-2 hover:bg-surface-hover"
                  >
                    Tab
                  </button>
                  <button
                    type="button"
                    disabled={inputBusy}
                    onClick={() => sendInput({ type: "key", key: "Escape" })}
                    className="rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-[11px] text-ink-2 hover:bg-surface-hover"
                  >
                    Esc
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmCloseContext}
        title={activeContext ? `Close browser context "${activeContext.label}"?` : "Close browser context?"}
        message={
          activeContext
            ? `The live browser for "${activeContext.label}" is terminated and its viewport is removed. Saved auth profiles and captured evidence are kept.`
            : ""
        }
        confirmLabel="Close context"
        busy={confirmBusy}
        error={confirmError}
        onCancel={() => {
          if (!confirmBusy) setConfirmCloseContext(false);
        }}
        onConfirm={() => void handleConfirmCloseContext()}
      />
      <ConfirmDialog
        open={confirmDeleteProfile !== null}
        title={confirmDeleteProfile ? `Delete auth profile "${confirmDeleteProfile}"?` : "Delete auth profile?"}
        message={
          confirmDeleteProfile
            ? `Stored cookies and storage state for "${confirmDeleteProfile}" are permanently removed. Open browser contexts are unaffected.`
            : ""
        }
        confirmLabel="Delete profile"
        busy={confirmBusy}
        error={confirmError}
        onCancel={() => {
          if (!confirmBusy) setConfirmDeleteProfile(null);
        }}
        onConfirm={() => void handleConfirmDeleteProfile()}
      />
    </div>
  );
}
