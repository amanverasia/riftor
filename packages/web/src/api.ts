import { extractTokenFromUrl } from "./lib/urlState.ts";

const TOKEN_STORAGE_KEY = "riftor.authToken";
const authEvents = new EventTarget();

export function bootstrapTokenFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const { token, search, hash } = extractTokenFromUrl(window.location.search, window.location.hash);

  if (token) {
    const existing = localStorage.getItem(TOKEN_STORAGE_KEY);
    // Session-fixation guard: a crafted link must not silently swap the
    // stored token. A *different* token already stored prompts first;
    // cancelling keeps the current token.
    if (existing && existing !== token) {
      const confirmed =
        typeof window.confirm === "function" &&
        window.confirm(
          "This link includes a different Riftor access token. Replace the token stored in this browser with it?",
        );
      if (!confirmed) {
        window.history.replaceState(window.history.state, document.title, `${window.location.pathname}${search}${hash}`);
        return existing;
      }
    }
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

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

/** A response from a superseded sign-in must never erase the current one. */
export function rejectAuthToken(rejected: string): void {
  if (!rejected || getStoredToken() !== rejected) return;
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  authEvents.dispatchEvent(new Event("rejected"));
}

export function onAuthLoss(notify: (reason: "rejected" | "changed") => void): () => void {
  const original = getStoredToken();
  const rejected = () => notify("rejected");
  const storageChanged = (event: StorageEvent) => {
    if (event.storageArea !== localStorage || (event.key !== null && event.key !== TOKEN_STORAGE_KEY)) return;
    const current = getStoredToken();
    if (current !== original) notify(current ? "changed" : "rejected");
  };
  authEvents.addEventListener("rejected", rejected);
  window.addEventListener("storage", storageChanged);
  return () => {
    authEvents.removeEventListener("rejected", rejected);
    window.removeEventListener("storage", storageChanged);
  };
}

/** HTTP error returned by `apiFetch`, carrying status code and parsed JSON body. */
export class ApiError extends Error {
  readonly status: number;
  readonly data: Record<string, unknown>;

  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

/** Limit for saves a dialog waits on, so a dead connection can't keep it open. */
export const SAVE_TIMEOUT_MS = 30_000;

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
  if (res.status === 401 && token && !init.signal?.aborted) rejectAuthToken(token);
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401) {
      throw new ApiError("UNAUTHORIZED", 401, data);
    }
    throw new ApiError(String(data.error || `HTTP ${res.status}`), res.status, data);
  }
  return data as T;
}

export function buildWsUrl(token = getStoredToken()): string | null {
  if (!token) return null;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
}
