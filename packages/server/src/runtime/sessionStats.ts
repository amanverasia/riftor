/**
 * Parses the `get_session_stats` RPC response from pi / omp.
 *
 * Wire shape verified against pi-coding-agent 1.4 and oh-my-pi 18.19:
 *   { tokens: { input, output, cacheRead, cacheWrite, total, reasoning? }, cost: number, ... }
 * Older builds (and earlier Riftor test mocks) sent `cost: { total: number }`, so both
 * forms are accepted. Anything malformed is ignored rather than recorded as zero.
 */

export interface SessionTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ParsedSessionStats {
  /** Cumulative session cost in USD, when the runtime reported one. */
  costUsd?: number;
  /** Cumulative token usage, when the runtime reported it. */
  tokens?: SessionTokenUsage;
}

function nonNegative(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Extracts validated cost and token usage from a `get_session_stats` response payload. */
export function parseSessionStats(data: unknown): ParsedSessionStats {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const d = data as Record<string, unknown>;
  const out: ParsedSessionStats = {};

  const cost =
    nonNegative(d.cost) ??
    (d.cost && typeof d.cost === "object" && !Array.isArray(d.cost)
      ? nonNegative((d.cost as Record<string, unknown>).total)
      : undefined);
  if (cost !== undefined) out.costUsd = cost;

  if (d.tokens && typeof d.tokens === "object" && !Array.isArray(d.tokens)) {
    const t = d.tokens as Record<string, unknown>;
    const input = nonNegative(t.input);
    const output = nonNegative(t.output);
    if (input !== undefined && output !== undefined) {
      out.tokens = {
        input: Math.trunc(input),
        output: Math.trunc(output),
        cacheRead: Math.trunc(nonNegative(t.cacheRead) ?? 0),
        cacheWrite: Math.trunc(nonNegative(t.cacheWrite) ?? 0),
      };
    }
  }
  return out;
}
