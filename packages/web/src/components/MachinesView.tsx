import { useEffect, useState } from "react";
import type { Machine, TailscalePeer, TailscaleStatus } from "@riftor/contracts";
import { Cpu, Globe, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  machines: Machine[];
  isAdmin?: boolean;
  onMachineUpdated: (m: Machine) => void;
  onMachineDeleted: (id: string) => void;
}

export function MachinesView({ machines, isAdmin = true, onMachineUpdated, onMachineDeleted }: Props) {
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeErrors, setProbeErrors] = useState<Record<string, string>>({});
  const [peers, setPeers] = useState<TailscalePeer[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState("");
  const [sshTarget, setSshTarget] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshIdentityFile, setSshIdentityFile] = useState("");
  const [remoteWorkdir, setRemoteWorkdir] = useState("/tmp/riftor");

  useEffect(() => {
    void apiFetch<TailscaleStatus>("/api/tailscale/status")
      .then((s) => setPeers(s.peers.filter((p) => p.os.toLowerCase() !== "ios" && p.os.toLowerCase() !== "android")))
      .catch(() => {});
  }, []);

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
    await apiFetch(`/api/machines/${id}`, { method: "DELETE" });
    onMachineDeleted(id);
  }

  function prefillFromPeer(peer: TailscalePeer) {
    setName(peer.hostName);
    const defaultUser = peer.hostName.toLowerCase().includes("kali") ? "kali" : "root";
    setSshTarget(`${defaultUser}@${peer.dnsName || peer.ips[0] || peer.hostName}`);
    setShowAdd(true);
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-[#0d121b] px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">Execution Machines (Local & SSH / Tailscale)</h2>
          <p className="text-xs text-slate-400">
            Riftor stages its zero-dependency extension automatically over SSH and spawns remote{" "}
            <code className="text-rose-300">omp</code>/<code className="text-rose-300">pi</code> sessions through an encrypted reverse tunnel.
          </p>
        </div>
        {isAdmin && (
          <button
            onClick={() => setShowAdd(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-500"
          >
            <Plus className="h-3.5 w-3.5" />
            Add SSH Machine
          </button>
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {machines.map((m) => (
          <div key={m.id} className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Server className="h-5 w-5 text-sky-400" />
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-100">{m.name}</h3>
                    {m.capabilities.isKali && (
                      <span className="rounded bg-indigo-950 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-300">
                        KALI
                      </span>
                    )}
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                        m.status === "online"
                          ? "bg-emerald-950/70 text-emerald-300"
                          : m.status === "offline"
                            ? "bg-rose-950/70 text-rose-300"
                            : "bg-slate-800 text-slate-400"
                      }`}
                    >
                      {m.status}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {m.kind === "local" ? "localhost" : m.sshTarget} · {m.capabilities.os}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => probe(m.id)}
                  disabled={probingId === m.id}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                >
                  <RefreshCw className={`h-3 w-3 ${probingId === m.id ? "animate-spin" : ""}`} />
                  Probe
                </button>
                {isAdmin && m.kind !== "local" && (
                  <button
                    onClick={() => removeMachine(m.id)}
                    className="rounded-lg border border-rose-800/60 p-1.5 text-rose-400 hover:bg-rose-950/40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {probeErrors[m.id] && (
              <div className="rounded border border-rose-800/60 bg-rose-950/30 p-2 font-mono text-[11px] text-rose-300">
                {probeErrors[m.id]}
              </div>
            )}

            <div className="space-y-1.5 text-xs">
              <div className="flex items-center gap-1.5 text-slate-400">
                <Cpu className="h-3.5 w-3.5" />
                <span>Providers:</span>
                {Object.entries(m.capabilities.providers)
                  .filter(([, path]) => Boolean(path))
                  .map(([k]) => (
                    <span key={k} className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                      {k}
                    </span>
                  ))}
              </div>
              <div className="flex flex-wrap gap-1 pt-1">
                {m.capabilities.tools.length === 0 ? (
                  <span className="text-[11px] text-slate-500">No pentest binaries detected yet.</span>
                ) : (
                  m.capabilities.tools.map((t) => (
                    <span key={t} className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                      {t}
                    </span>
                  ))
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Tailscale Peer Discovery */}
      {peers.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">Tailscale Tailnet Peers ({peers.length})</h3>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {peers.map((peer) => (
              <div
                key={peer.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/40 px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className={`h-2 w-2 rounded-full ${peer.online ? "bg-emerald-400" : "bg-slate-600"}`} />
                    <span className="truncate font-semibold text-slate-200">{peer.hostName}</span>
                    <span className="font-mono text-[10px] text-slate-500">{peer.os}</span>
                  </div>
                  <div className="truncate font-mono text-[10px] text-slate-400">
                    {peer.dnsName || peer.ips[0]}
                  </div>
                </div>
                {isAdmin && (
                  <button
                    onClick={() => prefillFromPeer(peer)}
                    className="shrink-0 rounded bg-slate-800 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-700"
                  >
                    + Add SSH
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={addMachine}
            className="w-full max-w-md space-y-3 rounded-xl border border-slate-800 bg-[#0f1520] p-5"
          >
            <h3 className="text-sm font-semibold text-slate-100">Add Remote SSH Machine</h3>
            <label className="block text-xs text-slate-400">
              Label
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="kali-vps"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <div className="grid grid-cols-3 gap-3">
              <label className="col-span-2 text-xs text-slate-400">
                SSH Target (Tailscale DNS/IP or host)
                <input
                  required
                  value={sshTarget}
                  onChange={(e) => setSshTarget(e.target.value)}
                  placeholder="kali@office-kali.ts.net"
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                />
              </label>
              <label className="text-xs text-slate-400">
                Port
                <input
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
                />
              </label>
            </div>
            <label className="block text-xs text-slate-400">
              Identity Key Path (optional)
              <input
                value={sshIdentityFile}
                onChange={(e) => setSshIdentityFile(e.target.value)}
                placeholder="~/.ssh/id_ed25519"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <label className="block text-xs text-slate-400">
              Remote Workdir
              <input
                value={remoteWorkdir}
                onChange={(e) => setRemoteWorkdir(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white"
              >
                Add & Probe
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
