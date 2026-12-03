import { useEffect, useState } from "react";
import type { Engagement, Finding } from "@riftor/contracts";
import { Activity, ChevronDown, ChevronRight, Key, Monitor, Moon, Sun } from "lucide-react";
import { apiFetch } from "../api.ts";
import { applyTheme, getSavedTheme, type ThemeMode } from "../theme.ts";
import { CaidoView } from "./CaidoView.tsx";

interface Props {
  engagement: Engagement | null;
  findings: Finding[];
  isAdmin: boolean;
  /** Viewer tokens: hide controls that change integration settings or evidence. */
  readOnly?: boolean;
}

export function SettingsView({ engagement, findings, isAdmin, readOnly = false }: Props) {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedTheme());
  const [shodanKey, setShodanKey] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [secretsMeta, setSecretsMeta] = useState<{
    caidoUrl?: string;
    caidoTokenConfigured?: boolean;
    shodanConfigured?: boolean;
    githubConfigured?: boolean;
  }>({});
  const [caidoExpanded, setCaidoExpanded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    void apiFetch<{
      caidoUrl?: string;
      caidoTokenConfigured?: boolean;
      shodanConfigured?: boolean;
      githubConfigured?: boolean;
    }>("/api/secrets")
      .then((res) => {
        setSecretsMeta(res);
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
