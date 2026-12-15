import type { Loose } from "@riftor/contracts";

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function errJson(message: string, status = 400): Response {
  return json({ error: message }, status);
}

export async function readJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

/** Reads `limit` and `before` from a transcript request. Null when `before` isn't a sequence number. */
export function parseMessagePage(
  params: URLSearchParams,
  { defaultLimit, maxLimit }: { defaultLimit: number; maxLimit: number },
): Loose<{ limit: number; before?: number }> | null {
  const limit = Math.trunc(Number(params.get("limit")));
  const before = params.get("before");
  if (before !== null && !/^\d{1,15}$/.test(before)) return null;
  return {
    limit: limit > 0 ? Math.min(limit, maxLimit) : defaultLimit,
    before: before === null ? undefined : Number(before),
  };
}
