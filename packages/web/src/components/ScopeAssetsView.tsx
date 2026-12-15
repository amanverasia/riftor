import { useEffect, useState } from "react";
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
import { useAsyncAction } from "../lib/asyncAction.ts";
import { ActionError } from "./ActionError.tsx";

interface Props {
  engagement: Engagement;
  assets: Asset[];
  exploration: ExplorationNode[];
  readOnly?: boolean;
  initialAssetFilter?: "all" | AssetCoverageStatus;
  onUpdated: (eng: Engagement) => void;
  onAssetUpdated: (asset: Asset) => void;
}

export function ScopeAssetsView({
  engagement,
  assets,
  exploration,
  readOnly = false,
  initialAssetFilter,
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
  const [assetFilter, setAssetFilter] = useState<"all" | AssetCoverageStatus>(
    initialAssetFilter ?? "all",
  );
  const saving = useAsyncAction();
  const parsing = useAsyncAction();
  const checking = useAsyncAction();
  const coverage = useAsyncAction();

  useEffect(() => {
    if (initialAssetFilter) {
      setAssetFilter(initialAssetFilter);
    }
  }, [initialAssetFilter]);

  function saveScope(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    void saving.run(async () => {
      // One request, so scope and noise profile are saved together or not at all.
      const res = await apiFetch<{ engagement: Engagement }>(`/api/engagements/${engagement.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          noiseProfile: noise,
          scope: {
            ...engagement.scope,
            target,
            mode,
            inScope: inScopeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
            outOfScope: outScopeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          },
        }),
      });
      onUpdated(res.engagement);
      setSavedMsg("Scope & policy saved.");
      setTimeout(() => setSavedMsg(null), 2500);
    });
  }

  function parsePaste() {
    if (readOnly || !pasteRaw.trim()) return;
    void parsing.run(async () => {
      const res = await apiFetch<{ inScope: string[]; outOfScope: string[] }>("/api/scope/parse", {
        method: "POST",
        body: JSON.stringify({ text: pasteRaw }),
      });
      // Merge into the current text: the rules may have been edited meanwhile.
      const merge = (rules: string[]) => (text: string) =>
        [...new Set([...text.split(/\r?\n/).filter(Boolean), ...rules])].join("\n");
      setInScopeText(merge(res.inScope));
      setOutScopeText(merge(res.outOfScope));
      setPasteRaw("");
    });
  }

  function runScopeCheck() {
    if (!checkHost.trim()) return;
    setCheckResult(null);
    void checking.run(async () => {
      const res = await apiFetch<{ verdict: string; message: string }>(
        `/api/engagements/${engagement.id}/scope/check`,
        { method: "POST", body: JSON.stringify({ host: checkHost.trim() }) },
      );
      setCheckResult(`${res.verdict.toUpperCase()}: ${res.message}`);
    });
  }

  function cycleAssetCoverage(asset: Asset) {
    if (readOnly) return;
    const order: AssetCoverageStatus[] = ["untested", "in_progress", "tested", "out_of_scope"];
    const next = order[(order.indexOf(asset.coverageStatus) + 1) % order.length]!;
    void coverage.run(async () => {
      const res = await apiFetch<{ asset: Asset }>(
        `/api/engagements/${engagement.id}/assets/${asset.id}`,
        { method: "PATCH", body: JSON.stringify({ coverageStatus: next }) },
      );
      onAssetUpdated(res.asset);
    }, asset.id);
  }

  const filteredAssets = assets.filter((a) => assetFilter === "all" || a.coverageStatus === assetFilter);

  return (
    <div className="mx-auto grid w-full max-w-6xl min-w-0 gap-4 lg:grid-cols-2">
      {/* Scope & Guardrails */}
      <form
        onSubmit={saveScope}
        className="min-w-0 space-y-4 rounded-xl border border-border bg-surface p-4 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-bold text-ink">Scope & Policy Guardrails</h2>
            {readOnly && (
              <span className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                Viewer · read-only
              </span>
            )}
          </div>
          {savedMsg && <span className="text-xs font-medium text-accent">{savedMsg}</span>}
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-xs font-medium text-ink-2">
            Primary Target
            <input
              disabled={readOnly}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink disabled:opacity-75"
            />
          </label>
          <label className="text-xs font-medium text-ink-2">
            Scope Mode
            <select
              disabled={readOnly}
              value={mode}
              onChange={(e) => setMode(e.target.value as ScopeMode)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink disabled:opacity-75"
            >
              <option value="strict">strict (ask unlisted)</option>
              <option value="flexible">flexible (warn unlisted)</option>
            </select>
          </label>
          <label className="text-xs font-medium text-ink-2">
            Noise Profile
            <select
              disabled={readOnly}
              value={noise}
              onChange={(e) => setNoise(e.target.value as NoiseProfile)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink disabled:opacity-75"
            >
              <option value="quiet">quiet</option>
              <option value="balanced">balanced</option>
              <option value="aggressive">aggressive</option>
            </select>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium text-ink-2">
            In-Scope Rules (1 per line)
            <textarea
              disabled={readOnly}
              rows={5}
              value={inScopeText}
              onChange={(e) => setInScopeText(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas p-2 font-mono text-xs text-accent-ink disabled:opacity-75"
            />
          </label>
          <label className="text-xs font-medium text-ink-2">
            Out-of-Scope Exclusions
            <textarea
              disabled={readOnly}
              rows={5}
              value={outScopeText}
              onChange={(e) => setOutScopeText(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-canvas p-2 font-mono text-xs text-danger disabled:opacity-75"
            />
          </label>
        </div>

        <ActionError prefix="Could not save scope" message={saving.error} />
        {!readOnly && (
          <button
            type="submit"
            disabled={saving.busy}
            className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            {saving.busy ? "Saving..." : "Save Scope & Noise Profile"}
          </button>
        )}

        {/* Paste scope parser */}
        {!readOnly && (
          <div className="space-y-2 border-t border-border-soft pt-3">
            <span className="text-xs font-semibold text-ink-2">Quick Parse Program Policy Text</span>
            <div className="flex gap-2">
              <textarea
                rows={2}
                value={pasteRaw}
                onChange={(e) => setPasteRaw(e.target.value)}
                placeholder="Paste HackerOne/Bugcrowd scope table or Markdown..."
                className="flex-1 rounded-lg border border-border bg-canvas p-2 text-xs text-ink"
              />
              <button
                type="button"
                disabled={parsing.busy}
                onClick={parsePaste}
                className="rounded-lg border border-border bg-canvas px-3 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
              >
                Extract
              </button>
            </div>
            <ActionError prefix="Could not read the policy text" message={parsing.error} />
          </div>
        )}

        {/* Scope tester */}
        <div className="space-y-2 border-t border-border-soft pt-3">
          <span className="text-xs font-semibold text-ink-2">Test Host Against Scope</span>
          <div className="flex gap-2">
            <input
              value={checkHost}
              onChange={(e) => setCheckHost(e.target.value)}
              placeholder="https://admin.example.com"
              className="flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink"
            />
            <button
              type="button"
              disabled={checking.busy}
              onClick={runScopeCheck}
              className="rounded-lg border border-border bg-canvas px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover disabled:opacity-50"
            >
              Check
            </button>
          </div>
          {checkResult && <div className="font-mono text-xs text-warn">{checkResult}</div>}
          <ActionError prefix="Could not check the host" message={checking.error} />
        </div>
      </form>

      {/* Asset Coverage + Exploration Graph */}
      <div className="min-w-0 space-y-4">
        <div className="space-y-3 rounded-xl border border-border bg-surface p-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Globe className="h-4 w-4 text-info" />
              <h2 className="text-sm font-bold text-ink">
                Asset Coverage Graph ({assets.length})
              </h2>
            </div>
            <div className="flex flex-wrap gap-1 text-[11px]">
              {(["all", "untested", "in_progress", "tested", "out_of_scope"] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setAssetFilter(st)}
                  className={`rounded-md px-2 py-0.5 font-medium ${
                    assetFilter === st
                      ? "bg-accent text-accent-fg"
                      : "border border-border-soft bg-canvas text-ink-2 hover:bg-surface-hover"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <div className="max-h-72 space-y-1.5 overflow-y-auto">
            {filteredAssets.length === 0 ? (
              <p className="text-xs text-ink-muted">No assets match filter.</p>
            ) : (
              filteredAssets.map((a) => {
                const badgeClass =
                  a.coverageStatus === "tested"
                    ? "bg-accent-surface text-accent-ink"
                    : a.coverageStatus === "in_progress"
                      ? "bg-warn-surface text-warn"
                      : a.coverageStatus === "out_of_scope"
                        ? "bg-danger-surface text-danger"
                        : "bg-surface-hover text-ink-2";
                return (
                  <div key={a.id} className="space-y-1.5 rounded-lg border border-border-soft bg-canvas px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="rounded border border-border-soft bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                        {a.kind}
                      </span>
                      <span className="truncate font-mono text-ink">{a.value}</span>
                    </div>
                    {readOnly ? (
                      <span className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${badgeClass}`}>
                        {a.coverageStatus}
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={coverage.isBusy(a.id)}
                        onClick={() => cycleAssetCoverage(a)}
                        title="Click to cycle coverage status"
                        className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold disabled:opacity-50 ${badgeClass}`}
                      >
                        {a.coverageStatus}
                      </button>
                    )}
                  </div>
                  <ActionError prefix="Could not change coverage" message={coverage.errorFor(a.id)} />
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="space-y-3 rounded-xl border border-border bg-surface p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-bold text-ink">
              Exploration Lineage ({exploration.length})
            </h2>
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto">
            {exploration.length === 0 ? (
              <p className="text-xs text-ink-muted">
                No goals or intents yet. Launch a Scan or Autonomous Goal from Ops Console.
              </p>
            ) : (
              exploration.map((node) => (
                <div
                  key={node.id}
                  className="rounded-lg border border-border-soft bg-canvas p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                      [{node.kind.toUpperCase()}] {node.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-ink-muted">{node.status}</span>
                  </div>
                  {node.detail && <p className="mt-1 text-[11px] text-ink-2">{node.detail}</p>}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
