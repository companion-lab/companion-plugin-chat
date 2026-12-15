// Chat box show/hide as a context-menu item on the avatar window:
// right-click the companion window → "Hide chat box" / "Show chat box".
//
// The pref lives in the shared localStorage "companion:ui" blob and saves go
// through applyUiPrefs, which uses the host's synchronous setUiPrefs fast path
// when available and otherwise writes + emits "ui-prefs-changed". The label
// tracks that event live; the registry keeps menu-item contributions by
// reference, so the label is mutated in place instead of re-registering.

import type { ContextMenuItemContribution, PluginContext } from "@companion-lab/plugin";
import { tauriListen } from "./tauri";
import {
  UI_PREFS_EVENT,
  applyUiPrefs,
  loadUiPrefs,
  type UiPrefsShape,
} from "./ui-prefs";

// Label states the action (not the state): visible → "Hide chat box".
const labelFor = (hide: boolean) => (hide ? "Show chat box" : "Hide chat box");

export function initChatBoxMenu(ctx: PluginContext): void {
  const item: ContextMenuItemContribution = {
    id: "chat.chatbox",
    label: labelFor(loadUiPrefs().hideChat),
    icon: (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    ),
    onSelect: () => {
      item.label = labelFor(
        applyUiPrefs(ctx, { hideChat: !loadUiPrefs().hideChat }).hideChat,
      );
    },
  };
  ctx.main.registerContextMenuItem(item);

  // Live sync when another window saves the blob. No Tauri IPC (plain-web dev)
  // → the item label still tracks local toggles.
  void tauriListen<UiPrefsShape>(UI_PREFS_EVENT, (p) => {
    const hide =
      typeof p?.hideChat === "boolean" ? p.hideChat : loadUiPrefs().hideChat;
    item.label = labelFor(hide);
  }).catch(() => {});
}
