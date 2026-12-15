export function nowIso(): string {
  return new Date().toISOString();
}

export function slugify(value: string): string {
  const words = value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.join("-").slice(0, 48) || "engagement";
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
