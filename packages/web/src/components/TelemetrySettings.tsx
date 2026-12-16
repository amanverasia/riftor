import { useEffect, useReducer, useRef, useState } from "react";
import type { TelemetryPreview, TelemetryStatus } from "@riftor/contracts";
import { BarChart3, ChevronDown, ChevronRight, X } from "lucide-react";
import { apiFetch } from "../api.ts";

const SENT = [
  "Riftor version, OS and CPU type, install method",
  "How many agent sessions are running and remote nodes are online (in ranges like 2–5)",
  "Once a day, per runtime and model: sessions started and settled, their cost and token counts, agent findings logged, and how many reviews were approved, rejected or sent back",
  "Once a day: how many reports were generated (by format and redacted or not), and how many injection probes were run by class (SQLi, SSRF, LFI, etc.)",
  "A random install id that is replaced every 30 days",
];

const NEVER_SENT = [
  "Targets, hostnames, IPs, scope rules",
  "Finding text, evidence, severities, reports",
  "Prompts, agent output, credentials, file paths",
  "Engagement names or ids, operator identities",
];

function describeStatus(status: TelemetryStatus): string {
  switch (status.reason) {
    case "enabled":
      return "On · sending anonymous usage counts";
    case "disabled_by_setting":
      return "Off · turned off in Settings";
    case "disabled_by_env":
      return `Off · forced off by ${status.envVar ?? "an environment variable"}`;
    case "not_release_build":
      return status.enabled ? "On, but not sending · running from source" : "Off · turned off in Settings";
    case "settings_unreadable":
      return "Off · ~/.riftor/telemetry.json could not be read";
  }
}

const TELEMETRY_PATH = "/api/settings/telemetry";

type ReadResult<T> = { data: T; failed: false } | { data: null; failed: true };

function useTelemetryRead<T>(path: string, { visible = true, preload = false } = {}) {
  const [result, setResult] = useState<ReadResult<T> | null>(null);
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  // Preload once for the notice. Reopening Settings should still pick up changes made elsewhere.
  const shouldRead = visible || (preload && !result);

  useEffect(() => {
    if (!shouldRead) return;
    setResult(null);
    const controller = new AbortController();
    const { signal } = controller;
    function finish(response: ReadResult<T>) {
      // A successful save while this read was in flight takes precedence.
      if (!signal.aborted) setResult((current) => current ?? response);
    }
    void apiFetch<T>(path, { signal }).then(
      (data) => finish({ data, failed: false }),
      () => finish({ data: null, failed: true }),
    );
    return () => controller.abort();
  }, [path, shouldRead, attempt]);

  return { data: result?.data, failed: result?.failed, retry, setResult };
}

/** The notice and the switch share one status and cannot submit conflicting writes. */
export function useTelemetrySettings(canEdit: boolean, settingsOpen: boolean) {
  const { data, setResult, failed, retry } = useTelemetryRead<{ status: TelemetryStatus }>(TELEMETRY_PATH, {
    visible: settingsOpen,
    preload: canEdit,
  });
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<"notice" | "preference" | null>(null);
  /** The notice asked for the preference. Settings may still have to load before it can show it. */
  const [reviewRequested, setReviewRequested] = useState(false);

  async function save(enabled?: boolean) {
    if (!canEdit || !data || busy) return;
    setBusy(true);
    setSaveError(null);
    try {
      const res = await apiFetch<{ status: TelemetryStatus }>(TELEMETRY_PATH, {
        method: "PUT",
        body: JSON.stringify({ enabled, acknowledgeNotice: true }),
      });
      setResult({ data: res, failed: false });
    } catch {
      setSaveError(enabled === undefined ? "notice" : "preference");
    } finally {
      setBusy(false);
    }
  }

  return { status: data?.status, canEdit, failed, retry, busy, saveError, save, reviewRequested, setReviewRequested };
}

export type TelemetrySettings = ReturnType<typeof useTelemetrySettings>;

function ReadFailure({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-danger">
      {message}
      <button type="button" className="font-semibold underline" onClick={retry}>Retry</button>
    </div>
  );
}

export function TelemetrySettingsSection({ telemetry }: { telemetry: TelemetrySettings }) {
  const { status, canEdit, failed, retry, busy, saveError, save, reviewRequested, setReviewRequested } = telemetry;
  const [showPreview, setShowPreview] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const lockedByEnv = status?.reason === "disabled_by_env";

  useEffect(() => {
    if (!reviewRequested) return;
    setReviewRequested(false);
    heading.current?.scrollIntoView({ block: "start" });
    heading.current?.focus({ preventScroll: true });
  }, [reviewRequested, setReviewRequested]);

  return (
    <section aria-labelledby="telemetry-settings-heading" className="rounded-xl border border-border bg-surface p-5 shadow-xs space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <BarChart3 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <div className="min-w-0">
            <h2 ref={heading} id="telemetry-settings-heading" tabIndex={-1} className="scroll-mt-6 text-sm font-bold text-ink">
              Usage data
            </h2>
            <p className="text-xs text-ink-muted break-words">
              Anonymous usage counts help us see how many installs are live and which features get used.
              Only this control plane sends; remote nodes and agents never do.
            </p>
          </div>
        </div>
        {status && (canEdit ? (
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-semibold text-ink">
            <input
              type="checkbox"
              role="switch"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={status.enabled && !lockedByEnv && status.reason !== "settings_unreadable"}
              disabled={busy || lockedByEnv}
              onChange={(e) => void save(e.target.checked)}
              aria-describedby="telemetry-status-text"
            />
            Send anonymous usage data
          </label>
        ) : (
          <span className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] text-ink-muted">
            Admins can change this
          </span>
        ))}
      </div>

      {failed ? (
        <ReadFailure message="Usage data status unavailable. We couldn’t check your preference." retry={retry} />
      ) : !status ? (
        <p role="status" className="text-xs text-ink-muted">Loading usage data status…</p>
      ) : (
        <p role="status" id="telemetry-status-text" className="flex items-center gap-2 text-xs text-ink-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${status.active ? "bg-accent" : "bg-ink-muted"}`}
          />
          <span className="min-w-0 break-words">{describeStatus(status)}</span>
        </p>
      )}
      {saveError === "preference" && (
        <p role="alert" className="text-xs text-danger">Could not save your usage data preference. Try again.</p>
      )}
      {lockedByEnv && (
        <p className="text-xs text-ink-muted break-words">
          Unset <code>{status?.envVar}</code> and restart Riftor to manage this here.
        </p>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <div className="min-w-0">
          <h3 className="text-xs font-bold text-ink">What is sent</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-ink-2">
            {SENT.map((item) => (
              <li key={item} className="break-words">{item}</li>
            ))}
          </ul>
        </div>
        <div className="min-w-0">
          <h3 className="text-xs font-bold text-danger">Never sent</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-ink-2">
            {NEVER_SENT.map((item) => (
              <li key={item} className="break-words">{item}</li>
            ))}
          </ul>
        </div>
      </div>

      <p className="text-xs text-ink-muted break-words">
        You can also turn it off with <code>DO_NOT_TRACK=1</code> or <code>RIFTOR_TELEMETRY=0</code>.
        {status ? <> Data goes to <code>{status.endpoint}</code>.</> : null}
      </p>

      <div>
        <button
          type="button"
          onClick={() => setShowPreview((v) => !v)}
          aria-expanded={showPreview}
          className="inline-flex items-center gap-1 text-xs font-semibold text-accent hover:underline"
        >
          {showPreview ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Show exactly what's sent
        </button>
        {showPreview && <UsageDataPreview key={String(status?.enabled)} />}
      </div>
    </section>
  );
}

function UsageDataPreview() {
  const { data: preview, failed, retry } = useTelemetryRead<TelemetryPreview>(`${TELEMETRY_PATH}/preview`);
  if (failed) return <ReadFailure message="Could not load the usage data preview." retry={retry} />;
  if (!preview) {
    return <p role="status" className="text-xs text-ink-muted">Loading usage data preview…</p>;
  }
  return (
    <div className="mt-2 space-y-3">
      <div className="space-y-1">
        <p className="text-[11px] text-ink-muted">
          Heartbeat, sent every {Math.round(preview.intervalSec / 60)} minutes while Riftor runs, or less often if the
          collector asks for it:
        </p>
        <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-code-bg p-3 text-[11px] text-ink">
          {JSON.stringify(preview.heartbeat, null, 2)}
        </pre>
      </div>
      <div className="space-y-1">
        <p className="text-[11px] text-ink-muted">
          {preview.rollupPending
            ? `The next daily summary in the queue, for ${preview.rollup.day} (UTC).`
            : `An example of a daily summary, for ${preview.rollup.day} (UTC). None is in the queue.`}{" "}
          Sample engagements and manual findings are left out; custom model names become <code>other</code>:
        </p>
        <pre className="max-h-80 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code-bg p-3 text-[11px] text-ink">
          {JSON.stringify(preview.rollup, null, 2)}
        </pre>
      </div>
    </div>
  );
}

/** One-time disclosure for admins: telemetry is on by default (opt-out). */
export function TelemetryNoticeBanner({ telemetry, onOpenSettings }: { telemetry: TelemetrySettings; onOpenSettings: () => void }) {
  const { status, canEdit, busy, saveError, save, setReviewRequested } = telemetry;
  if (!canEdit || !status || status.noticeAcknowledged || !status.enabled || status.reason === "disabled_by_env") {
    return null;
  }

  return (
    <div
      role="region"
      aria-label="Usage data notice"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-info/30 bg-info-surface px-4 py-2 text-xs text-info"
    >
      <span className="min-w-0 break-words">
        {status.active ? "Riftor sends" : "This build does not send"} anonymous usage counts: version, OS, running
        sessions, and daily per-model totals such as how many agent findings were approved. No targets, finding text
        or engagement data.
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setReviewRequested(true);
            onOpenSettings();
          }}
          className="rounded-md border border-info/40 bg-surface px-2.5 py-1 font-semibold text-ink hover:bg-surface-hover"
        >
          Review in Settings
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={busy}
          aria-label="Dismiss usage data notice"
          className="rounded-md p-1 text-info hover:bg-surface-hover"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </span>
      {saveError === "notice" && (
        <span role="alert" className="text-danger">Could not save the dismissal. Try dismissing the notice again.</span>
      )}
    </div>
  );
}
