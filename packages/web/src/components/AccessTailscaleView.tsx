import { useEffect, useState } from "react";
import type {
  AccessRole,
  AccessTokenRecord,
  AuthPrincipal,
  Engagement,
  TailscaleStatus,
} from "@riftor/contracts";
import { Check, Copy, Globe, KeyRound, Lock, RefreshCw, Shield, Trash2, UserPlus } from "lucide-react";
import { apiFetch, getStoredToken } from "../api.ts";

interface Props {
  engagements: Engagement[];
  principal: AuthPrincipal | null;
}

export function AccessTailscaleView({ engagements, principal }: Props) {
  const [ts, setTs] = useState<TailscaleStatus | null>(null);
  const [tokens, setTokens] = useState<AccessTokenRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [serveBusy, setServeBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Create token form
  const [label, setLabel] = useState("");
  const [role, setRole] = useState<AccessRole>("operator");
  const [engagementId, setEngagementId] = useState("");
  const [expiresHours, setExpiresHours] = useState("24");
  const [justCreated, setJustCreated] = useState<{ record: AccessTokenRecord; rawToken: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const isAdmin = principal?.role === "admin";

  async function refresh() {
    setLoading(true);
    setErrorMsg(null);
    try {
      const status = await apiFetch<TailscaleStatus>("/api/tailscale/status");
      setTs(status);
      if (isAdmin) {
        const tokRes = await apiFetch<{ tokens: AccessTokenRecord[] }>("/api/access/tokens");
        setTokens(tokRes.tokens);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [isAdmin]);

  async function copy(key: string, value: string) {
    await navigator.clipboard.writeText(value).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  }

  async function toggleServe(enable: boolean) {
    setServeBusy(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ ok: boolean; status: TailscaleStatus; error?: string }>(
        "/api/tailscale/serve",
        { method: "POST", body: JSON.stringify({ enable }) },
      );
      setTs(res.status);
      if (!res.ok && res.error) setErrorMsg(res.error);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setServeBusy(false);
    }
  }

  async function createToken(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    try {
      const hrs = Number(expiresHours);
      const res = await apiFetch<{ record: AccessTokenRecord; rawToken: string }>("/api/access/tokens", {
        method: "POST",
        body: JSON.stringify({
          label: label.trim() || "tailscale-peer",
          role,
          engagementId: engagementId || undefined,
          expiresInHours: hrs > 0 ? hrs : undefined,
        }),
      });
      setJustCreated(res);
      setTokens((prev) => [res.record, ...prev]);
      setLabel("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function revokeToken(id: string) {
    await apiFetch(`/api/access/tokens/${id}`, { method: "DELETE" });
    setTokens((prev) =>
      prev.map((t) => (t.id === id ? { ...t, revokedAt: new Date().toISOString() } : t)),
    );
  }

  const currentToken = getStoredToken() || "";
  const buildPairingUrl = (base: string, tok: string) => `${base}/#token=${tok}`;

  return (
    <div className="space-y-4">
      {/* Tailscale Node Status */}
      <div className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Globe className={`h-5 w-5 ${ts?.running ? "text-emerald-400" : "text-slate-500"}`} />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-100">Tailscale Remote Access</h2>
                {ts && (
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                    bind={ts.bindMode}
                  </span>
                )}
                {ts && (
                  <span
                    className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                      ts.running
                        ? "bg-emerald-950/70 text-emerald-300"
                        : "bg-rose-950/70 text-rose-300"
                    }`}
                  >
                    {ts.backendState}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400">
                {ts?.self
                  ? `${ts.self.hostName} · ${ts.self.dnsName} (${ts.self.ips[0] ?? ""})`
                  : ts?.error || "Inspecting tailnet node..."}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isAdmin && ts?.running && ts.self?.httpsCapable && (
              <button
                disabled={serveBusy}
                onClick={() => toggleServe(!ts.serveUrl)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                  ts.serveUrl
                    ? "border-emerald-600/50 bg-emerald-950/40 text-emerald-300"
                    : "border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                }`}
              >
                <Lock className="h-3.5 w-3.5" />
                {ts.serveUrl ? "Disable Tailscale HTTPS" : "Enable Tailscale HTTPS (serve)"}
              </button>
            )}
            <button
              onClick={refresh}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>

        {ts?.bindMode === "loopback" && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 p-3 text-xs text-amber-200">
            Control Plane is currently bound to <code>127.0.0.1</code> only. To let your other
            machines or teammates connect over Tailscale, start Riftor with:
            <pre className="mt-1.5 rounded bg-black/50 p-2 font-mono text-[11px] text-amber-100">
              bun run riftor start --tailscale
            </pre>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-lg border border-rose-800/60 bg-rose-950/40 p-2.5 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}

        {ts && (
          <div className="grid gap-2 sm:grid-cols-2">
            {Object.entries(ts.reachableUrls).map(([k, url]) => {
              if (!url) return null;
              const full = currentToken ? buildPairingUrl(url, currentToken) : url;
              return (
                <div
                  key={k}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{k}</div>
                    <div className="truncate font-mono text-slate-200">{url}</div>
                  </div>
                  <button
                    onClick={() => copy(k, full)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                  >
                    {copiedKey === k ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    Copy link
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Multi-User Scoped Token Sharing */}
      {isAdmin ? (
        <div className="grid gap-4 lg:grid-cols-5">
          <form
            onSubmit={createToken}
            className="space-y-3 rounded-xl border border-slate-800 bg-[#0d121b] p-4 lg:col-span-2"
          >
            <div className="flex items-center gap-2">
              <UserPlus className="h-4 w-4 text-rose-400" />
              <h3 className="text-sm font-semibold text-slate-100">Issue Scoped Tailscale Token</h3>
            </div>
            <p className="text-xs text-slate-400">
              Share access to another machine or teammate without giving away your master token.
            </p>
            <label className="block text-xs text-slate-400">
              Label / User
              <input
                required
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="aman-ipad / teammate-bob"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-slate-400">
                Role
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as AccessRole)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                >
                  <option value="operator">operator (run & approve)</option>
                  <option value="viewer">viewer (read-only)</option>
                  <option value="admin">admin (full access)</option>
                </select>
              </label>
              <label className="block text-xs text-slate-400">
                Expiry (hours, 0 = never)
                <input
                  value={expiresHours}
                  onChange={(e) => setExpiresHours(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                />
              </label>
            </div>
            <label className="block text-xs text-slate-400">
              Engagement Scope
              <select
                value={engagementId}
                onChange={(e) => setEngagementId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              >
                <option value="">All engagements</option>
                {engagements.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name} ({e.scope.target})
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="w-full rounded-lg bg-rose-600 py-2 text-xs font-semibold text-white hover:bg-rose-500"
            >
              Generate Scoped Token
            </button>

            {justCreated && (
              <div className="space-y-2 rounded-lg border border-emerald-600/40 bg-emerald-950/20 p-3 text-xs">
                <div className="font-semibold text-emerald-300">
                  Created for {justCreated.record.label} (shown once)
                </div>
                <div className="break-all rounded bg-black/50 p-2 font-mono text-[11px] text-slate-200">
                  {justCreated.rawToken}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => copy("new-raw", justCreated.rawToken)}
                    className="rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-200"
                  >
                    {copiedKey === "new-raw" ? "Copied token!" : "Copy token"}
                  </button>
                  {(ts?.reachableUrls.tailscaleDns || ts?.reachableUrls.tailscaleIp || ts?.reachableUrls.local) && (
                    <button
                      type="button"
                      onClick={() =>
                        copy(
                          "new-url",
                          buildPairingUrl(
                            ts?.reachableUrls.serve ||
                              ts?.reachableUrls.tailscaleDns ||
                              ts?.reachableUrls.tailscaleIp ||
                              ts?.reachableUrls.local ||
                              window.location.origin,
                            justCreated.rawToken,
                          ),
                        )
                      }
                      className="rounded bg-emerald-700 px-2 py-1 text-[11px] font-semibold text-white"
                    >
                      {copiedKey === "new-url" ? "Copied link!" : "Copy Tailscale Pair Link"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </form>

          <div className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-3 lg:col-span-3">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-sky-400" />
              <h3 className="text-sm font-semibold text-slate-100">Issued Access Tokens ({tokens.length})</h3>
            </div>
            <div className="space-y-2">
              {tokens.length === 0 ? (
                <p className="text-xs text-slate-500">No scoped tokens issued yet.</p>
              ) : (
                tokens.map((t) => (
                  <div
                    key={t.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-slate-800/80 bg-slate-900/40 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-100">{t.label}</span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                          {t.role}
                        </span>
                        {t.revokedAt && (
                          <span className="rounded bg-rose-950 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                            revoked
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                        {t.tokenPrefix}… · eng={t.engagementId || "*"} ·{" "}
                        {t.expiresAt ? `expires ${new Date(t.expiresAt).toLocaleString()}` : "no expiry"}
                        {t.lastUsedAt ? ` · last used ${new Date(t.lastUsedAt).toLocaleTimeString()}` : ""}
                      </div>
                    </div>
                    {!t.revokedAt && (
                      <button
                        onClick={() => revokeToken(t.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-800/60 px-2.5 py-1 text-[11px] text-rose-300 hover:bg-rose-950/40"
                      >
                        <Trash2 className="h-3 w-3" />
                        Revoke
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-[#0d121b] p-4 text-xs text-slate-400">
          <Shield className="h-4 w-4 text-slate-500" />
          Signed in as <strong className="text-slate-200">{principal?.label}</strong> ({principal?.role}). Admin role is required to issue or revoke access tokens.
        </div>
      )}
    </div>
  );
}
