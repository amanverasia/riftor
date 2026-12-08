import { useEffect, useState } from "react";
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

export function TelemetrySettingsSection({ canEdit }: { canEdit: boolean }) {
  const [status, setStatus] = useState<TelemetryStatus | null>(null);
  const [preview, setPreview] = useState<TelemetryPreview | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void apiFetch<{ status: TelemetryStatus }>("/api/settings/telemetry")
      .then((res) => setStatus(res.status))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!showPreview) return;
    void apiFetch<TelemetryPreview>("/api/settings/telemetry/preview")
      .then(setPreview)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [showPreview, status?.enabled]);

  async function setEnabled(enabled: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ status: TelemetryStatus }>("/api/settings/telemetry", {
        method: "PUT",
        body: JSON.stringify({ enabled, acknowledgeNotice: true }),
      });
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const lockedByEnv = status?.reason === "disabled_by_env";
  const effectiveOn = Boolean(status?.enabled) && !lockedByEnv && status?.reason !== "settings_unreadable";

  return (
    <section aria-labelledby="telemetry-settings-heading" className="rounded-xl border border-border bg-surface p-5 shadow-xs space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <BarChart3 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <div className="min-w-0">
            <h2 id="telemetry-settings-heading" className="text-sm font-bold text-ink">
              Usage data
            </h2>
            <p className="text-xs text-ink-muted break-words">
              Riftor sends anonymous usage counts so we can see how many installs are live and which features get used.
              Only this control plane sends; remote nodes and agents never do.
            </p>
          </div>
        </div>
        {canEdit ? (
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-semibold text-ink">
            <input
              type="checkbox"
              role="switch"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={effectiveOn}
              disabled={busy || !status || lockedByEnv}
              onChange={(e) => void setEnabled(e.target.checked)}
              aria-describedby="telemetry-status-text"
            />
            Send anonymous usage data
          </label>
        ) : (
          <span className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] text-ink-muted">
            Admins can change this
          </span>
        )}
      </div>

      {status && (
        <p id="telemetry-status-text" className="flex items-center gap-2 text-xs text-ink-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${status.active ? "bg-accent" : "bg-ink-muted"}`}
          />
          <span className="min-w-0 break-words">{describeStatus(status)}</span>
        </p>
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
        {showPreview && preview && (
          <div className="mt-2 space-y-3">
            <div className="space-y-1">
              <p className="text-[11px] text-ink-muted">
                Heartbeat, sent every {Math.round(preview.intervalSec / 60)} minutes while Riftor runs:
              </p>
              <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-code-bg p-3 text-[11px] text-ink">
                {JSON.stringify(preview.heartbeat, null, 2)}
              </pre>
            </div>
            <div className="space-y-1">
              <p className="text-[11px] text-ink-muted">
                Daily summary for {preview.rollup.day} (UTC), sent once after the day ends. Sample engagements and
                manual findings are left out; custom model names become <code>other</code>:
              </p>
              <pre className="max-h-80 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code-bg p-3 text-[11px] text-ink">
                {JSON.stringify(preview.rollup, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </div>

      {error && <p className="text-xs text-danger break-words">{error}</p>}
    </section>
  );
}

/** One-time disclosure for admins: telemetry is on by default (opt-out). */
export function TelemetryNoticeBanner({ isAdmin, onOpenSettings }: { isAdmin: boolean; onOpenSettings: () => void }) {
  const [status, setStatus] = useState<TelemetryStatus | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    void apiFetch<{ status: TelemetryStatus }>("/api/settings/telemetry")
      .then((res) => setStatus(res.status))
      .catch(() => {});
  }, [isAdmin]);

  if (!isAdmin || !status || status.noticeAcknowledged || !status.enabled || status.reason === "disabled_by_env") {
    return null;
  }

  async function acknowledge() {
    try {
      const res = await apiFetch<{ status: TelemetryStatus }>("/api/settings/telemetry", {
        method: "PUT",
        body: JSON.stringify({ acknowledgeNotice: true }),
      });
      setStatus(res.status);
    } catch {
      setStatus(null);
    }
  }

  return (
    <div
      role="region"
      aria-label="Usage data notice"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-info/30 bg-info-surface px-4 py-2 text-xs text-info"
    >
      <span className="min-w-0 break-words">
        Riftor sends anonymous usage counts: version, OS, running sessions, and daily per-model totals such as how many
        agent findings were approved. No targets, finding text or engagement data.
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpenSettings}
          className="rounded-md border border-info/40 bg-surface px-2.5 py-1 font-semibold text-ink hover:bg-surface-hover"
        >
          Review in Settings
        </button>
        <button
          type="button"
          onClick={() => void acknowledge()}
          aria-label="Dismiss usage data notice"
          className="rounded-md p-1 text-info hover:bg-surface-hover"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </span>
    </div>
  );
}
