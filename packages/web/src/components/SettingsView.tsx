import { useEffect, useState } from "react";
import type { Engagement, Finding } from "@riftor/contracts";
import { Activity, Archive, Bell, ChevronDown, ChevronRight, Download, Key, Monitor, Moon, Sun, Upload } from "lucide-react";
import { apiFetch } from "../api.ts";
import { applyTheme, getSavedTheme, type ThemeMode } from "../theme.ts";
import { CaidoView } from "./CaidoView.tsx";

interface Props {
  engagement: Engagement | null;
  findings: Finding[];
  isAdmin: boolean;
  canImport?: boolean;
  /** Viewer tokens: hide controls that change integration settings or evidence. */
  readOnly?: boolean;
  onEngagementImported?: (engagement: Engagement) => void;
}

const WEBHOOK_EVENT_OPTIONS = [
  { id: "approval.created", label: "Pending approvals" },
  { id: "finding.critical_high", label: "Critical / High findings" },
  { id: "machine.offline", label: "Machine offline" },
  { id: "budget.exceeded", label: "Budget exceeded" },
] as const;

export function SettingsView({
  engagement,
  findings,
  isAdmin,
  canImport = false,
  readOnly = false,
  onEngagementImported,
}: Props) {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedTheme());
  const [shodanKey, setShodanKey] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEvents, setWebhookEvents] = useState<string[]>([
    "approval.created",
    "finding.critical_high",
    "machine.offline",
    "budget.exceeded",
  ]);
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [webhookStatus, setWebhookStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [secretsMeta, setSecretsMeta] = useState<{
    caidoUrl?: string;
    caidoTokenConfigured?: boolean;
    shodanConfigured?: boolean;
    githubConfigured?: boolean;
    webhookConfigured?: boolean;
    webhookEvents?: string[];
  }>({});
  const [caidoExpanded, setCaidoExpanded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveStatus, setArchiveStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    void apiFetch<{
      caidoUrl?: string;
      caidoTokenConfigured?: boolean;
      shodanConfigured?: boolean;
      githubConfigured?: boolean;
      webhookConfigured?: boolean;
      webhookEvents?: string[];
    }>("/api/secrets")
      .then((res) => {
        setSecretsMeta(res);
        if (Array.isArray(res.webhookEvents)) {
          setWebhookEvents(res.webhookEvents);
        }
        if (res.caidoTokenConfigured || res.caidoUrl) {
          setCaidoExpanded(true);
        }
      })
      .catch(() => {});
  }, [isAdmin]);

  function selectTheme(next: ThemeMode) {
    setThemeMode(next);
    applyTheme(next);
  }

  async function saveOsintSecrets(e: React.FormEvent) {
    e.preventDefault();
    await apiFetch("/api/secrets", {
      method: "PUT",
      body: JSON.stringify({
        ...(shodanKey.trim() ? { shodanApiKey: shodanKey.trim() } : {}),
        ...(githubToken.trim() ? { githubToken: githubToken.trim() } : {}),
      }),
    });
    setShodanKey("");
    setGithubToken("");
    const meta = await apiFetch<typeof secretsMeta>("/api/secrets");
    setSecretsMeta(meta);
    setNotice("API keys saved cleanly to secrets.json (0600).");
    setTimeout(() => setNotice(null), 3000);
  }

  function toggleWebhookEvent(id: string) {
    setWebhookEvents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function saveWebhookSettings(e: React.FormEvent) {
    e.preventDefault();
    setWebhookBusy(true);
    setWebhookStatus(null);
    try {
      await apiFetch("/api/secrets", {
        method: "PUT",
        body: JSON.stringify({
          ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
          webhookEvents,
        }),
      });
      setWebhookUrl("");
      const meta = await apiFetch<typeof secretsMeta>("/api/secrets");
      setSecretsMeta(meta);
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
      const meta = await apiFetch<typeof secretsMeta>("/api/secrets");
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
          <h2 className="text-sm font-bold text-ink">Appearance</h2>
          <p className="text-xs text-ink-muted">
            Switch between Paper Light (default), Warm Ink Dark, or match your OS preference.
          </p>
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          <button
            type="button"
            onClick={() => selectTheme("light")}
            className={`flex items-center justify-between rounded-xl border p-3.5 text-left transition ${
              themeMode === "light"
                ? "border-accent ring-1 ring-accent bg-[#F6F3EC] text-[#1C1A17]"
                : "border-border bg-[#F6F3EC] text-[#1C1A17] opacity-85 hover:opacity-100"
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
              <span className="h-4 w-4 rounded border border-black/15 bg-[#F6F3EC]" />
              <span className="h-4 w-4 rounded border border-black/15 bg-[#2B5946]" />
            </div>
          </button>

          <button
            type="button"
            onClick={() => selectTheme("dark")}
            className={`flex items-center justify-between rounded-xl border p-3.5 text-left transition ${
              themeMode === "dark"
                ? "border-accent ring-1 ring-accent bg-[#141311] text-[#ECE7DD]"
                : "border-border bg-[#141311] text-[#ECE7DD] opacity-85 hover:opacity-100"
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
              <span className="h-4 w-4 rounded border border-white/15 bg-[#141311]" />
              <span className="h-4 w-4 rounded border border-white/15 bg-[#72AD92]" />
            </div>
          </button>

          <button
            type="button"
            onClick={() => selectTheme("system")}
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
                className="w-full rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
              >
                Save Credentials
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

          <form onSubmit={saveWebhookSettings} className="space-y-3">
            <label className="block text-xs text-ink-2">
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
    </div>
  );
}
