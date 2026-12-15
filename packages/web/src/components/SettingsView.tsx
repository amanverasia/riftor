import { useEffect, useState } from "react";
import type { Engagement, Finding } from "@riftor/contracts";
import { Activity, Archive, Bell, ChevronDown, ChevronRight, Download, Key, Monitor, Moon, Sun, Upload } from "lucide-react";
import { apiFetch } from "../api.ts";
import { useAsyncAction } from "../lib/asyncAction.ts";
import type { ThemeMode } from "../theme.ts";
import { ActionError } from "./ActionError.tsx";
import { CaidoView } from "./CaidoView.tsx";
import { TelemetrySettingsSection, type TelemetrySettings } from "./TelemetrySettings.tsx";

interface Props {
  engagement: Engagement | null;
  findings: Finding[];
  isAdmin: boolean;
  canImport?: boolean;
  /** Install-wide Caido proxy history requires an unscoped token. */
  canAccessCaido?: boolean;
  /** Viewer tokens: hide controls that change integration settings or evidence. */
  readOnly?: boolean;
  telemetry: TelemetrySettings;
  /** Appearance is owned by App so the sidebar toggle and this view never disagree. */
  themeMode: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  onEngagementImported?: (engagement: Engagement) => void;
}

const WEBHOOK_EVENT_OPTIONS = [
  { id: "approval.created", label: "Pending approvals" },
  { id: "finding.critical_high", label: "Critical / High findings" },
  { id: "machine.offline", label: "Machine offline" },
  { id: "budget.exceeded", label: "Budget exceeded" },
] as const;

interface EngagementWebhookMeta {
  configured: boolean;
  events: string[];
  cooldownSec?: number;
}

interface SecretsMeta {
  caidoUrl?: string;
  caidoTokenConfigured?: boolean;
  shodanConfigured?: boolean;
  githubConfigured?: boolean;
  webhookConfigured?: boolean;
  webhookEvents?: string[];
  webhookCooldownSec?: number;
  engagementWebhooksMeta?: Record<string, EngagementWebhookMeta>;
}

export function SettingsView({
  engagement,
  findings,
  isAdmin,
  canImport = false,
  canAccessCaido = true,
  readOnly = false,
  telemetry,
  themeMode,
  onThemeChange,
  onEngagementImported,
}: Props) {
  const [shodanKey, setShodanKey] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEvents, setWebhookEvents] = useState<string[]>([
    "approval.created",
    "finding.critical_high",
    "machine.offline",
    "budget.exceeded",
  ]);
  const [webhookCooldownSec, setWebhookCooldownSec] = useState("0");
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [webhookStatus, setWebhookStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [engWebhookUrl, setEngWebhookUrl] = useState("");
  const [engWebhookEvents, setEngWebhookEvents] = useState<string[]>(
    WEBHOOK_EVENT_OPTIONS.map((o) => o.id),
  );
  const [engWebhookCooldown, setEngWebhookCooldown] = useState("");
  const [engWebhookBusy, setEngWebhookBusy] = useState(false);
  const [engWebhookStatus, setEngWebhookStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [secretsMeta, setSecretsMeta] = useState<SecretsMeta>({});
  const [caidoExpanded, setCaidoExpanded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const credentials = useAsyncAction();
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveStatus, setArchiveStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    void apiFetch<SecretsMeta>("/api/secrets")
      .then((res) => {
        setSecretsMeta(res);
        if (Array.isArray(res.webhookEvents)) {
          setWebhookEvents(res.webhookEvents);
        }
        setWebhookCooldownSec(String(res.webhookCooldownSec ?? 0));
        if (res.caidoTokenConfigured || res.caidoUrl) {
          setCaidoExpanded(true);
        }
      })
      .catch(() => {});
  }, [isAdmin]);

  useEffect(() => {
    setEngWebhookStatus(null);
  }, [engagement?.id]);

  useEffect(() => {
    if (!engagement) return;
    const override = secretsMeta.engagementWebhooksMeta?.[engagement.id];
    setEngWebhookUrl("");
    setEngWebhookEvents(
      override?.events ?? secretsMeta.webhookEvents ?? WEBHOOK_EVENT_OPTIONS.map((o) => o.id),
    );
    setEngWebhookCooldown(override?.cooldownSec !== undefined ? String(override.cooldownSec) : "");
  }, [engagement?.id, secretsMeta]);

  function saveOsintSecrets(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    void credentials.run(async () => {
      await apiFetch("/api/secrets", {
        method: "PUT",
        body: JSON.stringify({
          ...(shodanKey.trim() ? { shodanApiKey: shodanKey.trim() } : {}),
          ...(githubToken.trim() ? { githubToken: githubToken.trim() } : {}),
        }),
      });
      setShodanKey("");
      setGithubToken("");
      setNotice("API keys saved cleanly to secrets.json (0600).");
      setTimeout(() => setNotice(null), 3000);
      setSecretsMeta(await apiFetch<SecretsMeta>("/api/secrets"));
    });
  }

  function toggleWebhookEvent(id: string) {
    setWebhookEvents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function toggleEngWebhookEvent(id: string) {
    setEngWebhookEvents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function saveWebhookSettings(e: React.FormEvent) {
    e.preventDefault();
    setWebhookBusy(true);
    setWebhookStatus(null);
    const cooldownVal = Math.max(0, Math.floor(Number(webhookCooldownSec) || 0));
    try {
      await apiFetch("/api/secrets", {
        method: "PUT",
        body: JSON.stringify({
          ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
          webhookEvents,
          webhookCooldownSec: cooldownVal,
        }),
      });
      setWebhookUrl("");
      const meta = await apiFetch<SecretsMeta>("/api/secrets");
      setSecretsMeta(meta);
      setWebhookCooldownSec(String(meta.webhookCooldownSec ?? 0));
      setWebhookStatus({ kind: "ok", text: "Webhook settings saved cleanly to secrets.json (0600)." });
    } catch (err) {
      setWebhookStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setWebhookBusy(false);
    }
  }

  async function clearWebhookUrl() {
    setWebhookBusy(true);
    setWebhookStatus(null);
    try {
      await apiFetch("/api/secrets", {
        method: "PUT",
        body: JSON.stringify({ webhookUrl: "" }),
      });
      setWebhookUrl("");
      const meta = await apiFetch<SecretsMeta>("/api/secrets");
      setSecretsMeta(meta);
      setWebhookStatus({ kind: "ok", text: "Webhook URL cleared." });
    } catch (err) {
      setWebhookStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setWebhookBusy(false);
    }
  }

  async function sendTestWebhook() {
    setWebhookBusy(true);
    setWebhookStatus(null);
    try {
      const res = await apiFetch<{ ok: boolean; status?: number; error?: string }>("/api/notifications/test", {
        method: "POST",
      });
      setWebhookStatus({
        kind: res.ok ? "ok" : "error",
        text: res.ok ? `Test notification delivered (HTTP ${res.status ?? 200}).` : res.error || "Test failed",
      });
    } catch (err) {
      setWebhookStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setWebhookBusy(false);
    }
  }

  async function saveEngagementWebhook(e: React.FormEvent) {
    e.preventDefault();
    if (!engagement) return;
    setEngWebhookBusy(true);
    setEngWebhookStatus(null);
    const trimmedCooldown = engWebhookCooldown.trim();
    const cooldownSec =
      trimmedCooldown === "" ? null : Math.max(0, Math.floor(Number(trimmedCooldown) || 0));
    try {
      await apiFetch("/api/secrets", {
        method: "PUT",
        body: JSON.stringify({
          engagementWebhook: {
            engagementId: engagement.id,
            ...(engWebhookUrl.trim() ? { url: engWebhookUrl.trim() } : {}),
            events: engWebhookEvents,
            cooldownSec,
          },
        }),
      });
      setEngWebhookUrl("");
      const meta = await apiFetch<SecretsMeta>("/api/secrets");
      setSecretsMeta(meta);
      setEngWebhookStatus({
        kind: "ok",
        text: `Engagement override for "${engagement.name}" saved cleanly to secrets.json (0600).`,
      });
    } catch (err) {
      setEngWebhookStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setEngWebhookBusy(false);
    }
  }

  async function sendTestEngagementWebhook() {
    if (!engagement) return;
    setEngWebhookBusy(true);
    setEngWebhookStatus(null);
    try {
      const res = await apiFetch<{ ok: boolean; status?: number; error?: string }>("/api/notifications/test", {
        method: "POST",
        body: JSON.stringify({ engagementId: engagement.id }),
      });
      setEngWebhookStatus({
        kind: res.ok ? "ok" : "error",
        text: res.ok
          ? `Test notification for "${engagement.name}" delivered (HTTP ${res.status ?? 200}).`
          : res.error || "Test failed",
      });
    } catch (err) {
      setEngWebhookStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setEngWebhookBusy(false);
    }
  }

  async function clearEngagementWebhook() {
    if (!engagement) return;
    setEngWebhookBusy(true);
    setEngWebhookStatus(null);
    try {
      await apiFetch("/api/secrets", {
        method: "PUT",
        body: JSON.stringify({
          engagementWebhook: {
            engagementId: engagement.id,
            clear: true,
          },
        }),
      });
      setEngWebhookUrl("");
      const meta = await apiFetch<SecretsMeta>("/api/secrets");
      setSecretsMeta(meta);
      setEngWebhookStatus({
        kind: "ok",
        text: `Engagement override for "${engagement.name}" cleared; using global webhook defaults.`,
      });
    } catch (err) {
      setEngWebhookStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setEngWebhookBusy(false);
    }
  }

  const currentEngOverride = engagement ? secretsMeta.engagementWebhooksMeta?.[engagement.id] : undefined;

  async function handleExportArchive() {
    if (!engagement || readOnly) return;
    setArchiveBusy(true);
    setArchiveStatus(null);
    try {
      const archive = await apiFetch<Record<string, unknown>>(
        `/api/engagements/${encodeURIComponent(engagement.id)}/archive`,
      );
      const blob = new Blob([JSON.stringify(archive, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${engagement.slug}-archive.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setArchiveStatus({
        kind: "ok",
        text: `Exported ${engagement.name} archive (${Array.isArray(archive.evidence) ? archive.evidence.length : 0} evidence records).`,
      });
    } catch (err) {
      setArchiveStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setArchiveBusy(false);
    }
  }

  async function handleImportArchiveFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || readOnly || !canImport) return;
    setArchiveBusy(true);
    setArchiveStatus(null);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const res = await apiFetch<{
        engagement: Engagement;
        remapped: boolean;
        chainValid: boolean;
        importedCounts: Record<string, number>;
      }>("/api/engagements/import", {
        method: "POST",
        body: JSON.stringify(parsed),
      });
      setArchiveStatus({
        kind: "ok",
        text: `Imported "${res.engagement.name}" (${res.importedCounts.findings ?? 0} findings, ${res.importedCounts.evidence ?? 0} evidence, chain ${res.chainValid ? "verified" : "invalid"}).`,
      });
      onEngagementImported?.(res.engagement);
    } catch (err) {
      setArchiveStatus({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setArchiveBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      {/* Appearance / Paper Theme */}
      <section className="rounded-xl border border-border bg-surface p-5 shadow-xs space-y-4">
        <div>
          <h2 id="appearance-heading" className="text-sm font-bold text-ink">Appearance</h2>
          <p className="text-xs text-ink-muted">
            Switch between Paper Light (default), Warm Ink Dark, or match your OS preference.
          </p>
        </div>

        <div role="group" aria-labelledby="appearance-heading" className="grid gap-3 md:grid-cols-3">
          <button
            type="button"
            aria-pressed={themeMode === "light"}
            onClick={() => onThemeChange("light")}
            className={`theme-light flex items-center justify-between rounded-xl border p-3.5 text-left transition ${
              themeMode === "light"
                ? "border-accent ring-1 ring-accent bg-canvas text-ink"
                : "border-border bg-canvas text-ink opacity-85 hover:opacity-100"
            }`}
          >
            <div>
              <div className="flex items-center gap-1.5 text-xs font-bold">
                <Sun className="h-3.5 w-3.5" />
                Paper Light
              </div>
              <div className="mt-0.5 text-[11px] opacity-75">Cotton paper · Deep sage ink</div>
            </div>
            <div className="flex gap-1">
              <span className="h-4 w-4 rounded border border-ink/20 bg-canvas" />
              <span className="h-4 w-4 rounded border border-ink/20 bg-accent" />
            </div>
          </button>

          <button
            type="button"
            aria-pressed={themeMode === "dark"}
            onClick={() => onThemeChange("dark")}
            className={`theme-dark flex items-center justify-between rounded-xl border p-3.5 text-left transition ${
              themeMode === "dark"
                ? "border-accent ring-1 ring-accent bg-canvas text-ink"
                : "border-border bg-canvas text-ink opacity-85 hover:opacity-100"
            }`}
          >
            <div>
              <div className="flex items-center gap-1.5 text-xs font-bold">
                <Moon className="h-3.5 w-3.5" />
                Warm Ink Dark
              </div>
              <div className="mt-0.5 text-[11px] opacity-75">Matte charcoal · Soft sage</div>
            </div>
            <div className="flex gap-1">
              <span className="h-4 w-4 rounded border border-ink/20 bg-canvas" />
              <span className="h-4 w-4 rounded border border-ink/20 bg-accent" />
            </div>
          </button>

          <button
            type="button"
            aria-pressed={themeMode === "system"}
            onClick={() => onThemeChange("system")}
            className={`flex items-center justify-between rounded-xl border p-3.5 text-left transition ${
              themeMode === "system"
                ? "border-accent bg-accent-surface text-accent-ink ring-1 ring-accent"
                : "border-border bg-canvas text-ink hover:bg-surface-hover"
            }`}
          >
            <div>
              <div className="flex items-center gap-1.5 text-xs font-bold">
                <Monitor className="h-3.5 w-3.5" />
                Follow System
              </div>
              <div className="mt-0.5 text-[11px] text-ink-muted">Syncs with macOS / OS appearance</div>
            </div>
          </button>
        </div>
      </section>

      <TelemetrySettingsSection telemetry={telemetry} />

      {/* OSINT API Keys */}
      {isAdmin && (
        <section className="rounded-xl border border-border bg-surface p-5 shadow-xs space-y-3">
          <div className="flex items-center gap-2">
            <Key className="h-4 w-4 text-accent" />
            <div>
              <h2 className="text-sm font-bold text-ink">Recon & OSINT Credentials</h2>
              <p className="text-xs text-ink-muted">
                Stored locally in <code>~/.riftor/secrets.json</code> (mode 0600) and injected into worker environments.
              </p>
            </div>
          </div>

          {notice && (
            <div className="rounded-lg border border-accent/30 bg-accent-surface px-3 py-2 text-xs font-medium text-accent-ink">
              {notice}
            </div>
          )}
          <ActionError message={credentials.error} />

          <form onSubmit={saveOsintSecrets} className="grid gap-3 md:grid-cols-3 items-end">
            <label className="text-xs text-ink-2">
              Shodan API Key
              <input
                type="password"
                value={shodanKey}
                onChange={(e) => setShodanKey(e.target.value)}
                placeholder={secretsMeta.shodanConfigured ? "•••••••• (configured)" : "Optional SHODAN_API_KEY"}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
              />
            </label>
            <label className="text-xs text-ink-2">
              GitHub Token
              <input
                type="password"
                value={githubToken}
                onChange={(e) => setGithubToken(e.target.value)}
                placeholder={secretsMeta.githubConfigured ? "•••••••• (configured)" : "Optional GITHUB_TOKEN"}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
              />
            </label>
            <div>
              <button
                type="submit"
                disabled={credentials.busy}
                className="w-full rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                {credentials.busy ? "Saving..." : "Save Credentials"}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Notifications (Webhook) — admin only */}
      {isAdmin && (
        <section className="rounded-xl border border-border bg-surface p-5 shadow-xs space-y-3">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-accent" />
            <div>
              <h2 className="text-sm font-bold text-ink">Notifications (Webhook)</h2>
              <p className="text-xs text-ink-muted">
                Send out-of-band alerts to Slack, Discord, ntfy, or a generic webhook URL stored in{" "}
                <code>~/.riftor/secrets.json</code> (0600).
              </p>
            </div>
          </div>

          {webhookStatus && (
            <div
              role={webhookStatus.kind === "error" ? "alert" : "status"}
              className={`rounded-lg border px-3 py-2 text-xs break-words ${
                webhookStatus.kind === "error"
                  ? "border-danger/30 bg-danger-surface text-danger"
                  : "border-accent/30 bg-accent-surface text-accent-ink"
              }`}
            >
              {webhookStatus.text}
            </div>
          )}

          <form onSubmit={saveWebhookSettings} className="space-y-3 min-w-0">
            <div className="grid gap-3 md:grid-cols-[1fr_11rem] min-w-0">
              <label className="block text-xs text-ink-2 min-w-0">
                Webhook URL
                <input
                  type="password"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder={
                    secretsMeta.webhookConfigured
                      ? "•••••••• (configured — enter to replace)"
                      : "https://hooks.slack.com/... or https://discord.com/api/webhooks/..."
                  }
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
                />
              </label>

              <label className="block text-xs text-ink-2 min-w-0">
                Cooldown (seconds)
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={webhookCooldownSec}
                  onChange={(e) => setWebhookCooldownSec(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
                />
              </label>
            </div>

            <div className="flex flex-wrap gap-3 text-xs text-ink-2">
              {WEBHOOK_EVENT_OPTIONS.map((opt) => (
                <label key={opt.id} className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={webhookEvents.includes(opt.id)}
                    onChange={() => toggleWebhookEvent(opt.id)}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={webhookBusy}
                className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                Save Webhook
              </button>
              <button
                type="button"
                disabled={webhookBusy || !secretsMeta.webhookConfigured}
                onClick={() => void sendTestWebhook()}
                className="rounded-lg border border-border bg-canvas px-3 py-2 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
              >
                Send Test Alert
              </button>
              {secretsMeta.webhookConfigured && (
                <button
                  type="button"
                  disabled={webhookBusy}
                  onClick={() => void clearWebhookUrl()}
                  className="rounded-lg border border-danger/30 bg-danger-surface px-3 py-2 text-xs font-semibold text-danger hover:opacity-90 disabled:opacity-50"
                >
                  Clear URL
                </button>
              )}
            </div>
          </form>

          {engagement && (
            <div className="rounded-lg border border-border bg-canvas p-4 space-y-3 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="min-w-0">
                  <h3 className="text-xs font-bold text-ink break-words">
                    Override for current engagement: {engagement.name}
                  </h3>
                  <p className="text-[11px] text-ink-muted">
                    Route alerts for this engagement to a dedicated channel or tighten quiet controls without affecting global settings.
                  </p>
                </div>
                <span
                  className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                    currentEngOverride
                      ? "border-accent/30 bg-accent-surface text-accent-ink"
                      : "border-border bg-surface text-ink-muted"
                  }`}
                >
                  {currentEngOverride ? "Override active" : "Using global defaults"}
                </span>
              </div>

              {engWebhookStatus && (
                <div
                  role={engWebhookStatus.kind === "error" ? "alert" : "status"}
                  className={`rounded-lg border px-3 py-2 text-xs break-words ${
                    engWebhookStatus.kind === "error"
                      ? "border-danger/30 bg-danger-surface text-danger"
                      : "border-accent/30 bg-accent-surface text-accent-ink"
                  }`}
                >
                  {engWebhookStatus.text}
                </div>
              )}

              <form onSubmit={saveEngagementWebhook} className="space-y-3 min-w-0">
                <div className="grid gap-3 md:grid-cols-[1fr_11rem] min-w-0">
                  <label className="block text-xs text-ink-2 min-w-0">
                    Override Webhook URL
                    <input
                      type="password"
                      value={engWebhookUrl}
                      onChange={(e) => setEngWebhookUrl(e.target.value)}
                      placeholder={
                        currentEngOverride?.configured
                          ? "•••••••• (configured — enter to replace)"
                          : "Optional — leave blank to use global URL"
                      }
                      className="mt-1 w-full rounded-lg border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-ink"
                    />
                  </label>

                  <label className="block text-xs text-ink-2 min-w-0">
                    Cooldown (seconds)
                    <input
                      type="number"
                      min={0}
                      step={1}
                      value={engWebhookCooldown}
                      onChange={(e) => setEngWebhookCooldown(e.target.value)}
                      placeholder={`Inherit (${secretsMeta.webhookCooldownSec ?? 0}s)`}
                      className="mt-1 w-full rounded-lg border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-ink"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap gap-3 text-xs text-ink-2">
                  {WEBHOOK_EVENT_OPTIONS.map((opt) => (
                    <label key={opt.id} className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={engWebhookEvents.includes(opt.id)}
                        onChange={() => toggleEngWebhookEvent(opt.id)}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="submit"
                    disabled={engWebhookBusy}
                    className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
                  >
                    Save Override
                  </button>
                  <button
                    type="button"
                    disabled={
                      engWebhookBusy || (!currentEngOverride?.configured && !secretsMeta.webhookConfigured)
                    }
                    onClick={() => void sendTestEngagementWebhook()}
                    className="rounded-lg border border-border bg-surface px-3 py-2 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
                  >
                    Test Override
                  </button>
                  <button
                    type="button"
                    disabled={engWebhookBusy || !currentEngOverride}
                    onClick={() => void clearEngagementWebhook()}
                    className="rounded-lg border border-danger/30 bg-danger-surface px-3 py-2 text-xs font-semibold text-danger hover:opacity-90 disabled:opacity-50"
                  >
                    Clear Override
                  </button>
                </div>
              </form>
            </div>
          )}
        </section>
      )}

      {/* Backup & Archive Transfer (hidden for viewer tokens) */}
      {!readOnly && (engagement || canImport) && (
        <section className="rounded-xl border border-border bg-surface p-5 shadow-xs space-y-3">
          <div className="flex items-center gap-2">
            <Archive className="h-4 w-4 text-accent" />
            <div>
              <h2 className="text-sm font-bold text-ink">Backup &amp; Archive Transfer</h2>
              <p className="text-xs text-ink-muted">
                Export or import full portable engagement archives with intact SHA-256 evidence chains, findings, and transcripts.
              </p>
            </div>
          </div>

          {archiveStatus && (
            <div
              role={archiveStatus.kind === "error" ? "alert" : "status"}
              className={`rounded-lg border px-3 py-2 text-xs break-words ${
                archiveStatus.kind === "error"
                  ? "border-danger/30 bg-danger-surface text-danger"
                  : "border-accent/30 bg-accent-surface text-accent-ink"
              }`}
            >
              {archiveStatus.text}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {engagement && (
              <button
                type="button"
                disabled={archiveBusy}
                onClick={() => void handleExportArchive()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-canvas px-3 py-2 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                Export Engagement Archive (.json)
              </button>
            )}
            {canImport && (
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-fg hover:opacity-90">
                <Upload className="h-3.5 w-3.5" />
                Import Archive (.json)
                <input
                  type="file"
                  accept="application/json,.json"
                  disabled={archiveBusy}
                  onChange={(e) => void handleImportArchiveFile(e)}
                  className="sr-only"
                />
              </label>
            )}
          </div>
        </section>
      )}

      {/* Optional Caido Integration (collapsed/hidden unless configured or toggled) */}
      {canAccessCaido && (
        <section className="rounded-xl border border-border bg-surface shadow-xs overflow-hidden">
          <button
            type="button"
            onClick={() => setCaidoExpanded((v) => !v)}
            className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-surface-hover"
          >
            <div className="flex items-center gap-2.5">
              <Activity className="h-4 w-4 text-ink-muted" />
              <div>
                <div className="text-sm font-bold text-ink">
                  Optional Integration: Caido Interception Proxy
                </div>
                <div className="text-xs text-ink-muted">
                  Disabled by default. Enable only if you run a local Caido instance and want proxy capture attached to evidence.
                </div>
              </div>
            </div>
            {caidoExpanded ? (
              <ChevronDown className="h-4 w-4 text-ink-muted" />
            ) : (
              <ChevronRight className="h-4 w-4 text-ink-muted" />
            )}
          </button>

          {caidoExpanded && engagement && (
            <div className="border-t border-border p-4 bg-canvas">
              <CaidoView key={engagement.id} engagement={engagement} findings={findings} readOnly={readOnly} />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
