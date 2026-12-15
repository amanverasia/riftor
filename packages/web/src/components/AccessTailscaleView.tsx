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
import { useAsyncAction } from "../lib/asyncAction.ts";
import { useCopy } from "../lib/clipboard.ts";
import { buildCopyLinkUrl } from "../lib/urlState.ts";
import { ActionError } from "./ActionError.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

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
  const [pendingRevoke, setPendingRevoke] = useState<AccessTokenRecord | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [label, setLabel] = useState("");
  const [role, setRole] = useState<AccessRole>("operator");
  const [engagementId, setEngagementId] = useState("");
  const [expiresHours, setExpiresHours] = useState("24");
  const [justCreated, setJustCreated] = useState<{ record: AccessTokenRecord; rawToken: string } | null>(null);
  const { copy, copied, failed } = useCopy();
  const creation = useAsyncAction();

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

  function createToken(e: React.FormEvent) {
    e.preventDefault();
    void creation.run(async () => {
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
    });
  }

  async function revokeToken(id: string): Promise<string | null> {
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      await apiFetch(`/api/access/tokens/${id}`, { method: "DELETE" });
      setTokens((prev) =>
        prev.map((t) => (t.id === id ? { ...t, revokedAt: new Date().toISOString() } : t)),
      );
      setPendingRevoke(null);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      setRevokeError(msg);
      return msg;
    } finally {
      setRevokeBusy(false);
    }
  }

  const currentToken = getStoredToken() || "";
  const buildPairingUrl = (base: string, tok: string) => `${base}/#token=${tok}`;
  // "Copy link" must never embed the master/admin token (see buildCopyLinkUrl).
  const currentTokenHidden = principal?.isMaster || principal?.role === "admin";

  return (
    <div className="mx-auto w-full max-w-6xl min-w-0 space-y-4">
      {/* Tailscale Node Status */}
      <div className="space-y-4 rounded-xl border border-border bg-surface p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Globe className={`h-5 w-5 ${ts?.running ? "text-accent" : "text-ink-muted"}`} />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-ink">Tailscale Remote Access</h2>
                {ts && (
                  <span className="rounded border border-border-soft bg-canvas px-2 py-0.5 font-mono text-[10px] text-info">
                    bind={ts.bindMode}
                  </span>
                )}
                {ts && (
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                      ts.running
                        ? "bg-accent-surface text-accent-ink"
                        : "bg-danger-surface text-danger"
                    }`}
                  >
                    {ts.backendState}
                  </span>
                )}
              </div>
              <p className="text-xs text-ink-muted">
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
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                  ts.serveUrl
                    ? "border-accent/40 bg-accent-surface text-accent-ink"
                    : "border-border bg-canvas text-ink hover:bg-surface-hover"
                }`}
              >
                <Lock className="h-3.5 w-3.5" />
                {ts.serveUrl ? "Disable Tailscale HTTPS" : "Enable Tailscale HTTPS (serve)"}
              </button>
            )}
            <button
              onClick={refresh}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-hover"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>

        {ts?.bindMode === "loopback" && (
          <div className="rounded-lg border border-warn/30 bg-warn-surface p-3 text-xs text-warn">
            Control Plane is currently bound to <code>127.0.0.1</code> only. To let your other
            machines or teammates connect over Tailscale, start Riftor with:
            <pre className="mt-1.5 rounded border border-border bg-code-bg p-2 font-mono text-[11px] text-ink">
              bun run riftor start --tailscale
            </pre>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-lg border border-danger/35 bg-danger-surface p-2.5 text-xs text-danger">
            {errorMsg}
          </div>
        )}

        {ts && (
          <div className="grid gap-2 sm:grid-cols-2">
            {Object.entries(ts.reachableUrls).map(([k, url]) => {
              if (!url) return null;
              const full = buildCopyLinkUrl(url, currentToken || null, principal);
              return (
                <div
                  key={k}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border-soft bg-canvas px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="text-[10px] font-bold uppercase text-ink-muted">{k}</div>
                    <div className="truncate font-mono text-ink">{url}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copy(full, k)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:bg-surface-hover"
                  >
                    {copied(k) ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
                    {failed(k) ? "Copy failed" : "Copy link"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {currentTokenHidden && (
          <p className="text-xs text-ink-muted">
            Copied links omit your token — the master/admin token is never placed in a shareable link.
            Issue a scoped token below for teammates, or paste your token on the sign-in screen yourself.
          </p>
        )}
      </div>

      {/* Multi-User Scoped Token Sharing */}
      {isAdmin ? (
        <div className="grid gap-4 lg:grid-cols-5">
          <form
            onSubmit={createToken}
            className="min-w-0 space-y-3 rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-2"
          >
            <div className="flex items-center gap-2">
              <UserPlus className="h-4 w-4 text-accent" />
              <h3 className="text-sm font-bold text-ink">Issue Scoped Tailscale Token</h3>
            </div>
            <p className="text-xs text-ink-muted">
              Share access to another machine or teammate without giving away your master token.
            </p>
            <label className="block text-xs font-medium text-ink-2">
              Label / User
              <input
                required
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="aman-ipad / teammate-bob"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-ink-2">
                Role
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as AccessRole)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                >
                  <option value="operator">operator (run & approve)</option>
                  <option value="viewer">viewer (read-only)</option>
                  <option value="admin">admin (full access)</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-ink-2">
                Expiry (hours, 0 = never)
                <input
                  value={expiresHours}
                  onChange={(e) => setExpiresHours(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
                />
              </label>
            </div>
            <label className="block text-xs font-medium text-ink-2">
              Engagement Scope
              <select
                value={engagementId}
                onChange={(e) => setEngagementId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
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
              disabled={creation.busy}
              className="w-full rounded-lg bg-accent py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
            >
              {creation.busy ? "Generating..." : "Generate Scoped Token"}
            </button>
            <ActionError prefix="Could not create the token" message={creation.error} />

            {justCreated && (
              <div className="space-y-2 rounded-lg border border-accent/35 bg-accent-surface p-3 text-xs">
                <div className="font-semibold text-accent-ink">
                  Created for {justCreated.record.label} (shown once)
                </div>
                <div className="break-all rounded border border-border bg-code-bg p-2 font-mono text-[11px] text-ink">
                  {justCreated.rawToken}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => void copy(justCreated.rawToken, "new-raw")}
                    className="rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink"
                  >
                    {copied("new-raw") ? "Copied token!" : failed("new-raw") ? "Copy failed" : "Copy token"}
                  </button>
                  {(ts?.reachableUrls.tailscaleDns || ts?.reachableUrls.tailscaleIp || ts?.reachableUrls.local) && (
                    <button
                      type="button"
                      onClick={() =>
                        void copy(
                          buildPairingUrl(
                            ts?.reachableUrls.serve ||
                              ts?.reachableUrls.tailscaleDns ||
                              ts?.reachableUrls.tailscaleIp ||
                              ts?.reachableUrls.local ||
                              window.location.origin,
                            justCreated.rawToken,
                          ),
                          "new-url",
                        )
                      }
                      className="rounded bg-accent px-2 py-1 text-[11px] font-semibold text-accent-fg"
                    >
                      {copied("new-url") ? "Copied link!" : failed("new-url") ? "Copy failed" : "Copy Tailscale Pair Link"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </form>

          <div className="min-w-0 space-y-3 rounded-xl border border-border bg-surface p-4 shadow-xs lg:col-span-3">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-info" />
              <h3 className="text-sm font-bold text-ink">Issued Access Tokens ({tokens.length})</h3>
            </div>
            <div className="space-y-2">
              {tokens.length === 0 ? (
                <p className="text-xs text-ink-muted">No scoped tokens issued yet.</p>
              ) : (
                tokens.map((t) => (
                  <div
                    key={t.id}
                    className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border-soft bg-canvas px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-ink">{t.label}</span>
                        <span className="rounded border border-border-soft bg-surface px-1.5 py-0.5 font-mono text-[10px] text-info">
                          {t.role}
                        </span>
                        {t.revokedAt && (
                          <span className="rounded bg-danger-surface px-1.5 py-0.5 font-mono text-[10px] text-danger">
                            revoked
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 break-all font-mono text-[10px] text-ink-muted">
                        {t.tokenPrefix}… · eng={t.engagementId || "*"} ·{" "}
                        {t.expiresAt ? `expires ${new Date(t.expiresAt).toLocaleString()}` : "no expiry"}
                        {t.lastUsedAt ? ` · last used ${new Date(t.lastUsedAt).toLocaleTimeString()}` : ""}
                      </div>
                    </div>
                    {!t.revokedAt && (
                      <button
                        onClick={() => {
                          setRevokeError(null);
                          setPendingRevoke(t);
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-danger/35 px-2.5 py-1 text-[11px] font-medium text-danger hover:bg-danger-surface"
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
        <div className="flex items-center gap-2 rounded-xl border border-border bg-surface p-4 text-xs text-ink-muted">
          <Shield className="h-4 w-4 text-ink-muted" />
          Signed in as <strong className="text-ink">{principal?.label}</strong> ({principal?.role}). Admin role is required to issue or revoke access tokens.
        </div>
      )}

      <ConfirmDialog
        open={pendingRevoke !== null}
        title={pendingRevoke ? `Revoke access token "${pendingRevoke.label}"?` : "Revoke access token?"}
        message={
          pendingRevoke
            ? `Anyone using the ${pendingRevoke.role} token ${pendingRevoke.tokenPrefix}… loses access immediately. This cannot be undone; issue a new token if needed.`
            : ""
        }
        confirmLabel="Revoke token"
        busy={revokeBusy}
        error={revokeError}
        onCancel={() => {
          if (!revokeBusy) setPendingRevoke(null);
        }}
        onConfirm={() => {
          if (pendingRevoke) void revokeToken(pendingRevoke.id);
        }}
      />
    </div>
  );
}
