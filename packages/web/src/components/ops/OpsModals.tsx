import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  AgentRole,
  AgentSession,
  AvailableModel,
  Engagement,
  Machine,
  ProviderKind,
} from "@riftor/contracts";
import { Sparkles } from "lucide-react";
import { apiFetch } from "../../api.ts";
import { useModalFocus } from "../../lib/useModalFocus.ts";
import { THINKING_LEVELS, type ScanType } from "./types.ts";

interface OpsModalsProps {
  engagement: Engagement;
  machines: Machine[];
  orchestratorCandidates: AgentSession[];
  readOnly: boolean;
  sending: boolean;
  setSending: (busy: boolean) => void;
  onError: (msg: string | null) => void;
  showNewSession: boolean;
  showScanModal: boolean;
  onCloseNewSession: () => void;
  onCloseScanModal: () => void;
  onSessionCreated: (s: AgentSession) => void;
  onSelectSession: (id: string) => void;
}

/**
 * Accessible spawn dialogs for OpsConsole: "Spawn Agent Session" and
 * "Launch Orchestrated Run" (Pipeline / Autonomous Planner Goal).
 */
export function OpsModals({
  engagement,
  machines,
  orchestratorCandidates,
  readOnly,
  sending,
  setSending,
  onError,
  showNewSession,
  showScanModal,
  onCloseNewSession,
  onCloseScanModal,
  onSessionCreated,
  onSelectSession,
}: OpsModalsProps) {
  const newSessionRef = useRef<HTMLFormElement>(null);
  const scanModalRef = useRef<HTMLFormElement>(null);
  useModalFocus(showNewSession && !readOnly, newSessionRef, onCloseNewSession);
  useModalFocus(showScanModal && !readOnly, scanModalRef, onCloseScanModal);

  const [machineModels, setMachineModels] = useState<AvailableModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  const [newRole, setNewRole] = useState<AgentRole>("operator");
  const [newParentSessionId, setNewParentSessionId] = useState("");
  const [newProvider, setNewProvider] = useState<ProviderKind>("omp");
  const [newMachineId, setNewMachineId] = useState<string>(machines[0]?.id ?? "mch_local");
  const [newModel, setNewModel] = useState("");
  const [newThinking, setNewThinking] = useState("");
  const [newInitialPrompt, setNewInitialPrompt] = useState("");

  const [scanTarget, setScanTarget] = useState(engagement.scope.target);
  const [scanType, setScanType] = useState<ScanType>("baseline");
  const [autonomousGoal, setAutonomousGoal] = useState("");
  const [autonomousMode, setAutonomousMode] = useState(false);

  useEffect(() => {
    setScanTarget(engagement.scope.target);
  }, [engagement.id, engagement.scope.target]);

  useEffect(() => {
    if (machines.length > 0 && !machines.some((m) => m.id === newMachineId)) {
      setNewMachineId(machines[0]!.id);
    }
  }, [machines, newMachineId]);

  useEffect(() => {
    if (readOnly || (!showNewSession && !showScanModal)) return;
    if (!newMachineId || newProvider === "acp") {
      setMachineModels([]);
      return;
    }
    setLoadingModels(true);
    void apiFetch<{ models: AvailableModel[] }>(
      `/api/machines/${newMachineId}/models?provider=${newProvider}`,
    )
      .then((res) => setMachineModels(res.models))
      .catch(() => setMachineModels([]))
      .finally(() => setLoadingModels(false));
  }, [readOnly, showNewSession, showScanModal, newMachineId, newProvider]);

  async function handleCreateSession(e: FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    setSending(true);
    onError(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          engagementId: engagement.id,
          machineId: newMachineId,
          provider: newProvider,
          role: newRole,
          parentSessionId: newParentSessionId || undefined,
          model: newModel.trim() || undefined,
          thinkingLevel: newThinking || undefined,
          initialPrompt: newInitialPrompt.trim() || undefined,
        }),
      });
      onSessionCreated(res.session);
      onSelectSession(res.session.id);
      onCloseNewSession();
      setNewInitialPrompt("");
      setNewParentSessionId("");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleLaunchScan(e: FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    setSending(true);
    onError(null);
    try {
      const res = await apiFetch<{
        reconSession?: AgentSession;
        plannerSession?: AgentSession;
      }>(`/api/engagements/${engagement.id}/scans`, {
        method: "POST",
        body: JSON.stringify(
          autonomousMode
            ? {
                autonomous: true,
                goal: autonomousGoal || `Assess ${scanTarget}`,
                machineId: newMachineId,
                provider: newProvider,
                model: newModel.trim() || undefined,
              }
            : {
                target: scanTarget,
                scanType,
                machineId: newMachineId,
                provider: newProvider,
                model: newModel.trim() || undefined,
              },
        ),
      });
      const created = res.reconSession ?? res.plannerSession;
      if (created) {
        onSessionCreated(created);
        onSelectSession(created.id);
      }
      onCloseScanModal();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      {!readOnly && showNewSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={newSessionRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-session-title"
            onSubmit={handleCreateSession}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 id="new-session-title" className="text-sm font-bold text-ink">
              Spawn Agent Session
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Execution Node
                <select
                  value={newMachineId}
                  onChange={(e) => setNewMachineId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  {machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.status})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Provider
                <select
                  value={newProvider}
                  onChange={(e) => {
                    setNewProvider(e.target.value as ProviderKind);
                    setNewModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="omp">omp (RPC)</option>
                  <option value="pi">pi (RPC)</option>
                  <option value="acp">acp (generic)</option>
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Role
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as AgentRole)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="operator">operator</option>
                  <option value="orchestrator">orchestrator (campaign director)</option>
                  <option value="red_teamer">red_teamer (orchestrator)</option>
                  <option value="report_maker">report_maker (orchestrator)</option>
                  <option value="planner">planner (orchestrator)</option>
                  <option value="recon">recon (worker)</option>
                  <option value="tester">tester (worker)</option>
                  <option value="analyst">analyst (worker)</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Thinking
                <select
                  value={newThinking}
                  onChange={(e) => setNewThinking(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="">default</option>
                  {THINKING_LEVELS.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {lvl}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block text-xs font-medium text-ink-2">
              Reports To (optional orchestrator)
              <select
                value={newParentSessionId}
                onChange={(e) => setNewParentSessionId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              >
                <option value="">None (top-level session)</option>
                {orchestratorCandidates.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title} ({o.role})
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Model {loadingModels ? "(loading...)" : `(${machineModels.length} available)`}
              {machineModels.length > 0 ? (
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                >
                  <option value="">Provider default</option>
                  {machineModels.map((m) => {
                    const slug = `${m.provider}/${m.id}`;
                    return (
                      <option key={slug} value={slug}>
                        {slug}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <input
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  placeholder="provider/model (optional)"
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              )}
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Initial Prompt (optional)
              <textarea
                rows={3}
                value={newInitialPrompt}
                onChange={(e) => setNewInitialPrompt(e.target.value)}
                placeholder="Check riftor_machines list and begin structured assessment..."
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onCloseNewSession}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sending}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                {sending ? "Spawning..." : "Spawn"}
              </button>
            </div>
          </form>
        </div>
      )}

      {!readOnly && showScanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={scanModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="scan-modal-title"
            onSubmit={handleLaunchScan}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-accent" />
              <h3 id="scan-modal-title" className="text-sm font-bold text-ink">
                Launch Orchestrated Run
              </h3>
            </div>
            <div className="flex gap-2 rounded-lg border border-border bg-canvas p-1 text-xs">
              <button
                type="button"
                onClick={() => setAutonomousMode(false)}
                className={`flex-1 rounded-md py-1.5 font-semibold ${
                  !autonomousMode ? "bg-accent text-accent-fg" : "text-ink-muted"
                }`}
              >
                Pipeline (Recon → Test → Report)
              </button>
              <button
                type="button"
                onClick={() => setAutonomousMode(true)}
                className={`flex-1 rounded-md py-1.5 font-semibold ${
                  autonomousMode ? "bg-accent text-accent-fg" : "text-ink-muted"
                }`}
              >
                Autonomous Planner Goal
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Provider
                <select
                  value={newProvider}
                  onChange={(e) => {
                    setNewProvider(e.target.value as ProviderKind);
                    setNewModel("");
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="omp">omp</option>
                  <option value="pi">pi</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Model
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                >
                  <option value="">Provider default</option>
                  {machineModels.map((m) => {
                    const slug = `${m.provider}/${m.id}`;
                    return (
                      <option key={slug} value={slug}>
                        {slug}
                      </option>
                    );
                  })}
                </select>
              </label>
            </div>

            {!autonomousMode ? (
              <>
                <label className="block text-xs font-medium text-ink-2">
                  Target Host
                  <input
                    value={scanTarget}
                    onChange={(e) => setScanTarget(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                  />
                </label>
                <label className="block text-xs font-medium text-ink-2">
                  Depth
                  <select
                    value={scanType}
                    onChange={(e) => setScanType(e.target.value as ScanType)}
                    className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                  >
                    <option value="quick">quick (batch recon only)</option>
                    <option value="baseline">baseline (recon + nuclei + headers)</option>
                    <option value="full">full (recon → tester → analyst report)</option>
                  </select>
                </label>
              </>
            ) : (
              <label className="block text-xs font-medium text-ink-2">
                Exploration Goal
                <textarea
                  rows={3}
                  value={autonomousGoal}
                  onChange={(e) => setAutonomousGoal(e.target.value)}
                  placeholder="Discover exposed APIs, test authentication/IDOR, and compile PoC evidence."
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onCloseScanModal}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sending}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                {sending ? "Starting..." : "Start"}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
