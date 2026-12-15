import { Clock } from "lucide-react";
import { useEffect, useReducer } from "react";
import { formatElapsed } from "../lib/attentionQueue.ts";

/** "5m ago", kept current by its own timer instead of by the view around it. */
export function Elapsed({ since, className }: { since: string | undefined; className?: string }) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, []);
  const label = formatElapsed(since);
  if (!label) return null;
  return (
    <span className={className}>
      <Clock className="h-3 w-3" />
      {label}
    </span>
  );
}
