import { useEffect, useRef, useState } from "react";
import type {
  AgentRole,
  AgentSession,
  Engagement,
  Machine,
  MachineReadiness,
  NoiseProfile,
  ScopeMode,
  SessionProviderBinary,
} from "@riftor/contracts";
import { ArrowLeft, ArrowRight, ClipboardPaste, Loader2, RefreshCw, Rocket, X, Zap } from "lucide-react";
import { apiFetch } from "../api.ts";
import { formatMachineStatusLabel } from "../lib/attentionQueue.ts";
import {
  AUTH_TEXT,
  buildEngagementPayload,
  canLaunchSession,
  effectiveInScope,
  EMPTY_SCOPE_DRAFT,
  mergeParsedScope,
  pickDefaultProvider,
  READINESS_TEXT,
  splitRules,
  validateScopeDraft,
  WIZARD_STEPS,
  type ScopeDraft,
  type WizardStep,
} from "../lib/setupWizard.ts";

interface Props {
  machines: Machine[];
  onClose: () => void;
  onQuickCreate: () => void;
  onOpenMachines: () => void;
  onEngagementCreated: (engagement: Engagement) => void;
  onSessionCreated: (session: AgentSession) => void;
}

const STEP_LABEL: Record<WizardStep, string> = {
  scope: "Scope",
  runtime: "Machine & runtime",
  review: "Review & launch",
};

const STATUS_STYLE: Record<MachineReadiness["status"], { dot: string; text: string }> = {
  ready: { dot: "bg-accent", text: "text-accent-ink" },
  degraded: { dot: "bg-warn", text: "text-warn" },
  blocked: { dot: "bg-danger", text: "text-danger" },
};

/** Render `inline code` spans from server remediation text. */
function InlineCode({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <code key={i} className="break-all rounded bg-code-bg px-1 py-0.5 font-mono text-[11px] text-ink">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

export function SetupWizard({
  machines,
  onClose,
  onQuickCreate,
  onOpenMachines,
  onEngagementCreated,
  onSessionCreated,
}: Props) {
  const [step, setStep] = useState<WizardStep>("scope");
  const [draft, setDraft] = useState<ScopeDraft>(EMPTY_SCOPE_DRAFT);
  const [pasteText, setPasteText] = useState("");
  const [parseNote, setParseNote] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [scopeError, setScopeError] = useState<string | null>(null);

  const [machineId, setMachineId] = useState<string | null>(
    () => machines.find((m) => m.status === "online")?.id ?? machines[0]?.id ?? null,
  );
  const [readiness, setReadiness] = useState<MachineReadiness | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [provider, setProvider] = useState<SessionProviderBinary | null>(null);

  const [role, setRole] = useState<AgentRole>("operator");
  const [firstTask, setFirstTask] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const firstFieldRef = useRef<HTMLInputElement>(null);
  const checkSeq = useRef(0);

  useEffect(() => {
    firstFieldRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  async function runReadiness(id: string, refresh = false) {
    const seq = ++checkSeq.current;
    setChecking(true);
    setCheckError(null);
    try {
      const res = await apiFetch<{ readiness: MachineReadiness }>(`/api/machines/${id}/readiness`, {
        method: "POST",
        body: JSON.stringify({ checkAuth: true, refresh }),
      });
      if (seq !== checkSeq.current) return;
      setReadiness(res.readiness);
      setProvider(pickDefaultProvider(res.readiness));
    } catch (err) {
      if (seq !== checkSeq.current) return;
      setReadiness(null);
      setCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === checkSeq.current) setChecking(false);
    }
  }

  useEffect(() => {
    if (step === "runtime" && machineId && readiness?.machineId !== machineId && !checking) {
      void runReadiness(machineId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, machineId]);

  async function parsePasted() {
    if (!pasteText.trim()) return;
    setParsing(true);
    setParseNote(null);
    try {
      const parsed = await apiFetch<{ inScope: string[]; outOfScope: string[] }>("/api/scope/parse", {
        method: "POST",
        body: JSON.stringify({ text: pasteText }),
      });
      const merged = mergeParsedScope(draft, parsed);
      setDraft(merged.draft);
      setParseNote(
        merged.addedIn + merged.addedOut === 0
          ? "No new domains, IPs, or CIDRs found in the pasted text."
          : `Added ${merged.addedIn} in-scope and ${merged.addedOut} out-of-scope rule(s). Review them below.`,
      );
      setPasteText("");
    } catch (err) {
      setParseNote(`Could not parse: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setParsing(false);
    }
  }

  function goNext() {
    if (step === "scope") {
      const problem = validateScopeDraft(draft);
      setScopeError(problem);
      if (problem) return;
      setStep("runtime");
    } else if (step === "runtime") {
      setStep("review");
    }
  }

  function goBack() {
    setSubmitError(null);
    setStep(step === "review" ? "runtime" : "scope");
  }

  const launch = canLaunchSession(readiness, provider);
  const selectedMachine = machines.find((m) => m.id === machineId) ?? null;

  async function finish(startSession: boolean) {
    setSubmitting(true);
    setSubmitError(null);
    let created: Engagement | null = null;
    try {
      const res = await apiFetch<{ engagement: Engagement }>("/api/engagements", {
        method: "POST",
        body: JSON.stringify(buildEngagementPayload(draft)),
      });
      created = res.engagement;
      onEngagementCreated(created);
      if (startSession && machineId && provider) {
        const ses = await apiFetch<{ session: AgentSession }>("/api/sessions", {
          method: "POST",
          body: JSON.stringify({
            engagementId: created.id,
            machineId,
            provider,
            role,
            initialPrompt: firstTask.trim() || undefined,
          }),
        });
        onSessionCreated(ses.session);
      }
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSubmitError(
        created
          ? `Engagement "${created.name}" was created, but the session did not start: ${msg}. You can start one from the Ops Console.`
          : msg,
      );
    } finally {
      setSubmitting(false);
    }
  }

  const stepIndex = WIZARD_STEPS.indexOf(step);
  const inputCls = "mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-xs sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="setup-wizard-title"
        className="flex max-h-full w-full max-w-2xl min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h3 id="setup-wizard-title" className="text-sm font-bold text-ink">
              New engagement
            </h3>
            <ol className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]" aria-label="Setup progress">
              {WIZARD_STEPS.map((s, i) => (
                <li
                  key={s}
                  aria-current={s === step ? "step" : undefined}
                  className={i === stepIndex ? "font-semibold text-accent-ink" : i < stepIndex ? "text-ink-2" : "text-ink-muted"}
                >
                  {i + 1}. {STEP_LABEL[s]}
                </li>
              ))}
            </ol>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onQuickCreate}
              disabled={submitting}
              className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-[11px] font-medium text-ink-2 hover:bg-surface-hover disabled:opacity-50"
            >
              <Zap className="h-3 w-3" /> Quick create
            </button>
            <button
              type="button"
              aria-label="Close setup"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg p-1.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {step === "scope" && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-xs font-medium text-ink-2">
                  Engagement name
                  <input
                    ref={firstFieldRef}
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    placeholder="Acme Bug Bounty"
                    className={inputCls}
                  />
                </label>
                <label className="block text-xs font-medium text-ink-2">
                  Primary target (domain, wildcard, IP, or CIDR)
                  <input
                    value={draft.target}
                    onChange={(e) => setDraft({ ...draft, target: e.target.value })}
                    placeholder="*.example.com"
                    className={`${inputCls} font-mono`}
                  />
                </label>
                <label className="block text-xs font-medium text-ink-2">
                  Scope mode
                  <select
                    value={draft.mode}
                    onChange={(e) => setDraft({ ...draft, mode: e.target.value as ScopeMode })}
                    className={inputCls}
                  >
                    <option value="strict">Strict: block anything not listed</option>
                    <option value="flexible">Flexible: ask before unlisted hosts</option>
                  </select>
                </label>
                <label className="block text-xs font-medium text-ink-2">
                  Noise profile
                  <select
                    value={draft.noiseProfile}
                    onChange={(e) => setDraft({ ...draft, noiseProfile: e.target.value as NoiseProfile })}
                    className={inputCls}
                  >
                    <option value="quiet">Quiet: low rate, passive first</option>
                    <option value="balanced">Balanced</option>
                    <option value="aggressive">Aggressive: fast, noisy scans</option>
                  </select>
                </label>
              </div>

              <div className="rounded-xl border border-border-soft bg-canvas p-3">
                <label className="block text-xs font-medium text-ink-2">
                  Paste program scope (policy text, CSV, or Markdown)
                  <textarea
                    rows={3}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder={"In scope: *.example.com, api.example.com\nOut of scope: billing.example.com"}
                    className="mt-1 w-full rounded-lg border border-border bg-surface p-2 font-mono text-xs text-ink"
                  />
                </label>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void parsePasted()}
                    disabled={parsing || !pasteText.trim()}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px] font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
                  >
                    {parsing ? <Loader2 className="h-3 w-3 animate-spin" /> : <ClipboardPaste className="h-3 w-3" />}
                    Extract scope rules
                  </button>
                  {parseNote && (
                    <span role="status" className="min-w-0 break-words text-[11px] text-ink-muted">
                      {parseNote}
                    </span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-xs font-medium text-ink-2">
                  In-scope rules (one per line)
                  <textarea
                    rows={4}
                    value={draft.inScopeText}
                    onChange={(e) => setDraft({ ...draft, inScopeText: e.target.value })}
                    placeholder="Defaults to the primary target"
                    className={`${inputCls} font-mono`}
                  />
                </label>
                <label className="block text-xs font-medium text-ink-2">
                  Out-of-scope exclusions (one per line)
                  <textarea
                    rows={4}
                    value={draft.outOfScopeText}
                    onChange={(e) => setDraft({ ...draft, outOfScopeText: e.target.value })}
                    placeholder="billing.example.com"
                    className={`${inputCls} font-mono`}
                  />
                </label>
              </div>
              {scopeError && (
                <p role="alert" className="rounded-lg border border-danger/30 bg-danger-surface p-2 text-xs text-danger">
                  {scopeError}
                </p>
              )}
            </div>
          )}

          {step === "runtime" && (
            <div className="space-y-3">
              {machines.length === 0 ? (
                <div className="rounded-xl border border-warn/30 bg-warn-surface p-3 text-xs text-warn">
                  No machines are enrolled yet. Enroll one from Node Fleet with <code>riftor node join</code>, or skip
                  this step and launch a session later.
                </div>
              ) : (
                <fieldset className="space-y-1.5">
                  <legend className="mb-1 text-xs font-medium text-ink-2">Where should the first agent run?</legend>
                  {machines.map((m) => (
                    <label
                      key={m.id}
                      className={`flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                        m.id === machineId ? "border-accent bg-accent-surface" : "border-border bg-canvas hover:bg-surface-hover"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <input
                          type="radio"
                          name="setup-machine"
                          checked={m.id === machineId}
                          onChange={() => {
                            setMachineId(m.id);
                            setReadiness(null);
                          }}
                        />
                        <span className="truncate font-semibold text-ink">{m.name}</span>
                        <span className="shrink-0 text-ink-muted">{m.kind === "remote_daemon" ? "node" : m.kind}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-ink-muted">{formatMachineStatusLabel(m.status)}</span>
                    </label>
                  ))}
                </fieldset>
              )}

              {machineId && (
                <div className="rounded-xl border border-border bg-canvas p-3" aria-live="polite">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-ink">Readiness</span>
                    <button
                      type="button"
                      onClick={() => void runReadiness(machineId, true)}
                      disabled={checking}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-2 hover:bg-surface-hover disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${checking ? "animate-spin" : ""}`} /> Re-check
                    </button>
                  </div>

                  {checking && (
                    <p className="mt-2 flex items-center gap-1.5 text-xs text-ink-muted">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Probing the machine and asking each agent runtime for its models. This can take a few seconds.
                    </p>
                  )}
                  {checkError && !checking && (
                    <p role="alert" className="mt-2 text-xs text-danger">
                      Readiness check failed: {checkError}
                    </p>
                  )}

                  {readiness && !checking && (
                    <div className="mt-2 space-y-2.5">
                      <p className={`flex items-center gap-1.5 text-xs font-semibold ${STATUS_STYLE[readiness.status].text}`}>
                        <span className={`h-2 w-2 rounded-full ${STATUS_STYLE[readiness.status].dot}`} />
                        {READINESS_TEXT[readiness.status]}
                        <span className="font-normal text-ink-muted">· {readiness.online ? "online" : "offline"}</span>
                      </p>

                      {readiness.online && (
                        <div className="space-y-1">
                          {readiness.providers.map((p) => (
                            <label key={p.provider} className="flex min-w-0 items-center justify-between gap-2 text-xs">
                              <span className="flex min-w-0 items-center gap-2">
                                <input
                                  type="radio"
                                  name="setup-provider"
                                  disabled={!p.installed}
                                  checked={provider === p.provider}
                                  onChange={() => setProvider(p.provider)}
                                />
                                <span className="font-mono font-semibold text-ink">{p.provider}</span>
                              </span>
                              <span className="min-w-0 truncate text-right text-ink-muted">
                                {p.installed ? AUTH_TEXT[p.auth] : "Not installed"}
                                {p.modelCount !== undefined ? ` · ${p.modelCount} models` : ""}
                              </span>
                            </label>
                          ))}
                          <p className="text-[11px] text-ink-muted">
                            Tools: {readiness.tools.ok.length} verified
                            {readiness.tools.broken.length > 0 ? `, ${readiness.tools.broken.length} broken` : ""}
                          </p>
                        </div>
                      )}

                      {readiness.issues.length > 0 && (
                        <ul className="space-y-2">
                          {readiness.issues.map((issue, idx) => (
                            <li
                              key={`${issue.code}-${issue.tool ?? issue.provider ?? idx}`}
                              className={`min-w-0 rounded-lg border p-2.5 text-xs ${
                                issue.severity === "blocker"
                                  ? "border-danger/30 bg-danger-surface"
                                  : "border-warn/30 bg-warn-surface"
                              }`}
                            >
                              <p className={`font-semibold ${issue.severity === "blocker" ? "text-danger" : "text-warn"}`}>
                                {issue.severity === "blocker" ? "Blocker" : "Warning"}: {issue.title}
                              </p>
                              {issue.detail && (
                                <p className="mt-0.5 break-words text-ink-2">
                                  <InlineCode text={issue.detail} />
                                </p>
                              )}
                              <ol className="mt-1.5 list-decimal space-y-0.5 pl-4 text-ink-2">
                                {issue.remediation.map((r, i) => (
                                  <li key={i} className="break-words">
                                    <InlineCode text={r} />
                                  </li>
                                ))}
                              </ol>
                              {issue.code === "node_offline" && (
                                <button
                                  type="button"
                                  onClick={onOpenMachines}
                                  className="mt-2 rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
                                >
                                  Open Node Fleet to mint a join token
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {step === "review" && (
            <div className="space-y-3 text-xs">
              <dl className="grid grid-cols-1 gap-x-4 gap-y-2 rounded-xl border border-border bg-canvas p-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="text-ink-muted">Engagement</dt>
                  <dd className="break-words font-semibold text-ink">{draft.name.trim()}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-ink-muted">Guardrails</dt>
                  <dd className="text-ink">
                    {draft.mode === "strict" ? "Strict scope" : "Flexible scope"} · {draft.noiseProfile} noise
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-ink-muted">In scope ({effectiveInScope(draft).length})</dt>
                  <dd className="break-words font-mono text-ink">{effectiveInScope(draft).join(", ")}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-ink-muted">Out of scope ({splitRules(draft.outOfScopeText).length})</dt>
                  <dd className="break-words font-mono text-ink">
                    {splitRules(draft.outOfScopeText).join(", ") || "None"}
                  </dd>
                </div>
                <div className="min-w-0 sm:col-span-2">
                  <dt className="text-ink-muted">First agent</dt>
                  <dd className="break-words text-ink">
                    {selectedMachine && provider
                      ? `${provider} on ${selectedMachine.name}${readiness ? ` · ${READINESS_TEXT[readiness.status]}` : ""}`
                      : "None. Create the engagement only."}
                  </dd>
                </div>
              </dl>

              {launch.ok && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="block font-medium text-ink-2">
                    Agent role
                    <select value={role} onChange={(e) => setRole(e.target.value as AgentRole)} className={inputCls}>
                      <option value="operator">Operator</option>
                      <option value="orchestrator">Orchestrator</option>
                      <option value="recon">Recon</option>
                      <option value="tester">Tester</option>
                    </select>
                  </label>
                  <label className="block font-medium text-ink-2 sm:col-span-2">
                    First task (optional)
                    <input
                      value={firstTask}
                      onChange={(e) => setFirstTask(e.target.value)}
                      placeholder="Map the attack surface and summarize entry points"
                      className={inputCls}
                    />
                  </label>
                </div>
              )}
              {!launch.ok && (
                <p className="rounded-lg border border-border-soft bg-canvas p-2 text-ink-muted">
                  A session can't start yet: {launch.reason} You can still create the engagement now and start a session
                  from the Ops Console later.
                </p>
              )}
              {submitError && (
                <p role="alert" className="break-words rounded-lg border border-danger/30 bg-danger-surface p-2 text-danger">
                  {submitError}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
          {step === "scope" ? (
            <span />
          ) : (
            <button
              type="button"
              onClick={goBack}
              disabled={submitting}
              className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover disabled:opacity-50"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back
            </button>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {step === "runtime" && (
              <button
                type="button"
                onClick={() => {
                  setMachineId(null);
                  setReadiness(null);
                  setProvider(null);
                  setStep("review");
                }}
                className="rounded-lg px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Skip, launch later
              </button>
            )}
            {step !== "review" ? (
              <button
                type="button"
                onClick={goNext}
                disabled={step === "runtime" && checking}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                Next <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void finish(false)}
                  disabled={submitting}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
                >
                  Create engagement only
                </button>
                <button
                  type="button"
                  onClick={() => void finish(true)}
                  disabled={submitting || !launch.ok}
                  title={launch.ok ? undefined : launch.reason}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                >
                  {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
                  Create & start session
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
