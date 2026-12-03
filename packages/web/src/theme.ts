export type ThemeMode = "light" | "dark" | "system";

const STORAGE_KEY = "riftor_theme";

export function getSavedTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // ignore storage failures
  }
  return "light";
}

export function resolveEffectiveAppearance(mode: ThemeMode): "light" | "dark" {
  if (mode === "system") {
    return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return mode;
}

export function applyTheme(mode: ThemeMode): "light" | "dark" {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // ignore
  }
  const effective = resolveEffectiveAppearance(mode);
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", effective === "dark");
  }
  return effective;
}

export function initTheme(): ThemeMode {
  const mode = getSavedTheme();
  applyTheme(mode);
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener?.("change", () => {
      if (getSavedTheme() === "system") {
        applyTheme("system");
      }
    });
  }
  return mode;
}
