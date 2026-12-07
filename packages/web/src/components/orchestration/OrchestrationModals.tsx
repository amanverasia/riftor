import { useEffect, useRef, useState } from "react";
import type {
  AgentSession,
  AvailableModel,
  Engagement,
  Machine,
  ProviderKind,
} from "@riftor/contracts";
import { Network, X, Zap } from "lucide-react";
import { apiFetch } from "../../api.ts";
import { useModalFocus } from "../../lib/useModalFocus.ts";
import {
  ORCHESTRATOR_ROLE_CARDS,
  ROLE_META,
  type LaunchOrchestratorParams,
  type OrchestratorLeadRole,
} from "./types.ts";

interface OrchestrationModalsProps {
  open: boolean;
  readOnly: boolean;
  engagement: Engagement;
  machines: Machine[];
  allOrchestrators: AgentSession[];
  actionBusy: boolean;
  actionError: string | null;
  onClose: () => void;
  onLaunch: (params: LaunchOrchestratorParams) => Promise<boolean>;
}

/**
 * Accessible "Spawn Orchestrator Lead" modal dialog for OrchestrationMap,
 * preserving focus trapping, Escape dismissal, and model discovery per node/provider.
 */
export function OrchestrationModals({
  open,
  readOnly,
  engagement,
  machines,
  allOrchestrators,
  actionBusy,
  actionError,
  onClose,
  onLaunch,
}: OrchestrationModalsProps) {
  const spawnOrchRef = useRef<HTMLDivElement>(null);
  useModalFocus(open && !readOnly, spawnOrchRef, onClose);

  const [orchRole, setOrchRole] = useState<OrchestratorLeadRole>("red_teamer");
  const [orchTitle, setOrchTitle] = useState("");
  const [orchGoal, setOrchGoal] = useState("");
  const [orchParentId, setOrchParentId] = useState("");
  const [orchMachineId, setOrchMachineId] = useState(machines[0]?.id ?? "mch_local");
  const [orchProvider, setOrchProvider] = useState<ProviderKind>("omp");
  const [orchModel, setOrchModel] = useState("");
  const [machineModels, setMachineModels] = useState<AvailableModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  useEffect(() => {
    if (machines.length > 0 && !machines.some((m) => m.id === orchMachineId)) {
      setOrchMachineId(machines[0]!.id);
    }
  }, [machines, orchMachineId]);

  useEffect(() => {
    if (!open || readOnly || !orchMachineId || orchProvider === "acp") {
      setMachineModels([]);
      return;
    }
    setLoadingModels(true);
    void apiFetch<{ models: AvailableModel[] }>(
      `/api/machines/${orchMachineId}/models?provider=${orchProvider}`,
    )
      .then((res) => setMachineModels(res.models))
      .catch(() => setMachineModels([]))
      .finally(() => setLoadingModels(false));
  }, [open, readOnly, orchMachineId, orchProvider]);

  if (!open || readOnly) return null;

  async function handleLaunchClick() {
    const ok = await onLaunch({
      role: orchRole,
      title: orchTitle,
      goal: orchGoal,
      parentSessionId: orchParentId || undefined,
      machineId: orchMachineId || undefined,
      provider: orchProvider,
      model: orchModel,
    });
    if (ok) {
      setOrchTitle("");
      setOrchGoal("");
      setOrchParentId("");
      onClose();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
      <div
        ref={spawnOrchRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="spawn-orch-title"
        className="w-full max-w-xl space-y-4 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-accent" />
            <h3 id="spawn-orch-title" className="text-sm font-bold text-ink">
              Spawn Orchestrator Lead
            </h3>
          </div>
          <button
            type="button"
            aria-label="Close spawn orchestrator dialog"
            onClick={onClose}
            className="rounded p-1 text-ink-muted hover:bg-surface-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          {ORCHESTRATOR_ROLE_CARDS.map((card) => {
            const meta = ROLE_META[card.role];
            const Icon = meta.icon;
            const active = orchRole === card.role;
            return (
              <button
                key={card.role}
                type="button"
                onClick={() => setOrchRole(card.role)}
                className={`rounded-xl border p-3 text-left transition ${
                  active
                    ? "border-accent bg-accent-surface/65 ring-1 ring-accent"
                    : "border-border bg-canvas hover:bg-surface-hover"
                }`}
              >
                <div className="flex items-center gap-2 text-xs font-bold text-ink">
                  <Icon className="h-4 w-4 text-accent" />
                  {card.title}
                </div>
                <p className="mt-1 text-[11px] leading-snug text-ink-muted">{card.desc}</p>
              </button>
            );
          })}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs font-medium text-ink-2">
            Title (optional)
            <input
              value={orchTitle}
              onChange={(e) => setOrchTitle(e.target.value)}
              placeholder={`${ROLE_META[orchRole].label}: ${engagement.scope.target}`}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink"
            />
          </label>

          <label className="block text-xs font-medium text-ink-2">
            Reports To (optional parent orchestrator)
            <select
              value={orchParentId}
              onChange={(e) => setOrchParentId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink"
            >
              <option value="">Top-level Root Orchestrator</option>
              {allOrchestrators.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.title} ({o.role})
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-xs font-medium text-ink-2">
            Node
            <select
              value={orchMachineId}
              onChange={(e) => setOrchMachineId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink"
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
              value={orchProvider}
              onChange={(e) => {
                setOrchProvider(e.target.value as ProviderKind);
                setOrchModel("");
              }}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 text-xs text-ink"
            >
              <option value="omp">omp (RPC)</option>
              <option value="pi">pi (RPC)</option>
              <option value="acp">acp</option>
            </select>
          </label>
          <label className="block text-xs font-medium text-ink-2">
            Model {loadingModels ? "(…)" : ""}
            {machineModels.length > 0 ? (
              <select
                value={orchModel}
                onChange={(e) => setOrchModel(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-xs text-ink"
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
                value={orchModel}
                onChange={(e) => setOrchModel(e.target.value)}
                placeholder="Provider default"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2 py-1.5 font-mono text-xs text-ink"
              />
            )}
          </label>
        </div>

        <label className="block text-xs font-medium text-ink-2">
          Mission Objective (optional)
          <textarea
            rows={3}
            value={orchGoal}
            onChange={(e) => setOrchGoal(e.target.value)}
            placeholder="Describe focus areas, targets, or deliverables for this orchestrator..."
            className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
          />
        </label>

        {actionError && (
          <div className="rounded-lg border border-danger/35 bg-danger-surface px-3 py-2 text-xs text-danger">
            {actionError}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleLaunchClick()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            <Zap className="h-3.5 w-3.5" />
            {actionBusy ? "Launching..." : `Launch ${ROLE_META[orchRole].label}`}
          </button>
        </div>
      </div>
    </div>
  );
}
