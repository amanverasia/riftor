export const NODE_JOIN_USAGE =
  "Usage: riftor node join <controlPlaneUrl> [--token-stdin | --token <rfn_...>] [--name <label>] [--workdir ~/.riftor-node] [--machine-id <id>]\n" +
  "Provide the join token via stdin (`--token-stdin`, e.g. `printf %s \"$TOKEN\" | riftor node join <url> --token-stdin`) " +
  "or the RIFTOR_NODE_TOKEN environment variable instead of --token so it stays out of argv and shell history.";

/** Reads the first non-empty line from a stdin-like stream, trimmed. */
export async function readNodeTokenFromStdin(
  input: AsyncIterable<unknown> = process.stdin,
): Promise<string> {
  let buffered = "";
  for await (const chunk of input) {
    buffered +=
      typeof chunk === "string"
        ? chunk
        : Buffer.from(chunk as Uint8Array).toString("utf8");
    // Only complete (newline-terminated) lines count yet; a trailing partial
    // line may still grow with the next chunk.
    const completeLines = buffered.split(/\r?\n/).slice(0, -1);
    const line = completeLines.find((candidate) => candidate.trim().length > 0);
    if (line) return line.trim();
  }
  return buffered.trim();
}

export interface ResolveNodeJoinTokenOptions {
  /** `--token <value>` flag value, if given. */
  flagToken?: string | undefined;
  /** `--token-stdin` was passed. */
  tokenStdin?: boolean;
  env?: Record<string, string | undefined>;
  /** Injectable stdin reader (tests). Defaults to reading `process.stdin`. */
  readStdin?: () => Promise<string>;
}

/**
 * Resolves the node join token. Precedence: `--token-stdin` (first stdin
 * line) → `RIFTOR_NODE_TOKEN` env var → `--token` flag. Stdin/env win over
 * the flag so a token pasted into argv by habit still works, but operators
 * are steered to the argv-free transports. Empty/whitespace values fall
 * through to the next source; no source at all is a usage error.
 */
export async function resolveNodeJoinToken(opts: ResolveNodeJoinTokenOptions): Promise<string> {
  if (opts.tokenStdin) {
    const fromStdin = ((await (opts.readStdin?.() ?? readNodeTokenFromStdin())) || "").trim();
    if (fromStdin) return fromStdin;
  }
  const env = opts.env ?? process.env;
  const fromEnv = env.RIFTOR_NODE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const fromFlag = opts.flagToken?.trim();
  if (fromFlag) return fromFlag;
  throw new Error(NODE_JOIN_USAGE);
}
