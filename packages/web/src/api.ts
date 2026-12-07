import { extractTokenFromUrl } from "./lib/urlState.ts";

const TOKEN_STORAGE_KEY = "riftor.authToken";

export function bootstrapTokenFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const { token, search, hash } = extractTokenFromUrl(window.location.search, window.location.hash);

  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
    // Strip only the token; keep navigation params (eng, tab, session, ...) and any other query.
    window.history.replaceState(window.history.state, document.title, `${window.location.pathname}${search}${hash}`);
    return token;
  }

  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function saveAuthToken(token: string): void {
  localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
}

export function clearAuthToken(): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export async function apiFetch<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const token = getStoredToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401) {
      throw new Error("UNAUTHORIZED");
    }
    throw new Error(String(data.error || `HTTP ${res.status}`));
  }
  return data as T;
}

export function buildWsUrl(): string | null {
  const token = getStoredToken();
  if (!token) return null;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
}

/** Fetch a binary resource with the operator token and return an object URL (for <img src>). */
export async function apiFetchBlobUrl(path: string): Promise<string> {
  const token = getStoredToken();
  const res = await fetch(path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
