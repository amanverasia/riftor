import type { Machine } from "@riftor/contracts";

/** The agents to choose from for a session on this machine. */
export function ProviderOptions({ machine }: { machine: Machine | undefined }) {
  const onNode = machine?.kind === "remote_daemon";
  return (
    <>
      <option value="omp">omp (RPC)</option>
      <option value="pi">pi (RPC)</option>
      <option value="acp" disabled={onNode}>
        {onNode ? "acp (not on remote nodes)" : "acp (generic)"}
      </option>
    </>
  );
}
