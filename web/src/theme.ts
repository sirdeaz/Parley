export type Theme = "system" | "light" | "dark";
const KEY = "parley.theme";

export function getTheme(): Theme {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" ? v : "system";
}

/** Dark is the design system's default; "system" follows the device. */
export function applyTheme(t: Theme = getTheme()) {
  const dark = t === "dark" || (t === "system" && !window.matchMedia?.("(prefers-color-scheme: light)").matches);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", !dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#05070d" : "#f6f7f9");
}

export function setTheme(t: Theme) {
  if (t === "system") localStorage.removeItem(KEY); else localStorage.setItem(KEY, t);
  applyTheme(t);
}
