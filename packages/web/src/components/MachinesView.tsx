import { useEffect, useRef, useState } from "react";
import type {
  Machine,
  NodeJoinTokenRecord,
  TailscalePeer,
  TailscaleStatus,
} from "@riftor/contracts";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Globe,
  Link2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import { apiFetch } from "../api.ts";
import { formatMachineStatusLabel } from "../lib/attentionQueue.ts";
import { useModalFocus } from "../lib/useModalFocus.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

interface Props {
  machines: Machine[];
  isAdmin?: boolean;
  readOnly?: boolean;
  /** False for engagement-scoped tokens: probing a machine is install-wide (#195). */
  canManageInstall?: boolean;
  highlightMachineId?: string | null;
  onMachineUpdated: (m: Machine) => void;
  onMachineDeleted: (id: string) => void;
}

export function MachinesView({
  machines,
  isAdmin = true,
  readOnly = false,
  canManageInstall = true,
  highlightMachineId,
  onMachineUpdated,
  onMachineDeleted,
}: Props) {
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeErrors, setProbeErrors] = useState<Record<string, string>>({});
  const [peers, setPeers] = useState<TailscalePeer[]>([]);
  const [pendingRemove, setPendingRemove] = useState<Machine | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [pendingRevokeToken, setPendingRevokeToken] = useState<NodeJoinTokenRecord | null>(null);
  const [revokeTokenBusy, setRevokeTokenBusy] = useState(false);
  const [revokeTokenError, setRevokeTokenError] = useState<string | null>(null);

  // Node relay token onboarding
  const [nodeTokens, setNodeTokens] = useState<NodeJoinTokenRecord[]>([]);
  const [nodeLabel, setNodeLabel] = useState("kali-node");
  const [createdJoin, setCreatedJoin] = useState<{
    record: NodeJoinTokenRecord;
    rawToken: string;
    joinCommand: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Agentless SSH Fallback modal + collapse
  const [showSshFallback, setShowSshFallback] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const addMachineRef = useRef<HTMLFormElement>(null);
  useModalFocus(showAdd, addMachineRef);
  const [name, setName] = useState("");
  const [sshTarget, setSshTarget] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshIdentityFile, setSshIdentityFile] = useState("");
  const [remoteWorkdir, setRemoteWorkdir] = useState("/tmp/riftor");

  useEffect(() => {
    void apiFetch<TailscaleStatus>("/api/tailscale/status")
      .then((s) =>
        setPeers(s.peers.filter((p) => p.os.toLowerCase() !== "ios" && p.os.toLowerCase() !== "android")),
      )
      .catch(() => {});
    if (isAdmin) {
      void apiFetch<{ tokens: NodeJoinTokenRecord[] }>("/api/nodes/tokens")
        .then((r) => setNodeTokens(r.tokens))
        .catch(() => {});
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!showAdd) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowAdd(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showAdd]);

  async function copy(key: string, val: string) {
    await navigator.clipboard.writeText(val).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  }

  async function createNodeToken(e: React.FormEvent) {
    e.preventDefault();
    const res = await apiFetch<{
      record: NodeJoinTokenRecord;
      rawToken: string;
      joinCommand: string;
    }>("/api/nodes/tokens", {
      method: "POST",
      body: JSON.stringify({ label: nodeLabel.trim() || "kali-node", expiresInHours: 168 }),
    });
    setCreatedJoin(res);
    setNodeTokens((prev) => [res.record, ...prev]);
  }

  async function revokeNodeToken(id: string) {
    setRevokeTokenBusy(true);
    setRevokeTokenError(null);
    try {
      await apiFetch(`/api/nodes/tokens/${id}`, { method: "DELETE" });
      setNodeTokens((prev) =>
        prev.map((t) => (t.id === id ? { ...t, revokedAt: new Date().toISOString() } : t)),
      );
      setPendingRevokeToken(null);
    } catch (err) {
      setRevokeTokenError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokeTokenBusy(false);
    }
  }

  async function probe(id: string) {
    setProbingId(id);
    try {
      const res = await apiFetch<{ machine: Machine; error?: string }>(`/api/machines/${id}/probe`, {
        method: "POST",
      });
      onMachineUpdated(res.machine);
      if (res.error) {
        setProbeErrors((prev) => ({ ...prev, [id]: res.error! }));
      } else {
        setProbeErrors((prev) => {
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
      }
    } finally {
      setProbingId(null);
    }
  }

  async function addMachine(e: React.FormEvent) {
    e.preventDefault();
    const res = await apiFetch<{ machine: Machine }>("/api/machines", {
      method: "POST",
      body: JSON.stringify({
        name,
        kind: "ssh",
        sshTarget,
        sshPort: Number(sshPort) || 22,
        sshIdentityFile: sshIdentityFile.trim() || undefined,
        remoteWorkdir: remoteWorkdir.trim() || undefined,
      }),
    });
    onMachineUpdated(res.machine);
    setShowAdd(false);
    setName("");
    setSshTarget("");
    void probe(res.machine.id);
  }

  async function removeMachine(id: string) {
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await apiFetch(`/api/machines/${id}`, { method: "DELETE" });
      onMachineDeleted(id);
      setPendingRemove(null);
    } catch (err) {
      setRemoveError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoveBusy(false);
    }
  }

  function prefillFromPeer(peer: TailscalePeer) {
    setName(peer.hostName);
    const defaultUser = peer.hostName.toLowerCase().includes("kali") ? "kali" : "root";
    setSshTarget(`${defaultUser}@${peer.dnsName || peer.ips[0] || peer.hostName}`);
    setShowSshFallback(true);
    setShowAdd(true);
  }

  return (
    <div className="mx-auto w-full max-w-6xl min-w-0 space-y-5">
      {/* Primary: Node Relay Onboarding */}
      <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-surface p-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Link2 className="h-4 w-4 text-accent" />
              <h2 className="text-sm font-bold text-ink">
                Enroll Execution Node (<code className="font-mono">riftor node join</code>)
              </h2>
              {readOnly && (
                <span className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                  Viewer · read-only
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-ink-muted">
              Preferred over SSH: runs an outbound auto-reconnecting WebSocket daemon on Kali/VPS boxes (works behind NAT/Tailscale, keeps remote agents alive if your laptop sleeps, and delivers the extension automatically).
            </p>
          </div>
          {isAdmin && (
            <form onSubmit={createNodeToken} className="flex items-center gap-2">
              <input
                value={nodeLabel}
                onChange={(e) => setNodeLabel(e.target.value)}
                placeholder="office-kali"
                className="w-36 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
              >
                <Plus className="h-3.5 w-3.5" />
                Generate Join Token
              </button>
            </form>
          )}
        </div>

        {createdJoin && (
          <div className="rounded-lg border border-accent/30 bg-accent-surface p-3 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-accent-ink">
              <span>Run on {createdJoin.record.label} (shown once)</span>
              <button
                type="button"
                onClick={() => copy("join-cmd", createdJoin.joinCommand)}
                className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-semibold text-ink hover:bg-surface-hover"
              >
                {copiedKey === "join-cmd" ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
                {copiedKey === "join-cmd" ? "Copied" : "Copy command"}
              </button>
            </div>
            <pre className="max-w-full overflow-x-auto rounded-md border border-border bg-code-bg p-2.5 font-mono text-[11px] text-ink">
              {createdJoin.joinCommand}
            </pre>
          </div>
        )}

        {isAdmin && nodeTokens.length > 0 && (
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3 pt-1">
            {nodeTokens.slice(0, 6).map((t) => (
              <div
                key={t.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border-soft bg-canvas px-2.5 py-1.5 text-[11px]"
              >
                <div className="min-w-0">
                  <div className="truncate font-semibold text-ink">{t.label}</div>
                  <div className="font-mono text-[10px] text-ink-muted">
                    {t.tokenPrefix}… · {t.machineId || "pending"} {t.revokedAt ? "· REVOKED" : ""}
                  </div>
                </div>
                {!t.revokedAt && (
                  <button
                    type="button"
                    onClick={() => {
                      setRevokeTokenError(null);
                      setPendingRevokeToken(t);
                    }}
                    className="rounded border border-danger/30 px-2 py-0.5 text-[10px] font-medium text-danger hover:bg-danger-surface"
                  >
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Fleet Inventory */}
      <div className="grid gap-4 md:grid-cols-2">
        {machines.map((m) => (
          <div
            key={m.id}
            className={`min-w-0 overflow-hidden rounded-xl border border-border bg-surface p-4 shadow-xs space-y-3 ${
              highlightMachineId === m.id ? "ring-2 ring-accent" : ""
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <Server className="h-5 w-5 shrink-0 text-accent" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h3 className="truncate text-sm font-bold text-ink">{m.name}</h3>
                    <span className="rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                      {m.kind === "remote_daemon" ? "Node Relay" : m.kind === "ssh" ? "SSH" : "Local"}
                    </span>
                    {m.capabilities.isKali && (
                      <span className="rounded bg-info-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-info">
                        KALI
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                        m.status === "online"
                          ? "bg-accent-surface text-accent-ink"
                          : m.status === "offline"
                            ? "bg-danger-surface text-danger"
                            : m.status === "degraded"
                              ? "bg-warn-surface text-warn"
                              : "bg-surface-hover text-ink-muted"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          m.status === "online"
                            ? "bg-accent"
                            : m.status === "offline"
                              ? "bg-danger"
                              : m.status === "degraded"
                                ? "bg-warn"
                                : "bg-ink-muted/60"
                        }`}
                      />
                      {formatMachineStatusLabel(m.status)}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
                    {m.kind === "local"
                      ? "localhost (control plane)"
                      : m.kind === "remote_daemon"
                        ? `${m.capabilities.hostname} · outbound WS relay`
                        : m.sshTarget}{" "}
                    · {m.capabilities.os}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {!readOnly && canManageInstall && (
                  <button
                    type="button"
                    onClick={() => probe(m.id)}
                    disabled={probingId === m.id}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-hover"
                  >
                    <RefreshCw className={`h-3 w-3 ${probingId === m.id ? "animate-spin" : ""}`} />
                    Probe
                  </button>
                )}
                {isAdmin && m.kind !== "local" && (
                  <button
                    type="button"
                    aria-label={`Remove machine ${m.name}`}
                    onClick={() => {
                      setRemoveError(null);
                      setPendingRemove(m);
                    }}
                    className="rounded-lg border border-danger/30 p-1.5 text-danger hover:bg-danger-surface"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {probeErrors[m.id] && (
              <div className="rounded-lg border border-danger/30 bg-danger-surface p-2 font-mono text-[11px] text-danger">
                {probeErrors[m.id]}
              </div>
            )}

            <div className="space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5 text-ink-2">
                <Cpu className="h-3.5 w-3.5 text-ink-muted" />
                <span>Providers:</span>
                {Object.entries(m.capabilities.providers)
                  .filter(([, path]) => Boolean(path))
                  .map(([k]) => (
                    <span
                      key={k}
                      className="rounded border border-accent/20 bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-ink"
                    >
                      {k}
                    </span>
                  ))}
              </div>
              <div className="flex flex-wrap gap-1">
                {m.capabilities.tools.length === 0 ? (
                  <span className="text-[11px] text-ink-muted">No verified pentest binaries detected yet.</span>
                ) : (
                  m.capabilities.tools.map((t) => (
                    <span
                      key={t}
                      className="rounded border border-border-soft bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-2"
                    >
                      {t} ✓
                    </span>
                  ))
                )}
                {(m.capabilities.brokenTools ?? []).map((b) => (
                  <span
                    key={b.name}
                    title={b.reason}
                    className="inline-flex items-center gap-1 rounded border border-danger/30 bg-danger-surface px-1.5 py-0.5 font-mono text-[10px] text-danger"
                  >
                    <AlertTriangle className="h-2.5 w-2.5" />
                    {b.name} ✗ ({b.reason})
                  </span>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Tailscale Peer Discovery */}
      {peers.length > 0 && (
        <div className="rounded-xl border border-border bg-surface p-4 shadow-xs space-y-3">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-info" />
            <h3 className="text-sm font-bold text-ink">Tailscale Tailnet Peers ({peers.length})</h3>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {peers.map((peer) => (
              <div
                key={peer.id}
                className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border-soft bg-canvas px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`h-2 w-2 rounded-full ${peer.online ? "bg-accent" : "bg-ink-muted/40"}`} />
                    <span className="truncate font-semibold text-ink">{peer.hostName}</span>
                    <span className="font-mono text-[10px] text-ink-muted">{peer.os}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${
                        peer.online ? "bg-accent-surface text-accent-ink" : "bg-surface text-ink-muted"
                      }`}
                    >
                      {peer.online ? "Online" : "Offline"}
                    </span>
                  </div>
                  <div className="truncate font-mono text-[10px] text-ink-muted">
                    {peer.dnsName || peer.ips[0]}
                  </div>
                </div>
                {isAdmin && (
                  <button
                    onClick={() => prefillFromPeer(peer)}
                    className="shrink-0 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-info hover:bg-surface-hover"
                  >
                    + Add SSH
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Agentless SSH Fallback */}
      {isAdmin && (
        <div className="rounded-xl border border-border bg-surface shadow-xs overflow-hidden">
          <button
            type="button"
            onClick={() => setShowSshFallback((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-surface-hover"
          >
            <div>
              <div className="text-xs font-bold text-ink">Agentless SSH Fallback (Optional)</div>
              <div className="text-[11px] text-ink-muted">
                Use only when you cannot install a Node Relay daemon on a throwaway SSH box.
              </div>
            </div>
            {showSshFallback ? (
              <ChevronDown className="h-4 w-4 text-ink-muted" />
            ) : (
              <ChevronRight className="h-4 w-4 text-ink-muted" />
            )}
          </button>
          {showSshFallback && (
            <div className="flex items-center justify-between border-t border-border bg-canvas px-4 py-3">
              <span className="text-xs text-ink-2">
                Requires passwordless <code>BatchMode=yes</code> SSH access and reverse port forwarding.
              </span>
              <button
                onClick={() => setShowAdd(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                Add SSH Host
              </button>
            </div>
          )}
        </div>
      )}

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <form
            ref={addMachineRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-machine-title"
            onSubmit={addMachine}
            className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
          >
            <h3 id="add-machine-title" className="text-sm font-bold text-ink">Add Remote SSH Machine</h3>
            <label className="block text-xs font-medium text-ink-2">
              Label
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="kali-vps"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink"
              />
            </label>
            <div className="grid grid-cols-3 gap-3">
              <label className="col-span-2 text-xs font-medium text-ink-2">
                SSH Target (Tailscale DNS/IP or host)
                <input
                  required
                  value={sshTarget}
                  onChange={(e) => setSshTarget(e.target.value)}
                  placeholder="kali@office-kali.ts.net"
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                />
              </label>
              <label className="text-xs font-medium text-ink-2">
                Port
                <input
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
                />
              </label>
            </div>
            <label className="block text-xs font-medium text-ink-2">
              Identity Key Path (optional)
              <input
                value={sshIdentityFile}
                onChange={(e) => setSshIdentityFile(e.target.value)}
                placeholder="~/.ssh/id_ed25519"
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
              />
            </label>
            <label className="block text-xs font-medium text-ink-2">
              Remote Workdir
              <input
                value={remoteWorkdir}
                onChange={(e) => setRemoteWorkdir(e.target.value)}
                className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs text-ink"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-hover"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:opacity-90"
              >
                Add & Probe
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={pendingRemove !== null}
        title={pendingRemove ? `Remove machine "${pendingRemove.name}"?` : "Remove machine?"}
        message={
          pendingRemove
            ? `"${pendingRemove.name}" will be removed from Node Fleet. Sessions assigned to it lose their execution host until you enroll it again. The remote host itself is not changed.`
            : ""
        }
        confirmLabel="Remove machine"
        busy={removeBusy}
        error={removeError}
        onCancel={() => {
          if (removeBusy) return;
          setPendingRemove(null);
          setRemoveError(null);
        }}
        onConfirm={() => {
          if (pendingRemove) void removeMachine(pendingRemove.id);
        }}
      />

      <ConfirmDialog
        open={pendingRevokeToken !== null}
        title={pendingRevokeToken ? `Revoke node join token "${pendingRevokeToken.label}"?` : "Revoke node join token?"}
        message={
          pendingRevokeToken
            ? `Token ${pendingRevokeToken.tokenPrefix}… will be revoked immediately and any node joined with it will be disconnected. This cannot be undone; generate a new join token if you need to re-enroll the node.`
            : ""
        }
        confirmLabel="Revoke token"
        busy={revokeTokenBusy}
        error={revokeTokenError}
        onCancel={() => {
          if (revokeTokenBusy) return;
          setPendingRevokeToken(null);
          setRevokeTokenError(null);
        }}
        onConfirm={() => {
          if (pendingRevokeToken) void revokeNodeToken(pendingRevokeToken.id);
        }}
      />
    </div>
  );
}
