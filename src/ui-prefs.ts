// Shared host ui-prefs blob (localStorage "companion:ui"). The chat box menu,
// chat settings, and the stt plugin's microphone shortcut all read-merge-write
// this object, so saves must preserve unknown keys and broadcast the full blob
// on the host-global "ui-prefs-changed" event.

import type { PluginContext } from "@companion-lab/plugin";
import { tauriEmit } from "./tauri";
import { MIC_SHORTCUT_DEFAULT } from "./shortcuts";

export const UI_PREFS_KEY = "companion:ui";
export const UI_PREFS_EVENT = "ui-prefs-changed";

export type UiPrefsShape = {
  hideChat?: boolean;
  micShortcut?: string;
  bargeIn?: boolean;
};

const DEFAULTS: Required<UiPrefsShape> = {
  hideChat: false,
  micShortcut: MIC_SHORTCUT_DEFAULT,
  bargeIn: true,
};

export function loadUiPrefs(): Required<UiPrefsShape> {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    const stored = raw ? (JSON.parse(raw) as UiPrefsShape) : {};
    // Spread order matters: stored unknown keys survive at runtime even though
    // the static type only lists the owners this plugin knows about.
    return { ...DEFAULTS, ...stored };
  } catch {
    return { ...DEFAULTS };
  }
}

export function applyUiPrefs(
  ctx: PluginContext,
  patch: Partial<UiPrefsShape>,
): Required<UiPrefsShape> {
  const next = { ...loadUiPrefs(), ...patch };
  // Fast path: the host persists + applies to THIS context synchronously and
  // broadcasts for the other windows/tabs. Older hosts fall back to the
  // event-echo path (write + emit).
  const host = ctx.main as typeof ctx.main & {
    setUiPrefs?: (p: UiPrefsShape) => void;
  };
  if (typeof host.setUiPrefs === "function") {
    host.setUiPrefs(next);
  } else {
    try {
      localStorage.setItem(UI_PREFS_KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
    void tauriEmit(UI_PREFS_EVENT, next).catch(() => {});
  }
  return next;
}
