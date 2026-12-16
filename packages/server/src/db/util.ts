import { SQLiteError } from "bun:sqlite";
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

/**
 * A stored list of strings. Earlier versions also saved other JSON in its place, for
 * example one text instead of a list, which becomes a list with one entry here.
 */
export function stringList(value: unknown): string[] {
  return [value].flat()
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)));
}

export function parseList(raw: unknown): string[] {
  return stringList(parseJson<unknown>(String(raw ?? ""), []));
}

/** Whether something couldn't be saved for a reason that can go away, such as a full disk. */
export function isStorageError(error: unknown): boolean {
  return error instanceof SQLiteError && /^SQLITE_(FULL|BUSY|LOCKED|IOERR|READONLY|CANTOPEN)/.test(error.code ?? "");
}
