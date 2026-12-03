const TOKEN_STORAGE_KEY = "riftor.authToken";

export function bootstrapTokenFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  let token: string | null = null;

  if (window.location.hash.includes("token=")) {
    const hashParams = new URLSearchParams(window.location.hash.slice(1));
    token = hashParams.get("token");
  }
  if (!token && window.location.search.includes("token=")) {
    const queryParams = new URLSearchParams(window.location.search);
    token = queryParams.get("token");
  }

  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
    const cleanUrl = window.location.pathname;
    window.history.replaceState({}, document.title, cleanUrl);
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
