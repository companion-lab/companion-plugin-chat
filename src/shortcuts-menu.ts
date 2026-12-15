// Tiny external store for the Keyboard shortcuts overlay. The context-menu
// contribution lives in chat-box-menu.tsx while the overlay is rendered by
// ChatPanel; this module lets the menu request an open without a Tauri event
// or a plugin-namespaced round trip.

let open = false;
const listeners = new Set<() => void>();

export function subscribeShortcutsMenu(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getShortcutsMenuOpen(): boolean {
  return open;
}

export function setShortcutsMenuOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* a broken listener must not block the menu state change */
    }
  }
}

export function openShortcutsMenu(): void {
  setShortcutsMenuOpen(true);
}

export function closeShortcutsMenu(): void {
  setShortcutsMenuOpen(false);
}
