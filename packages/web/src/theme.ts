import { useLayoutEffect, useState, useSyncExternalStore } from "react";

export type ThemeMode = "light" | "dark" | "system";

const STORAGE_KEY = "riftor_theme";
const darkScheme = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;

function getSavedTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // ignore storage failures
  }
  return "light";
}

function resolveEffectiveAppearance(mode: ThemeMode): "light" | "dark" {
  return mode === "system" ? (darkScheme?.matches ? "dark" : "light") : mode;
}

function subscribeToAppearance(onChange: () => void) {
  darkScheme?.addEventListener?.("change", onChange);
  return () => darkScheme?.removeEventListener?.("change", onChange);
}

/** Apply the saved palette before React mounts. */
export function initTheme() {
  document.documentElement.classList.toggle("dark", resolveEffectiveAppearance(getSavedTheme()) === "dark");
}

export function useTheme() {
  const [themeMode, changeTheme] = useState(getSavedTheme);
  const effectiveTheme = useSyncExternalStore(subscribeToAppearance, () => resolveEffectiveAppearance(themeMode));

  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", effectiveTheme === "dark");
  }, [effectiveTheme]);

  useLayoutEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, themeMode);
    } catch {
      // Keep the in-memory preference when storage is unavailable.
    }
  }, [themeMode]);

  return { themeMode, effectiveTheme, changeTheme };
}
