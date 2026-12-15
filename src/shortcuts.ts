// Keyboard shortcut helpers shared by the Live session hotkey and its
// settings recorder. Mirrors the stt plugin's ui-prefs helpers because each
// plugin bundle is built independently and cannot import host/src.

export const DEFAULT_LIVE_SHORTCUT = "Ctrl+Shift+L";
export const MIC_SHORTCUT_DEFAULT = "Ctrl+Shift+M";

const UI_PREFS_KEY = "companion:ui";
const MODIFIER_ORDER = ["Ctrl", "Shift", "Alt", "Meta"];

/** Normalize a shortcut string to the host's canonical "Ctrl+Shift+Key" form. */
export function normalizeShortcut(s: string): string {
  const parts = s
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const mods: string[] = [];
  let key = "";
  for (const p of parts) {
    const l = p.toLowerCase();
    if (["ctrl", "control"].includes(l)) mods.push("Ctrl");
    else if (l === "shift") mods.push("Shift");
    else if (l === "alt") mods.push("Alt");
    else if (["meta", "cmd", "command", "super"].includes(l)) mods.push("Meta");
    else key = p.length === 1 ? p.toUpperCase() : p;
  }
  mods.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
  return key ? [...mods, key].join("+") : mods.join("+");
}

/** Return the canonical shortcut for a keyboard event, or null for modifiers-only/no-modifier presses. */
export function shortcutFromEvent(e: KeyboardEvent): string | null {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.shiftKey) mods.push("Shift");
  if (e.altKey) mods.push("Alt");
  if (e.metaKey) mods.push("Meta");
  const k = e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(k)) return null;
  const key = k.length === 1 ? k.toUpperCase() : k;
  if (!mods.length) return null;
  return [...mods, key].join("+");
}

/** Read the STT-owned microphone shortcut from the shared ui-prefs blob. */
export function readMicShortcut(): string {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    const prefs = raw ? (JSON.parse(raw) as { micShortcut?: unknown }) : {};
    const value = prefs?.micShortcut;
    return typeof value === "string" && value.trim()
      ? normalizeShortcut(value)
      : MIC_SHORTCUT_DEFAULT;
  } catch {
    return MIC_SHORTCUT_DEFAULT;
  }
}
