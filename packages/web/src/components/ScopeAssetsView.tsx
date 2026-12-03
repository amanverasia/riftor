import { useState } from "react";
import type {
  Asset,
  AssetCoverageStatus,
  Engagement,
  ExplorationNode,
  NoiseProfile,
  ScopeMode,
} from "@riftor/contracts";
import { CheckCircle2, Globe, Network, ShieldCheck } from "lucide-react";
import { apiFetch } from "../api.ts";

interface Props {
  engagement: Engagement;
  assets: Asset[];
  exploration: ExplorationNode[];
  onUpdated: (eng: Engagement) => void;
  onAssetUpdated: (asset: Asset) => void;
}

export function ScopeAssetsView({
  engagement,
  assets,
  exploration,
  onUpdated,
  onAssetUpdated,
}: Props) {
  const [target, setTarget] = useState(engagement.scope.target);
  const [inScopeText, setInScopeText] = useState(engagement.scope.inScope.join("\n"));
  const [outScopeText, setOutScopeText] = useState(engagement.scope.outOfScope.join("\n"));
  const [mode, setMode] = useState<ScopeMode>(engagement.scope.mode);
  const [noise, setNoise] = useState<NoiseProfile>(engagement.noiseProfile);
  const [pasteRaw, setPasteRaw] = useState("");
  const [checkHost, setCheckHost] = useState("");
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [assetFilter, setAssetFilter] = useState<"all" | AssetCoverageStatus>("all");

  async function saveScope(e: React.FormEvent) {
    e.preventDefault();
    const inScope = inScopeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const outOfScope = outScopeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const res = await apiFetch<{ engagement: Engagement }>(`/api/engagements/${engagement.id}/scope`, {
      method: "PUT",
      body: JSON.stringify({ target, inScope, outOfScope, mode }),
    });
    if (noise !== engagement.noiseProfile) {
      await apiFetch(`/api/engagements/${engagement.id}`, {
        method: "PATCH",
        body: JSON.stringify({ noiseProfile: noise }),
      });
    }
    onUpdated({ ...res.engagement, noiseProfile: noise });
    setSavedMsg("Scope & policy saved.");
    setTimeout(() => setSavedMsg(null), 2500);
  }

  async function parsePaste() {
    if (!pasteRaw.trim()) return;
    const res = await apiFetch<{ inScope: string[]; outOfScope: string[] }>("/api/scope/parse", {
      method: "POST",
      body: JSON.stringify({ text: pasteRaw }),
    });
    const mergedIn = [...new Set([...inScopeText.split(/\r?\n/).filter(Boolean), ...res.inScope])];
    const mergedOut = [...new Set([...outScopeText.split(/\r?\n/).filter(Boolean), ...res.outOfScope])];
    setInScopeText(mergedIn.join("\n"));
    setOutScopeText(mergedOut.join("\n"));
    setPasteRaw("");
  }

  async function runScopeCheck() {
    if (!checkHost.trim()) return;
    const res = await apiFetch<{ verdict: string; message: string }>(
      `/api/engagements/${engagement.id}/scope/check`,
      { method: "POST", body: JSON.stringify({ host: checkHost.trim() }) },
    );
    setCheckResult(`${res.verdict.toUpperCase()}: ${res.message}`);
  }

  async function cycleAssetCoverage(asset: Asset) {
    const order: AssetCoverageStatus[] = ["untested", "in_progress", "tested", "out_of_scope"];
    const next = order[(order.indexOf(asset.coverageStatus) + 1) % order.length]!;
    const res = await apiFetch<{ asset: Asset }>(
      `/api/engagements/${engagement.id}/assets/${asset.id}`,
      { method: "PATCH", body: JSON.stringify({ coverageStatus: next }) },
    );
    onAssetUpdated(res.asset);
  }

  const filteredAssets = assets.filter((a) => assetFilter === "all" || a.coverageStatus === assetFilter);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {/* Scope & Guardrails */}
      <form
        onSubmit={saveScope}
        className="space-y-4 rounded-xl border border-slate-800 bg-[#0d121b] p-4"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-rose-400" />
            <h2 className="text-sm font-semibold text-slate-100">Scope & Policy Guardrails</h2>
          </div>
          {savedMsg && <span className="text-xs text-emerald-400">{savedMsg}</span>}
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-xs text-slate-400">
            Primary Target
            <input
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
            />
          </label>
          <label className="text-xs text-slate-400">
            Scope Mode
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as ScopeMode)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
            >
              <option value="strict">strict (ask unlisted)</option>
              <option value="flexible">flexible (warn unlisted)</option>
            </select>
          </label>
          <label className="text-xs text-slate-400">
            Noise Profile
            <select
              value={noise}
              onChange={(e) => setNoise(e.target.value as NoiseProfile)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
            >
              <option value="quiet">quiet</option>
              <option value="balanced">balanced</option>
              <option value="aggressive">aggressive</option>
            </select>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs text-slate-400">
            In-Scope Rules (1 per line)
            <textarea
              rows={5}
              value={inScopeText}
              onChange={(e) => setInScopeText(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-xs text-emerald-200"
            />
          </label>
          <label className="text-xs text-slate-400">
            Out-of-Scope Exclusions
            <textarea
              rows={5}
              value={outScopeText}
              onChange={(e) => setOutScopeText(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-xs text-rose-200"
            />
          </label>
        </div>

        <button
          type="submit"
          className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
        >
          Save Scope & Noise Profile
        </button>

        {/* Paste scope parser */}
        <div className="border-t border-slate-800 pt-3 space-y-2">
          <span className="text-xs font-medium text-slate-300">Quick Parse Program Policy Text</span>
          <div className="flex gap-2">
            <textarea
              rows={2}
              value={pasteRaw}
              onChange={(e) => setPasteRaw(e.target.value)}
              placeholder="Paste HackerOne/Bugcrowd scope table or Markdown..."
              className="flex-1 rounded-lg border border-slate-700 bg-slate-900 p-2 text-xs text-slate-200"
            />
            <button
              type="button"
              onClick={parsePaste}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Extract
            </button>
          </div>
        </div>

        {/* Scope tester */}
        <div className="border-t border-slate-800 pt-3 space-y-2">
          <span className="text-xs font-medium text-slate-300">Test Host Against Scope</span>
          <div className="flex gap-2">
            <input
              value={checkHost}
              onChange={(e) => setCheckHost(e.target.value)}
              placeholder="https://admin.example.com"
              className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100"
            />
            <button
              type="button"
              onClick={runScopeCheck}
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Check
            </button>
          </div>
          {checkResult && <div className="font-mono text-xs text-amber-300">{checkResult}</div>}
        </div>
      </form>

      {/* Asset Coverage + Exploration Graph */}
      <div className="space-y-4">
        <div className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Globe className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                Asset Coverage Graph ({assets.length})
              </h2>
            </div>
            <div className="flex gap-1 text-[11px]">
              {(["all", "untested", "in_progress", "tested", "out_of_scope"] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => setAssetFilter(st)}
                  className={`rounded px-2 py-0.5 ${
                    assetFilter === st ? "bg-sky-600 text-white" : "bg-slate-800 text-slate-400"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <div className="max-h-72 space-y-1.5 overflow-y-auto">
            {filteredAssets.length === 0 ? (
              <p className="text-xs text-slate-500">No assets match filter.</p>
            ) : (
              filteredAssets.map((a) => (
                <div
                  key={a.id}
                  className="flex items-center justify-between rounded-lg border border-slate-800/80 bg-slate-900/40 px-3 py-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      {a.kind}
                    </span>
                    <span className="truncate font-mono text-slate-200">{a.value}</span>
                  </div>
                  <button
                    onClick={() => cycleAssetCoverage(a)}
                    title="Click to cycle coverage status"
                    className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                      a.coverageStatus === "tested"
                        ? "bg-emerald-950/70 text-emerald-300"
                        : a.coverageStatus === "in_progress"
                          ? "bg-amber-950/70 text-amber-300"
                          : a.coverageStatus === "out_of_scope"
                            ? "bg-rose-950/70 text-rose-300"
                            : "bg-slate-800 text-slate-300"
                    }`}
                  >
                    {a.coverageStatus}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0d121b] p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              Exploration Lineage ({exploration.length})
            </h2>
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto">
            {exploration.length === 0 ? (
              <p className="text-xs text-slate-500">
                No goals or intents yet. Launch a Scan or Autonomous Goal from Ops Console.
              </p>
            ) : (
              exploration.map((node) => (
                <div
                  key={node.id}
                  className="rounded-lg border border-slate-800/80 bg-slate-900/40 p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-200">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                      [{node.kind.toUpperCase()}] {node.title}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">{node.status}</span>
                  </div>
                  {node.detail && <p className="mt-1 text-[11px] text-slate-400">{node.detail}</p>}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
