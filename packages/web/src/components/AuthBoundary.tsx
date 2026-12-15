import { KeyRound } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { bootstrapTokenFromUrl, onAuthLoss, saveAuthToken } from "../api.ts";

type AuthState = "signed-in" | "signed-out" | "rejected" | "changed";

/** Unmount all private views and their local state when the sign-in ends. */
export function AuthBoundary({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(() => bootstrapTokenFromUrl() ? "signed-in" : "signed-out");
  const [tokenInput, setTokenInput] = useState("");

  useEffect(() => {
    if (state === "signed-in") return onAuthLoss(setState);
  }, [state]);

  if (state === "signed-in") return children;
  return (
    <div className="flex min-h-dvh items-center justify-center bg-canvas p-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!tokenInput.trim()) return;
          saveAuthToken(tokenInput);
          setTokenInput("");
          setState("signed-in");
        }}
        className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-surface p-6 shadow-xl"
      >
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent text-accent-fg font-mono text-sm font-bold">
            R/
          </div>
          <div>
            <h1 className="text-base font-bold text-ink">Riftor</h1>
            <p className="text-xs text-ink-muted">Red-Team Mission Control</p>
          </div>
        </div>
        {state !== "signed-out" && (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger-surface p-2.5 text-xs text-danger">
            {state === "changed"
              ? "Your sign-in changed in another tab. Reload to use the current sign-in."
              : "This token is invalid, expired or revoked. Sign in again."}
          </div>
        )}
        <label className="block text-xs font-medium text-ink-2">
          Operator or Pairing Token
          <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-border bg-canvas px-3 py-2 focus-within:border-accent">
            <KeyRound aria-hidden="true" className="h-4 w-4 text-ink-muted" />
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste token from riftor start"
              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-ink"
            />
          </div>
        </label>
        <button
          type="submit"
          className="w-full rounded-lg bg-accent py-2 text-xs font-semibold text-accent-fg hover:opacity-90"
        >
          Connect to Control Plane
        </button>
      </form>
    </div>
  );
}
